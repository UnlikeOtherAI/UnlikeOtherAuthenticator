import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requireEnv } from '../../config/env.js';
import { LOGIN_SESSION_AUDIENCE } from '../../config/constants.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { runWithRequestAdminTransaction } from '../../plugins/tenant-context.plugin.js';
import { lockAndAssertAuthenticationEpoch } from '../../services/authentication-epoch.service.js';
import { buildSessionChoices } from '../../services/first-login.service.js';
import { verifyLoginCode } from '../../services/login-code.service.js';
import { signLoginSession } from '../../services/login-session.service.js';
import { parseRequestAccessFlag } from '../../services/access-request-flow.service.js';
import { recordLoginLog } from '../../services/login-log.service.js';
import { resolveProductTeamBeforeTwoFa } from '../../services/required-team-placement.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { finalizeWithTwoFaPolicy } from '../../services/team-finalize.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { AppError } from '../../utils/errors.js';
import { parseRequiredPkceChallenge } from '../../utils/pkce.js';
import { verifyCodeRateLimiter } from './rate-limit-keys.js';

const BodySchema = z
  .object({
    email: z.string().trim().toLowerCase().email(),
    code: z.string().trim().min(1).max(16),
    remember_me: z.boolean().optional(),
  })
  .strict();

const QuerySchema = z
  .object({
    config_url: z.string().min(1).max(2048),
    machine_request_id: z.uuid().optional(),
    machine_management: z.literal('true').optional(),
    management_org_id: z.string().min(1).max(100).optional(),
    redirect_url: z.string().min(1).max(2048).optional(),
    code_challenge: z.string().min(1).max(256).optional(),
    code_challenge_method: z.string().min(1).max(32).optional(),
    request_access: z.string().max(16).optional(),
    // Opaque relying-party CSRF value. UOA does not interpret it; it is bound to
    // this login and echoed verbatim on the final redirect.
    state: z.string().min(1).max(2048).optional(),
  })
  .strict();

/**
 * Phase 3b (design §4.3): verify a LOGIN_CODE issued by /auth/start. On success:
 * - `team_selection: "auto"` — mint a `login_token` bridge and return the team chooser
 *   payload (teams/pending_invites/can_create_org). 2FA is deferred to /auth/select-team for the
 *   selected org (design §11.2 flow order: identity → chooser → 2FA → redirect).
 * - `team_selection: "off"` (default) — skip the chooser and finalize immediately.
 *   Recognized products still pre-bind their server-owned exact team before 2FA.
 */
export function registerAuthVerifyCodeRoute(app: FastifyInstance): void {
  app.post(
    '/auth/verify-code',
    {
      preHandler: [verifyCodeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const { email, code, remember_me } = BodySchema.parse(request.body);
      const { redirect_url, code_challenge, code_challenge_method, request_access, state, machine_request_id, machine_management, management_org_id } =
        QuerySchema.parse(request.query);
      const pkce = parseRequiredPkceChallenge({
        codeChallenge: code_challenge,
        codeChallengeMethod: code_challenge_method,
      });

      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }
      if (!config.login_flow?.email_code_enabled) {
        throw new AppError('FORBIDDEN', 403, 'AUTH_METHOD_DISABLED');
      }
      const redirectUrl = selectRedirectUrl({
        allowedRedirectUrls: config.redirect_urls,
        requestedRedirectUrl: redirect_url,
      });
      const rememberMe = remember_me ?? config.session?.remember_me_default ?? true;
      const requestAccess = parseRequestAccessFlag(request_access);

      const { userId, credentialEpoch } = await verifyLoginCode(
        { email, config, configUrl, code },
        { prisma: request.adminDb },
      );

      if (machine_request_id || machine_management || management_org_id || config.login_flow?.team_selection === 'auto') {
        const chooser = await runWithRequestAdminTransaction(request, async (prisma) => {
          await lockProductTeamPolicyShared(prisma);
          await lockAndAssertAuthenticationEpoch(
            { userId, domain: config.domain, credentialEpoch },
            { prisma },
          );
          const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
          const loginToken = await signLoginSession({
            userId,
            credentialEpoch,
            authMethod: 'email_code',
            config,
            configUrl,
            redirectUrl,
            rememberMe,
            requestAccess,
            state,
            codeChallenge: pkce.codeChallenge,
            codeChallengeMethod: pkce.codeChallengeMethod,
            sharedSecret: SHARED_SECRET,
            audience: LOGIN_SESSION_AUDIENCE,
          }, { prisma: prisma, verifiedEvent: { kind: 'local_credential' } });
          const choices = await buildSessionChoices(
            { userId, config },
            { crossProductPrisma: prisma, policyPrisma: prisma, prisma },
          );
          return { loginToken, choices };
        });
        reply.status(200).send({ login_token: chooser.loginToken, ...chooser.choices });
        return;
      }

      const outcome = await runWithRequestAdminTransaction(request, async (prisma) => {
        await lockProductTeamPolicyShared(prisma);
        const authenticationState = await lockAndAssertAuthenticationEpoch(
          { userId, domain: config.domain, credentialEpoch },
          { prisma },
        );
        const selectedTeam = await resolveProductTeamBeforeTwoFa(
          { userId, config },
          { prisma, teamPrisma: prisma },
        );

        const result = await finalizeWithTwoFaPolicy(
          {
            userId,
            credentialEpoch,
            twoFaEnabled: authenticationState.twoFaEnabled,
            config,
            configUrl,
            redirectUrl,
            state,
            rememberMe,
            requestAccess,
            primaryJustVerified: true,
            verifiedPrimaryEvent: { kind: 'local_credential' },
            authMethod: 'email_code',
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

        return result;
      });

      if (outcome.kind === 'twofa') {
        reply
          .status(200)
          .send({ ok: true, twofa_required: true, twofa_token: outcome.twofa_token });
        return;
      }

      if (outcome.kind === 'twofa_enroll_required') {
        reply.status(200).send({
          ok: true,
          kind: 'twofa_enroll_required',
          twofa_enroll_required: true,
          ...outcome.setup,
        });
        return;
      }

      // After the login committed, never inside it: a failed best-effort write inside the
      // transaction would abort it, and the issued code would silently roll back with it.
      try {
        await recordLoginLog(
          {
            userId,
            email,
            domain: config.domain,
            authMethod: 'email_code',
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

      reply.status(200).send({
        ok: true,
        code: outcome.finalResult.status === 'granted' ? outcome.finalResult.code : undefined,
        redirect_to: outcome.finalResult.redirectTo,
        access_request_status: outcome.finalResult.status === 'requested' ? 'pending' : undefined,
      });
    },
  );
}
