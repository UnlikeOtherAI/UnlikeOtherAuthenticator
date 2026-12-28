import { identifySecurityAttempt, auditFailure } from '../../services/domain-security-event.service.js';
import { rememberCompletedSocialProvider } from '../../services/social/social-browser-preference.service.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { getAuthServiceIdentifier, requireEnv } from '../../config/env.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { runWithRequestAdminTransaction } from '../../plugins/tenant-context.plugin.js';
import { recordLoginLog } from '../../services/login-log.service.js';
import { finalizeAuthenticatedUser } from '../../services/access-request-flow.service.js';
import { lockAndAssertAuthenticationEpoch } from '../../services/authentication-epoch.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { verifyTwoFaChallenge } from '../../services/twofactor-challenge.service.js';
import { verifyTwoFactorForLogin } from '../../services/twofactor-login.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { AppError } from '../../utils/errors.js';
import { checkCredential } from '../auth/credential-attempts.js';
import { twoFactorVerifyRateLimiter } from '../auth/rate-limit-keys.js';

const BodySchema = z
  .object({
    twofa_token: z.string().min(1).max(4096),
    code: z.string().min(1).max(64),
  })
  .strict();

export function registerTwoFactorVerifyRoute(app: FastifyInstance): void {
  app.post(
    '/2fa/verify',
    {
      preHandler: [twoFactorVerifyRateLimiter, configVerifier],
      onError: auditFailure('two_factor_failed'),
    },
    async (request, reply) => {
      const { twofa_token, code } = BodySchema.parse(request.body);

      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');

      const { SHARED_SECRET } = requireEnv('SHARED_SECRET');

      const challenge = await verifyTwoFaChallenge({ prisma: request.adminDb,
        token: twofa_token,
        sharedSecret: SHARED_SECRET,
        audience: getAuthServiceIdentifier(),
      });

      // Personal management authentication is required by UOA itself. Only a
      // verified purpose-bound challenge can bypass the product's ordinary gate;
      // finalization still checks the live management intent and owner evidence.
      if (!config['2fa_enabled'] && !challenge.managementIntentId && !challenge.machineIntentId) {
        throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
      }

      // Bind the challenge token to this config URL and domain.
      if (challenge.configUrl !== configUrl) {
        throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
      }
      if (challenge.domain !== config.domain) {
        throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
      }

      identifySecurityAttempt(request, { userId: challenge.userId, orgId: challenge.orgId });
      const outcome = await runWithRequestAdminTransaction(request, async (prisma) => {
        await lockProductTeamPolicyShared(prisma);
        await lockAndAssertAuthenticationEpoch(
          {
            userId: challenge.userId,
            domain: challenge.domain,
            credentialEpoch: challenge.credentialEpoch,
          },
          { prisma },
        );
        const lockedChallenge = await verifyTwoFaChallenge({ prisma: prisma,
          token: twofa_token,
          sharedSecret: SHARED_SECRET,
          audience: getAuthServiceIdentifier(),
          now: new Date(),
        });
        if (lockedChallenge.configUrl !== configUrl || lockedChallenge.domain !== config.domain) {
          throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
        }
        const lockedRedirectUrl = selectRedirectUrl({
          allowedRedirectUrls: config.redirect_urls,
          requestedRedirectUrl: lockedChallenge.redirectUrl,
        });
        await checkCredential(request, 'verify', lockedChallenge.userId, () =>
          verifyTwoFactorForLogin({ userId: lockedChallenge.userId, code }, { prisma }),
        );

        const decision = await finalizeAuthenticatedUser(
          {
            userId: lockedChallenge.userId,
            credentialEpoch: lockedChallenge.credentialEpoch,
            config,
            configUrl,
            redirectUrl: lockedRedirectUrl,
            rememberMe: lockedChallenge.rememberMe,
            requestAccess: lockedChallenge.requestAccess,
            state: lockedChallenge.state,
            authMethod: lockedChallenge.authMethod,
            authenticationEvidenceId: lockedChallenge.authenticationEvidenceId,
            managementIntentId: lockedChallenge.managementIntentId,
            machineIntentId: lockedChallenge.machineIntentId,
            twoFaCompleted: true,
            codeChallenge: lockedChallenge.codeChallenge,
            codeChallengeMethod: lockedChallenge.codeChallengeMethod,
            ip: request.ip ?? null,
            orgId: lockedChallenge.orgId,
            teamId: lockedChallenge.teamId,
          },
          { teamPrisma: prisma, prisma },
        );

        return {
          decision,
          userId: lockedChallenge.userId,
          authMethod: lockedChallenge.authMethod,
            authenticationEvidenceId: lockedChallenge.authenticationEvidenceId,
            managementIntentId: lockedChallenge.managementIntentId,
            machineIntentId: lockedChallenge.machineIntentId,
        };
      });

      // After the login committed, never inside it: a failed best-effort write inside the
      // transaction would abort it, and the issued code would silently roll back with it.
      try {
        await recordLoginLog(
          {
            userId: outcome.userId,
            domain: config.domain,
            authMethod: outcome.authMethod,
            ip: request.ip ?? null,
            userAgent:
              typeof request.headers['user-agent'] === 'string'
                ? request.headers['user-agent']
                : null,
          },
          { prisma: request.adminDb },
        );
      } catch (err) {
        request.log.error({ err }, 'failed to record login log');
      }

      const finalResult = outcome.decision;
      if (finalResult.status === 'granted') rememberCompletedSocialProvider(reply, outcome.authMethod);
      reply.status(200).send({
        ok: true,
        code: finalResult.status === 'granted' ? finalResult.code : undefined,
        redirect_to: finalResult.redirectTo,
        access_request_status: finalResult.status === 'requested' ? 'pending' : undefined,
      });
    },
  );
}
