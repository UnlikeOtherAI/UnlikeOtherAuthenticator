import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { configVerifier } from '../../middleware/config-verifier.js';
import {
  requestPasswordReset,
  resetPasswordWithToken,
} from '../../services/auth-reset-password.service.js';
import { readPasswordResetContinuation } from '../../services/password-reset-continuation.service.js';
import { buildUserIdentity } from '../../services/user-scope.service.js';
import { AppError } from '../../utils/errors.js';
import { clearCredentialFailures, recoveryMailboxLimit } from './credential-attempts.js';
import { resetRequestRateLimiter, tokenConsumeRateLimiter } from './rate-limit-keys.js';

const SUCCESS_MESSAGE = "If you have an account with us, we've sent you instructions";

const RequestBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
  })
  .strict();

const ResetBodySchema = z
  .object({
    token: z.string().min(1).max(4096),
    password: z.string().min(1).max(1024),
  })
  .strict();

export function registerAuthResetPasswordRoutes(app: FastifyInstance): void {
  // Initiates the password reset flow. Never reveals whether the email exists.
  app.post(
    '/auth/reset-password/request',
    {
      preHandler: [resetRequestRateLimiter, configVerifier, recoveryMailboxLimit],
    },
    async (request, reply) => {
      const parsed = RequestBodySchema.safeParse(request.body);
      const email = parsed.success ? parsed.data.email : null;

      if (email && request.config && request.configUrl) {
        try {
          await requestPasswordReset(
            {
              email,
              config: request.config,
              configUrl: request.configUrl,
              // The emailed link must reopen sign-in with the same PKCE challenge and
              // return address, or the sign-in that follows the reset can never finish.
              continuation: readPasswordResetContinuation(request.query, request.config),
            },
            { prisma: request.adminDb },
          );
        } catch (err) {
          request.log.error({ err }, 'password reset request failed');
        }
      }

      reply.status(200).send({ message: SUCCESS_MESSAGE });
    },
  );

  // Completes the password reset flow by consuming the token and setting a new password.
  app.post(
    '/auth/reset-password',
    {
      preHandler: [tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const { token, password } = ResetBodySchema.parse(request.body);

      if (!request.config || !request.configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }

      const { userKey, email } = await resetPasswordWithToken(
        {
          token,
          password,
          config: request.config,
          configUrl: request.configUrl,
        },
        { prisma: request.adminDb },
      );

      clearCredentialFailures('password', userKey);
      if (email) {
        const scoped = buildUserIdentity({
          email,
          domain: request.config.domain,
          userScope: request.config.user_scope,
        });
        if (scoped.userKey !== userKey) clearCredentialFailures('password', scoped.userKey);
      }
      reply.status(200).send({ ok: true });
    },
  );
}
