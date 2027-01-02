import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { LOGIN_SESSION_AUDIENCE } from '../../config/constants.js';
import { requireEnv } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { runWithRequestAdminTransaction } from '../../plugins/tenant-context.plugin.js';
import { resolveAdminPasswordIdentity } from '../../services/admin-password-identity.service.js';
import { loginWithEmailPassword } from '../../services/auth-login.service.js';
import { verifyPassword } from '../../services/password.service.js';
import { isActiveUser } from '../../services/entity-lifecycle.service.js';
import { recordAuthFunnelStep } from '../../services/auth-funnel.service.js';
import { lockAndAssertAuthenticationEpoch } from '../../services/authentication-epoch.service.js';
import { parseRequestAccessFlag } from '../../services/access-request-flow.service.js';
import {
  buildSessionChoices,
  resolveAutoSelectedTeam,
  shouldPresentTeamChooser,
  type AutoSelectedTeam,
} from '../../services/first-login.service.js';
import { signLoginSession } from '../../services/login-session.service.js';
import { recordLoginLog } from '../../services/login-log.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { resolveProductTeamBeforeTwoFa } from '../../services/required-team-placement.service.js';
import { finalizeWithTwoFaPolicy } from '../../services/team-finalize.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { parseRequiredPkceChallenge } from '../../utils/pkce.js';
import { buildUserIdentity } from '../../services/user-scope.service.js';
import { checkCredential } from './credential-attempts.js';
import { loginRateLimiter } from './rate-limit-keys.js';

const LoginBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(1).max(1024),
    remember_me: z.boolean().optional(),
  })
  .strict();

const LoginQuerySchema = z
  .object({
    config_url: z.string().min(1).max(2048),
    machine_request_id: z.uuid().optional(),
    machine_management: z.literal('true').optional(),
    management_org_id: z.string().min(1).max(100).optional(),
    enterprise_link_intent: z.string().min(1).max(100).optional(),
    redirect_url: z.string().min(1).max(2048).optional(),
    code_challenge: z.string().min(1).max(256).optional(),
    code_challenge_method: z.string().min(1).max(32).optional(),
    request_access: z.string().max(16).optional(),
    // Opaque relying-party CSRF value. UOA does not interpret it; it is bound to
    // this login and echoed verbatim on the final redirect.
    state: z.string().min(1).max(2048).optional(),
  })
  .strict();

