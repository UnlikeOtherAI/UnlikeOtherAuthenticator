import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import { requireDomainHashAuth } from '../../middleware/domain-hash-auth.js';
import { AppError } from '../../utils/errors.js';
import {
  exchangeAuthorizationCodeForTokens,
  exchangeRefreshTokenForTokens,
} from '../../services/token.service.js';
import {
  exchangeConfidentialSubjectToken,
  JWT_SUBJECT_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT_TYPE,
} from '../../services/confidential-token-exchange.service.js';
import {
  ACCESS_TOKEN_SUBJECT_TOKEN_TYPE,
  exchangeConfidentialChainedAccessToken,
} from '../../services/confidential-chained-token-exchange.service.js';
import {
  exchangeTeamSwitchForTokens,
  TEAM_SWITCH_GRANT_TYPE,
} from '../../services/team-switch-token.service.js';
import {
  exchangeTeamSessionForTokens,
  TEAM_SESSION_GRANT_TYPE,
} from '../../services/team-session-token.service.js';
import {
  confidentialTokenExchangeDomainRateLimiter,
  tokenExchangePreAuthRateLimiter,
} from './rate-limit-keys.js';
import { recordAuthFunnelStep } from '../../services/auth-funnel.service.js';
import { AuthorizationCodeRejectedError } from '../../services/authorization-code.service.js';
import { tokenPairResponse } from './token-response.js';

const AuthorizationCodeGrantSchema = z
  .object({
    grant_type: z.literal('authorization_code').optional(),
    code: z.string().min(1).max(256),
    redirect_url: z.string().min(1).max(2048),
    code_verifier: z.string().min(1).max(256).optional(),
  })
  .strict();

const RefreshTokenGrantSchema = z
  .object({
    grant_type: z.literal('refresh_token'),
    refresh_token: z.string().min(1).max(4096),
  })
  .strict();

const TeamSwitchGrantSchema = z
  .object({
    grant_type: z.literal(TEAM_SWITCH_GRANT_TYPE),
    refresh_token: z.string().min(1).max(4096),
    organization_id: z.string().min(1).max(256),
    team_id: z.string().min(1).max(256),
  })
  .strict();

const TeamSessionGrantSchema = z
  .object({
    grant_type: z.literal(TEAM_SESSION_GRANT_TYPE),
    refresh_token: z.string().min(1).max(4096),
    organization_id: z.string().min(1).max(256),
    team_id: z.string().min(1).max(256),
  })
  .strict();

const ConfidentialTokenExchangeGrantSchema = z
  .object({
    grant_type: z.literal(TOKEN_EXCHANGE_GRANT_TYPE),
    subject_token: z
      .string()
      .min(1)
      .max(16 * 1024),
    subject_token_type: z.enum([JWT_SUBJECT_TOKEN_TYPE, ACCESS_TOKEN_SUBJECT_TOKEN_TYPE]),
    product: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
    resource: z.string().min(1).max(2048),
    scope: z.string().trim().min(1).max(256),
  })
  .strict();

type TokenExchangeBody =
  | {
      grant_type?: 'authorization_code';
      code: string;
      redirect_url: string;
      code_verifier?: string;
    }
  | { grant_type: 'refresh_token'; refresh_token: string }
  | z.infer<typeof TeamSwitchGrantSchema>
  | z.infer<typeof TeamSessionGrantSchema>
  | z.infer<typeof ConfidentialTokenExchangeGrantSchema>;

declare module 'fastify' {
  interface FastifyRequest {
    authenticatedTokenGrantErrorProfile?: 'team-switch';
  }
}

function parseTokenExchangeBody(body: unknown): TokenExchangeBody {
  const grantType =
    body && typeof body === 'object' ? (body as { grant_type?: unknown }).grant_type : undefined;

  let parsed:
    | ReturnType<typeof ConfidentialTokenExchangeGrantSchema.safeParse>
    | ReturnType<typeof RefreshTokenGrantSchema.safeParse>
    | ReturnType<typeof TeamSwitchGrantSchema.safeParse>
    | ReturnType<typeof TeamSessionGrantSchema.safeParse>
    | ReturnType<typeof AuthorizationCodeGrantSchema.safeParse>;

  switch (grantType) {
    case TOKEN_EXCHANGE_GRANT_TYPE:
      parsed = ConfidentialTokenExchangeGrantSchema.safeParse(body);
      break;
    case 'refresh_token':
      parsed = RefreshTokenGrantSchema.safeParse(body);
      break;
    case TEAM_SWITCH_GRANT_TYPE:
      parsed = TeamSwitchGrantSchema.safeParse(body);
      break;
    case TEAM_SESSION_GRANT_TYPE:
      parsed = TeamSessionGrantSchema.safeParse(body);
      break;
    case undefined:
    case 'authorization_code':
      parsed = AuthorizationCodeGrantSchema.safeParse(body);
      break;
    default:
      throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_REQUEST');
  }

  if (parsed.success) return parsed.data;
  throw new AppError('BAD_REQUEST', 400, 'INVALID_TOKEN_REQUEST');
}

