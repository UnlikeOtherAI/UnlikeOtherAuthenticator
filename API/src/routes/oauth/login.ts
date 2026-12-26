import { recordIndependentAuthentication } from '../../services/authentication-evidence.service.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { asPrismaClient } from '../../db/tenant-context.js';
import { loginWithEmailPassword } from '../../services/auth-login.service.js';
import { assertNotBannedAtLogin } from '../../services/ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from '../../services/login-domain-policy.service.js';
import { buildUserIdentity } from '../../services/user-scope.service.js';
import { checkCredential } from '../auth/credential-attempts.js';
import { oauthLoginRateLimiter } from '../auth/rate-limit-keys.js';
import { buildMcpClientConfig } from '../../services/oauth/config.service.js';
import { validatePublicScopes } from '../../services/oauth/scopes.service.js';
import { getOAuthClient } from '../../services/oauth/client.service.js';
import { validateRequestedResource } from '../../services/oauth/resource-validation.service.js';
import { finalizePublicOAuthAuthorizationWithSignatures } from '../../services/signature-continuation.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { completePublicSecondFactor } from '../../services/oauth/second-factor.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { buildPublicErrorBody } from '../../utils/error-response.js';
import { parseRequiredPkceChallenge } from '../../utils/pkce.js';
import { requireMcpOAuthPublicProfile } from './public-profile-guard.js';

// Public, secret-less email/password login for the MCP profile (brief §22.14).
// Mirrors /auth/login but is keyed on a registered public client_id instead of a
// config_url + domain-hash. On success it issues an authorization code and returns
// the redirect target (redirect_uri?code=&state=).
const BodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(1).max(1024),
    remember_me: z.boolean().optional(),
    code: z.string().regex(/^\d{6}$/).optional(),
    setup_token: z.string().max(8192).optional(),
  })
  .strict();

const QuerySchema = z
  .object({
    client_id: z.string().min(1).max(256),
    redirect_uri: z.string().min(1).max(2048),
    code_challenge: z.string().min(1).max(256),
    code_challenge_method: z.string().min(1).max(32),
    state: z.string().max(2048).optional(),
    scope: z.string().max(512).optional(),
    resource: z.string().max(2048).optional(),
  })
  .strip();

export function registerOAuthLoginRoute(app: FastifyInstance): void {
  app.post(
    '/oauth/login',
    { preHandler: [requireMcpOAuthPublicProfile, oauthLoginRateLimiter] },
    async (request, reply) => {
      const { email, password, remember_me, code, setup_token } = BodySchema.parse(request.body);
      const q = QuerySchema.parse(request.query);
      // RFC 8707: bind the requested resource to the allowlist before issuing the code.
      const resource = validateRequestedResource(q.resource);
      const pkce = parseRequiredPkceChallenge({
        codeChallenge: q.code_challenge,
        codeChallengeMethod: q.code_challenge_method,
      });

      const client = await getOAuthClient(q.client_id);
      if (!client || !client.redirectUris.includes(q.redirect_uri)) {
        reply.status(400).send(buildPublicErrorBody({ statusCode: 400 }));
        return;
      }

      validatePublicScopes(q.scope, client.scopes);
      const config = buildMcpClientConfig(client.redirectUris, client.nativeApp);
      if (!config.enabled_auth_methods.includes('email_password')) {
        reply.status(403).send(buildPublicErrorBody({ statusCode: 403 }));
        return;
      }
      request.tenantContext = { domain: config.domain, orgId: null, userId: null };

      const outcome = await request.adminDb.$transaction(async (tx) => {
        const prisma = asPrismaClient(tx);
        await lockProductTeamPolicyShared(prisma);
        const identity = buildUserIdentity({ email, domain: config.domain, userScope: config.user_scope });
        const { userId, twoFaEnabled, credentialEpoch } = await checkCredential(
          request, 'password', identity.userKey,
          () => loginWithEmailPassword({ email, password, config }, { prisma }),
        );
        await assertEmailDomainAllowedForLogin({ userId, domain: config.domain }, { prisma });
        await assertNotBannedAtLogin({ userId, domain: config.domain, ip: request.ip ?? null }, { prisma });

        const authenticationEvidenceId = await recordIndependentAuthentication({ userId, credentialEpoch, method: 'email_password',
          verifiedEvent: { kind: 'local_credential' }, config, configUrl: 'urn:uoa:mcp',
          redirectUrl: q.redirect_uri, codeChallenge: q.code_challenge }, prisma);
        const factor = await completePublicSecondFactor({
          userId, credentialEpoch, twoFaEnabled, config, context: q, authenticationEvidenceId, authMethod: 'email_password',
          code, setupToken: setup_token, request,
        }, prisma);
        if (factor.response) return { kind: 'factor' as const, response: factor.response };

        const redirectUrl = selectRedirectUrl({
          allowedRedirectUrls: client.redirectUris,
          requestedRedirectUrl: q.redirect_uri,
        });
        const rememberMe = remember_me ?? config.session?.remember_me_default ?? true;
        return {
          kind: 'ready' as const,
          input: {
            userId,
            authenticationEvidenceId,
            domain: config.domain,
            oauthClientId: client.clientId,
            redirectUrl,
            resource,
            state: q.state,
            scope: q.scope,
            codeChallenge: pkce.codeChallenge,
            rememberMe,
            authMethod: 'email_password',
            twoFaCompleted: factor.completed === true,
            credentialEpoch,
          },
        };
      });

      reply.header('Cache-Control', 'no-store');
      if (outcome.kind === 'factor') {
        return reply.status(200).send(outcome.response);
      }
      const gate = await finalizePublicOAuthAuthorizationWithSignatures(outcome.input, {
        prisma: request.adminDb,
      });
      reply.status(200).send({ ok: true, redirect_to: gate.redirectTo });
    },
  );
}
