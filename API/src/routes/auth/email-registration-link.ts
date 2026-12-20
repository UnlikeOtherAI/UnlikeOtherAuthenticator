import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { LOGIN_SESSION_AUDIENCE } from '../../config/constants.js';
import { requireEnv } from '../../config/env.js';
import { runInTransaction } from '../../db/tenant-context.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { validateRegistrationEmailLandingToken } from '../../services/auth-registration-email-link.service.js';
import { resolveEmailInviteContinuation } from '../../services/email-invite-continuation.service.js';
import {
  renderInviteHtml,
  renderInviteUnavailableHtml,
  resolveInviteContinueUrl,
} from '../../services/team-invite-page.service.js';
import { resolveProductBrandName, resolveProductName } from '../../services/product-name.service.js';
import { describeInviteDestination } from '../../services/team-invite-copy.js';
import { parseRequestAccessFlag } from '../../services/access-request-flow.service.js';
import {
  renderAuthEntrypointHtml,
  sendAuthHtml,
  sendDeepLinkHandoff,
} from '../../services/auth-ui.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { isCustomSchemeUrl } from '../../utils/http-url.js';
import { verifyEmailToken } from '../../services/auth-verify-email.service.js';
import {
  buildSessionChoices,
  resolveAutoSelectedTeam,
  shouldPresentTeamChooser,
  type AutoSelectedTeam,
} from '../../services/first-login.service.js';
import { signLoginSession } from '../../services/login-session.service.js';
import { recordLoginLog } from '../../services/login-log.service.js';
import { resolveProductTeamBeforeTwoFa } from '../../services/required-team-placement.service.js';
import { AppError, isAppError } from '../../utils/errors.js';
import { parsePkceChallenge, type PkceChallenge } from '../../utils/pkce.js';
import { finalizeWithTwoFaPolicy } from '../../services/team-finalize.service.js';
import { lockAndAssertAuthenticationEpoch } from '../../services/authentication-epoch.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { tokenConsumeRateLimiter } from './rate-limit-keys.js';
import { recordAuthFunnelStep } from '../../services/auth-funnel.service.js';
import {
  buildAuthUrl,
  buildInviteRegistrationAuthUrl,
  buildLoginAuthUrl,
  buildTeamChooserAuthUrl,
  buildTwoFaAuthUrl,
} from './email-registration-link.urls.js';

const QuerySchema = z
  .object({
    config_url: z.string().min(1).max(2048),
    token: z.string().min(1).max(4096),
    redirect_url: z.string().min(1).max(2048).optional(),
    code_challenge: z.string().min(1).max(256).optional(),
    code_challenge_method: z.string().min(1).max(32).optional(),
    request_access: z.string().max(16).optional(),
    // Opaque relying-party CSRF value. UOA does not interpret it; it is bound to
    // this login and echoed verbatim on the final redirect.
    state: z.string().min(1).max(2048).optional(),
  })
  .strict();

function redirectNoStore(reply: FastifyReply, url: string): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
  reply.redirect(url, 302);
}

const LINK_OPENED_OUTCOMES = {
  LOGIN_LINK: 'valid_login_link',
  VERIFY_EMAIL: 'valid_verify_email',
  VERIFY_EMAIL_SET_PASSWORD: 'valid_set_password',
} as const;

function linkTokenErrorOutcome(err: unknown): string {
  const message = isAppError(err) ? err.message : '';
  // Team invitations share this route; keep them out of the sign-up outcomes.
  if (message === 'INVITE_EXPIRED' || message === 'INVITE_INVALID') return 'invite_unavailable';
  if (message === 'TOKEN_EXPIRED') return 'expired';
  if (message === 'TOKEN_ALREADY_USED') return 'already_used';
  return 'invalid';
}