function requireAuthenticatedClientId(clientId?: string): string {
  if (!clientId) throw new AppError('UNAUTHORIZED', 401);
  return clientId;
}

export function registerAuthTokenExchangeRoute(app: FastifyInstance): void {
  // OAuth authorization code exchange. Called by the client backend.
  app.post(
    '/auth/token',
    {
      preHandler: [
        tokenExchangePreAuthRateLimiter,
        configVerifier,
        requireDomainHashAuth,
        confidentialTokenExchangeDomainRateLimiter,
      ],
    },
    async (request, reply) => {
      const body = parseTokenExchangeBody(request.body);

      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }

      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');

      if (body.grant_type === TOKEN_EXCHANGE_GRANT_TYPE) {
        const configJwt = request.configJwt;
        if (!configJwt) {
          throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
        }
        const authenticatedClientDomainId = request.domainAuthClientDomainId;
        if (!authenticatedClientDomainId) {
          throw new AppError('UNAUTHORIZED', 401);
        }
        const exchanged =
          body.subject_token_type === ACCESS_TOKEN_SUBJECT_TOKEN_TYPE
            ? await exchangeConfidentialChainedAccessToken(
                {
                  authenticatedClientDomainId,
                  subjectToken: body.subject_token,
                  product: body.product,
                  resource: body.resource,
                  scope: body.scope,
                  config,
                },
                { prisma: request.adminDb },
              )
            : await exchangeConfidentialSubjectToken(
                {
                  authenticatedClientDomainId,
                  subjectToken: body.subject_token,
                  product: body.product,
                  resource: body.resource,
                  scope: body.scope,
                  config,
                  configJwt,
                },
                { prisma: request.adminDb },
              );
        reply.status(200).send({
          access_token: exchanged.accessToken,
          issued_token_type: exchanged.issuedTokenType,
          token_type: 'Bearer',
          expires_in: exchanged.expiresInSeconds,
          scope: exchanged.scope,
        });
        return;
      }

      let tokenPair;
      if (body.grant_type === TEAM_SESSION_GRANT_TYPE) {
        const clientId = requireAuthenticatedClientId(request.domainAuthClientId);
        const authenticatedClientDomainId = requireAuthenticatedClientId(
          request.domainAuthClientDomainId,
        );
        // Same exposure rule as team-switch: only after both client-auth identities exist.
        request.authenticatedTokenGrantErrorProfile = 'team-switch';
        tokenPair = await exchangeTeamSessionForTokens(
          {
            refreshToken: body.refresh_token,
            organizationId: body.organization_id,
            teamId: body.team_id,
            config,
            configUrl,
            clientId,
            authenticatedClientDomainId,
          },
          { prisma: request.adminDb, adminPrisma: request.adminDb },
        );
      } else if (body.grant_type === TEAM_SWITCH_GRANT_TYPE) {
        const clientId = requireAuthenticatedClientId(request.domainAuthClientId);
        const authenticatedClientDomainId = requireAuthenticatedClientId(
          request.domainAuthClientDomainId,
        );
        // This marker is set only after both client-auth identities exist. The central error
        // handler may then expose INVALID_REFRESH_TOKEN without exposing pre-handler failures.
        request.authenticatedTokenGrantErrorProfile = 'team-switch';
        tokenPair = await exchangeTeamSwitchForTokens(
          {
            refreshToken: body.refresh_token,
            organizationId: body.organization_id,
            teamId: body.team_id,
            config,
            configUrl,
            clientId,
            authenticatedClientDomainId,
          },
          { prisma: request.adminDb, adminPrisma: request.adminDb },
        );
      } else if (body.grant_type === 'refresh_token') {
        tokenPair = await exchangeRefreshTokenForTokens(
          {
            refreshToken: body.refresh_token,
            config,
            configUrl,
            clientId: request.domainAuthClientId,
            authenticatedClientDomainId: request.domainAuthClientDomainId,
          },
          { prisma: request.adminDb, adminPrisma: request.adminDb },
        );
      } else {
        const recordCodeExchange = (outcome: string) =>
          recordAuthFunnelStep(
            { domain: config.domain, step: 'code_exchange', outcome },
            { prisma: request.adminDb },
          );
        tokenPair = await exchangeAuthorizationCodeForTokens(
          {
            code: body.code,
            config,
            configUrl,
            redirectUrl: body.redirect_url,
            codeVerifier: body.code_verifier,
            clientId: request.domainAuthClientId,
            authenticatedClientDomainId: request.domainAuthClientDomainId,
          },
          { prisma: request.adminDb, adminPrisma: request.adminDb },
        ).catch(async (err: unknown) => {
          await recordCodeExchange(
            err instanceof AuthorizationCodeRejectedError ? `rejected_${err.reason}` : 'failed',
          );
          throw err;
        });
        await recordCodeExchange('succeeded');
      }

      reply.status(200).send(tokenPairResponse(tokenPair));
    },
  );
}