export function registerAuthLoginRoute(app: FastifyInstance): void {
  app.post(
    '/auth/login',
    {
      preHandler: [loginRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const { email, password, remember_me } = LoginBodySchema.parse(request.body);
      const { redirect_url, code_challenge, code_challenge_method, request_access, state, machine_request_id, machine_management, management_org_id, enterprise_link_intent } =
        LoginQuerySchema.parse(request.query);
      const pkce = parseRequiredPkceChallenge({
        codeChallenge: code_challenge,
        codeChallengeMethod: code_challenge_method,
      });

      // configVerifier guarantees request.config is set on success.
      const config = request.config;
      const configUrl = request.configUrl;
      if (!config) {
        // Defensive: should never happen; still keep the error generic via global handler.
        throw new Error('missing request.config');
      }
      if (!configUrl) {
        throw new Error('missing request.configUrl');
      }
      // The signed config decides which methods exist; a direct POST must not reopen a password
      // path that the config (for example a Google-only Admin config) left closed.
      if (!config.enabled_auth_methods.includes('email_password')) {
        throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
      }

      const recordLoginSubmitted = (outcome: 'succeeded' | 'failed') =>
        recordAuthFunnelStep(
          { domain: config.domain, step: 'login_submitted', outcome },
          { prisma: request.adminDb },
        );

      // Verify the password OUTSIDE the admin transaction so Argon2 CPU work
      // never holds a pooled database connection across concurrent logins.
      const bucketIdentity = buildUserIdentity({ email, domain: config.domain, userScope: config.user_scope });
      let preVerified: Awaited<ReturnType<typeof loginWithEmailPassword>>;
      try {
        const adminIdentity = await resolveAdminPasswordIdentity(request.adminDb, config, configUrl, email);
        preVerified = await checkCredential(
          request,
          'password',
          bucketIdentity.userKey,
          () => loginWithEmailPassword(
            { email, password, config, adminIdentity },
            { prisma: request.adminDb, preVerifyOnly: true },
          ),
        );
      } catch (err: unknown) {
        await recordLoginSubmitted('failed');
        throw err;
      }

      // The shared policy fence and its BYPASSRLS policy re-read must use the
      // same transaction as challenge/setup/code issuance.
      const outcome = await runWithRequestAdminTransaction(request, async (prisma) => {
        await lockProductTeamPolicyShared(prisma);
        const { userId, twoFaEnabled, credentialEpoch, verifiedPasswordHash } = preVerified;
        const authenticationState = await lockAndAssertAuthenticationEpoch(
          { userId, domain: config.domain, credentialEpoch },
          { prisma, fallbackTwoFaEnabled: twoFaEnabled },
        );
        // Re-check passwordHash under the canonical epoch lock to close any race
        // with a concurrent password reset during Argon2 verification.
        if (verifiedPasswordHash !== undefined) {
          const lockedUser = await prisma.user.findUnique({
            where: { id: userId },
            select: { passwordHash: true, lifecycleStatus: true, accountExpiresAt: true },
          });
          if (!lockedUser || lockedUser.lifecycleStatus !== 'ACTIVE') {
            throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
          }
          if (
            lockedUser.passwordHash !== verifiedPasswordHash &&
            !(await verifyPassword(password, lockedUser.passwordHash))
          ) {
            throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
          }
          if (!isActiveUser(lockedUser)) {
            throw new AppError('FORBIDDEN', 403, 'ACCOUNT_EXPIRED');
          }
        }

        const redirectUrl = selectRedirectUrl({
          allowedRedirectUrls: config.redirect_urls,
          requestedRedirectUrl: redirect_url,
        });

        const rememberMe = remember_me ?? config.session?.remember_me_default ?? true;
        const requestAccess = parseRequestAccessFlag(request_access);

        let selectedTeam: AutoSelectedTeam | null = null;
        if (machine_request_id || machine_management || management_org_id || enterprise_link_intent || config.login_flow?.team_selection === 'auto') {
          const choices = await buildSessionChoices(
            { userId, config },
            {
              crossProductPrisma: prisma,
              policyPrisma: prisma,
              prisma,
            },
          );
          selectedTeam = resolveAutoSelectedTeam(choices);
          if (machine_request_id || machine_management || management_org_id || enterprise_link_intent || shouldPresentTeamChooser(choices, selectedTeam)) {
            const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
            const loginToken = await signLoginSession({
              userId,
              credentialEpoch,
              authMethod: 'email_password',
              config,
              configUrl,
              redirectUrl,
              rememberMe,
              requestAccess,
              state,
              codeChallenge: pkce.codeChallenge,
              codeChallengeMethod: pkce.codeChallengeMethod,
              sharedSecret: SHARED_SECRET,
              // Must match the audience verify-code/select-team/session-choices verify against.
              audience: LOGIN_SESSION_AUDIENCE,
            }, { prisma: prisma, verifiedEvent: { kind: 'local_credential' } });
            return { kind: 'team_chooser' as const, loginToken, choices };
          }
        }

        selectedTeam ??= await resolveProductTeamBeforeTwoFa(
          { userId, config },
          { prisma, teamPrisma: prisma },
        );

        const finalized = await finalizeWithTwoFaPolicy(
          {
            userId,
            credentialEpoch,
            twoFaEnabled,
            config,
            configUrl,
            redirectUrl,
            state,
            rememberMe,
            requestAccess,
            primaryJustVerified: true,
            verifiedPrimaryEvent: { kind: 'local_credential' },
            authMethod: 'email_password',
            codeChallenge: pkce.codeChallenge,
            codeChallengeMethod: pkce.codeChallengeMethod,
            ip: request.ip ?? null,
            ...(selectedTeam ?? {}),
          },
          {
            currentTwoFaEnabled: authenticationState.twoFaEnabled,
            policyLockHeld: true,
            policyPrisma: prisma,
            prisma,
            twoFaPolicyPrisma: prisma,
            teamPrisma: prisma,
          },
        );

        if (finalized.kind !== 'granted') return finalized;
        return { ...finalized, userId };
      }).catch(async (err: unknown) => {
        // Recorded after the transaction rolled back, never inside it.
        await recordLoginSubmitted('failed');
        throw err;
      });
      if (outcome.kind === 'twofa') {
        await recordLoginSubmitted('succeeded');
        reply
          .status(200)
          .send({ ok: true, twofa_required: true, twofa_token: outcome.twofa_token });
        return;
      }

      if (outcome.kind === 'twofa_enroll_required') {
        await recordLoginSubmitted('succeeded');
        reply.status(200).send({
          ok: true,
          kind: 'twofa_enroll_required',
          twofa_enroll_required: true,
          ...outcome.setup,
        });
        return;
      }

      if (outcome.kind === 'team_chooser') {
        await recordLoginSubmitted('succeeded');
        reply.status(200).send({ login_token: outcome.loginToken, ...outcome.choices });
        return;
      }

      // After the login committed, never inside it: a failed best-effort write inside the
      // transaction would abort it, and the issued code would silently roll back with it.
      await Promise.all([
        recordLoginSubmitted('succeeded'),
        recordLoginLog(
          {
            userId: outcome.userId,
            email,
            domain: config.domain,
            authMethod: 'email_password',
            ip: request.ip ?? null,
            userAgent:
              typeof request.headers['user-agent'] === 'string'
                ? request.headers['user-agent']
                : null,
          },
          { prisma: request.adminDb },
        ).catch((err: unknown) => {
          request.log.error({ err }, 'failed to record login log');
        }),
      ]);

      reply.status(200).send({
        ok: true,
        code: outcome.finalResult.status === 'granted' ? outcome.finalResult.code : undefined,
        redirect_to: outcome.finalResult.redirectTo,
        access_request_status: outcome.finalResult.status === 'requested' ? 'pending' : undefined,
      });
    },
  );
}