function isEmailLinkTokenError(err: unknown): boolean {
  if (!isAppError(err)) return false;
  return [
    'INVALID_TOKEN',
    'INVALID_TOKEN_CONFIG_URL',
    'INVALID_TOKEN_TYPE',
    'TOKEN_ALREADY_USED',
    'TOKEN_EXPIRED',
    'INVITE_EXPIRED',
    'INVITE_INVALID',
  ].includes(err.message);
}

export function registerAuthEmailRegistrationLinkRoute(app: FastifyInstance): void {
  app.get(
    '/auth/email/link',
    {
      preHandler: [tokenConsumeRateLimiter, configVerifier],
    },
    async (request, reply) => {
      const { token, redirect_url, code_challenge, code_challenge_method, request_access, state } =
        QuerySchema.parse(request.query);

      const config = request.config;
      const configUrl = request.configUrl;
      if (!config || !configUrl) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_CONFIG');
      }
      // HEAD is what mail scanners send when they pre-check a link; it is not a person opening it.
      const recordLinkOpened = async (outcome: string) => {
        if (request.method === 'HEAD') return;
        await recordAuthFunnelStep(
          { domain: config.domain, step: 'email_link_opened', outcome },
          { prisma: request.adminDb },
        );
      };

      let pkce: PkceChallenge | undefined;
      try {
        pkce = parsePkceChallenge({
          codeChallenge: code_challenge,
          codeChallengeMethod: code_challenge_method,
        });
      } catch (err) {
        if (!isAppError(err) || err.message !== 'INVALID_PKCE_CHALLENGE') {
          throw err;
        }
        request.log.info({ err }, 'email link had an invalid PKCE challenge; rendering login');
        await recordLinkOpened('invalid_pkce');
        const html = await renderAuthEntrypointHtml({
          config,
          configUrl,
          cspNonce: reply.cspNonce?.script,
          requestUrl: buildLoginAuthUrl(
            configUrl,
            redirect_url,
            parseRequestAccessFlag(request_access),
            undefined,
          ),
        });
        sendAuthHtml(reply, html);
        return;
      }

      let type: 'LOGIN_LINK' | 'VERIFY_EMAIL_SET_PASSWORD' | 'VERIFY_EMAIL';
      try {
        type = await validateRegistrationEmailLandingToken(
          {
            token,
            config,
            configUrl,
          },
          { prisma: request.adminDb },
        );
      } catch (err) {
        if (!isEmailLinkTokenError(err)) {
          throw err;
        }
        await recordLinkOpened(linkTokenErrorOutcome(err));

        if (
          isAppError(err) &&
          (err.message === 'INVITE_EXPIRED' || err.message === 'INVITE_INVALID')
        ) {
          reply.header('Cache-Control', 'no-store, no-cache').header('Pragma', 'no-cache').header('Referrer-Policy', 'no-referrer')
            .status(400).type('text/html; charset=utf-8').send(renderInviteUnavailableHtml(err));
          return;
        }

        request.log.info({ err }, 'email link token could not be used; rendering login');
        const html = await renderAuthEntrypointHtml({
          config,
          configUrl,
          cspNonce: reply.cspNonce?.script,
          requestUrl: buildLoginAuthUrl(
            configUrl,
            redirect_url,
            parseRequestAccessFlag(request_access),
            pkce,
          ),
        });
        sendAuthHtml(reply, html);
        return;
      }

      if (!pkce) {
        // An emailed invitation has no code verifier, so it can never end in an
        // authorization code. Resolve what it should do instead — including for an
        // invitee who already has an account, whose LOGIN_LINK token would otherwise
        // fall through to a login restart that drops the invitation entirely.
        // Both reads and the acceptance write run on the admin connection: row-level
        // security refuses `domain_roles`/membership writes to the app role, and
        // consuming an invitation is exactly such a write.
        const continuation = await resolveEmailInviteContinuation(
          { token, configUrl, config },
          {
            inviteDeps: { prisma: request.adminDb },
            verifyDeps: { prisma: request.adminDb },
          },
        );
        // Registration emails always carry PKCE, so only an invitation or a damaged link lands here.
        await recordLinkOpened(continuation.kind === 'none' ? 'missing_pkce' : 'invite');

        // F5: an invitation opened from a mailbox ends here, with no product session and no
        // way back into the product unless UOA puts one on the page. Only a `redirect_url`
        // the config itself lists may become that link; anything else is dropped.
        const continueUrl = resolveInviteContinueUrl(config, redirect_url);
        const productName = resolveProductName(config);

        if (continuation.kind === 'registration') {
          const html = await renderAuthEntrypointHtml({
            config,
            configUrl,
            cspNonce: reply.cspNonce?.script,
            requestUrl: buildInviteRegistrationAuthUrl(
              configUrl,
              token,
              continuation.email,
              continueUrl,
              continuation.inviteName,
            ),
          });
          sendAuthHtml(reply, html);
          return;
        }

        if (continuation.kind === 'accepted') {
          request.log.info('email invitation accepted for an existing account without PKCE');
          const joined = describeInviteDestination(continuation.teamName, continuation.organisationName);
          const brand = resolveProductBrandName(config);
          const nextStep = brand
            ? `Sign in to ${brand} to get started.`
            : 'You can close this tab and sign in.';
          reply
            .header('Cache-Control', 'no-store, no-cache')
            .header('Pragma', 'no-cache')
            .header('Referrer-Policy', 'no-referrer')
            .status(200)
            .type('text/html; charset=utf-8')
            .send(
              renderInviteHtml({
                title: 'You’re in',
                body: continueUrl
                  ? `You’ve joined ${joined}.`
                  : `You’ve joined ${joined}. ${nextStep}`,
                continueUrl: resolveInviteContinueUrl(config, redirect_url, continuation),
                productName,
              }),
            );
          return;
        }

        if (continuation.kind === 'unavailable') {
          request.log.info(
            { err: continuation.error },
            'email invitation could not be accepted',
          );
          reply
            .header('Cache-Control', 'no-store, no-cache')
            .header('Pragma', 'no-cache')
            .header('Referrer-Policy', 'no-referrer')
            .status(400)
            .type('text/html; charset=utf-8')
            .send(renderInviteUnavailableHtml(continuation.error));
          return;
        }

        request.log.info('email link omitted PKCE challenge; rendering login restart');
        const html = await renderAuthEntrypointHtml({
          config,
          configUrl,
          cspNonce: reply.cspNonce?.script,
          requestUrl: buildLoginAuthUrl(
            configUrl,
            redirect_url,
            parseRequestAccessFlag(request_access),
            undefined,
          ),
        });
        sendAuthHtml(reply, html);
        return;
      }

      await recordLinkOpened(LINK_OPENED_OUTCOMES[type]);

      // LOGIN_LINK and VERIFY_EMAIL: auto-consume the token and redirect immediately.
      // No password needed — the user is signed in by clicking the link.
      if (type === 'LOGIN_LINK' || type === 'VERIFY_EMAIL') {
        try {
          const { userId, credentialEpoch, twoFaEnabled, acceptedInvite } = await verifyEmailToken(
            {
              token,
              requestAccess: parseRequestAccessFlag(request_access),
              config,
              configUrl,
            },
            { prisma: request.adminDb },
          );

          const redirectUrl = selectRedirectUrl({
            allowedRedirectUrls: config.redirect_urls,
            requestedRedirectUrl: redirect_url,
          });
          const rememberMe = config.session?.remember_me_default ?? true;
          const requestAccess = parseRequestAccessFlag(request_access);

          const authMethod = type === 'VERIFY_EMAIL' ? 'verify_email' : 'login_link';
          const continuation = await runInTransaction(request.adminDb, async (tx) => {
            await lockProductTeamPolicyShared(tx);
            const authenticationState = await lockAndAssertAuthenticationEpoch(
              { userId, domain: config.domain, credentialEpoch },
              { prisma: tx, fallbackTwoFaEnabled: twoFaEnabled },
            );

            // Keep exact first-placement selection, policy evaluation, and code/continuation
            // issuance in one BYPASSRLS transaction. The selected team may come from an
            // accepted invite or another recognized product.
            let selectedTeam: AutoSelectedTeam | null = acceptedInvite
              ? { orgId: acceptedInvite.orgId, teamId: acceptedInvite.teamId }
              : null;
            if (!acceptedInvite && config.login_flow?.team_selection === 'auto') {
              const choices = await buildSessionChoices(
                { userId, config },
                { crossProductPrisma: tx, policyPrisma: tx, prisma: tx },
              );
              selectedTeam = resolveAutoSelectedTeam(choices);
              if (shouldPresentTeamChooser(choices, selectedTeam)) {
                const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
                const loginToken = await signLoginSession({
                  userId,
                  credentialEpoch,
                  authMethod,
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
                }, { prisma: tx, verifiedEvent: { kind: 'local_credential' } });
                return { kind: 'team_chooser' as const, loginToken };
              }
            }
            selectedTeam ??= await resolveProductTeamBeforeTwoFa(
              { userId, config },
              { prisma: tx, teamPrisma: tx },
            );

            const outcome = await finalizeWithTwoFaPolicy(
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
            authMethod,
                codeChallenge: pkce.codeChallenge,
                codeChallengeMethod: pkce.codeChallengeMethod,
                ip: request.ip ?? null,
                ...(selectedTeam ?? {}),
              },
              {
                currentTwoFaEnabled: authenticationState.twoFaEnabled,
                policyLockHeld: true,
                policyPrisma: tx,
                prisma: tx,
                twoFaPolicyPrisma: tx,
                teamPrisma: tx,
              },
            );
            return { kind: 'finalized' as const, outcome };
          });

          if (continuation.kind === 'team_chooser') {
            redirectNoStore(
              reply,
              buildTeamChooserAuthUrl(
                configUrl,
                redirectUrl,
                continuation.loginToken,
                requestAccess,
                pkce,
              ),
            );
            return;
          }

          const { outcome } = continuation;

          if (outcome.kind === 'twofa') {
            redirectNoStore(
              reply,
              buildTwoFaAuthUrl(configUrl, redirectUrl, {
                requestAccess,
                kind: 'challenge',
                token: outcome.twofa_token,
              }),
            );
            return;
          }

          if (outcome.kind === 'twofa_enroll_required') {
            redirectNoStore(
              reply,
              buildTwoFaAuthUrl(configUrl, redirectUrl, {
                requestAccess,
                kind: 'enrollment',
                token: outcome.setup.setup_token,
              }),
            );
            return;
          }

          try {
            await recordLoginLog(
              {
                userId,
                domain: config.domain,
                authMethod,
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

          const finalUrl = outcome.finalResult.redirectTo;
          if (finalUrl) {
            if (isCustomSchemeUrl(finalUrl)) {
              await sendDeepLinkHandoff(reply, {
                config,
                configUrl,
                target: finalUrl,
              });
              return;
            }
            redirectNoStore(reply, finalUrl);
            return;
          }
        } catch (err) {
          request.log.error({ err }, 'email link auto-consume failed');
          throw err;
        }

        throw new AppError('INTERNAL', 500, 'AUTH_REDIRECT_MISSING');
      }

      // VERIFY_EMAIL_SET_PASSWORD: render the Auth UI with the set-password view.
      const html = await renderAuthEntrypointHtml({
        config,
        configUrl,
        cspNonce: reply.cspNonce?.script,
        requestUrl: buildAuthUrl(
          configUrl,
          redirect_url,
          token,
          type,
          parseRequestAccessFlag(request_access),
          pkce,
        ),
      });
      sendAuthHtml(reply, html);
    },
  );
}
