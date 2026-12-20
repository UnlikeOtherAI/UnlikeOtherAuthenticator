import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { getAuthServiceIdentifier, getEnv, requireEnv } from '../../config/env.js';
import { runWithRequestAdminTransaction } from '../../plugins/tenant-context.plugin.js';
import { AppError } from '../../utils/errors.js';
import {
  assertConfigDomainMatchesConfigUrl,
  validateConfigFields,
  verifyConfigJwtSignatureWithKeyDomain,
} from '../../services/config.service.js';
import { containsSecretValue } from '../../services/config-secret-scan.service.js';
import { normalizeDomain } from '../../utils/domain.js';
import { readConfigJwtFromTrustedSource } from '../../services/config-jwt-source.service.js';
import { applyDomainRedirectAllowlist } from '../../services/domain-redirect-allowlist.service.js';
import { LOGIN_SESSION_AUDIENCE } from '../../config/constants.js';
import {
  buildSessionChoices,
  resolveAutoSelectedTeam,
  shouldPresentTeamChooser,
  type AutoSelectedTeam,
} from '../../services/first-login.service.js';
import { signLoginSession } from '../../services/login-session.service.js';
import { assertSocialProviderAllowed } from '../../services/social/index.js';
import { getSocialProfileFromCode } from '../../services/social/provider-profile.service.js';
import { loginWithSocialProfile } from '../../services/social/social-login.service.js';
import { verifySocialState } from '../../services/social/social-state.service.js';
import {
  clearSocialInviteCookie,
  clearSocialStateCookie,
  readSocialInviteCookie,
  socialStateCookieMatches,
  readXSocialContextCookie,
  clearXSocialContextCookie,
} from '../../services/social/social-state-cookie.js';
import {
  acceptTeamInviteTokenForSocialLogin,
  getTeamInviteLandingData,
} from '../../services/team-invite.service.js';
import { setSocialCallbackDebugContext } from '../../services/auth-debug-page.service.js';
import { recordLoginLog } from '../../services/login-log.service.js';
import { lockProductTeamPolicyShared } from '../../services/product-team-policy-lock.service.js';
import { sendDeepLinkHandoff } from '../../services/auth-ui.service.js';
import { isCustomSchemeUrl } from '../../utils/http-url.js';
import { requestRegistrationInstructions } from '../../services/auth-register.service.js';
import { resolveProductTeamBeforeTwoFa } from '../../services/required-team-placement.service.js';
import { finalizeWithTwoFaPolicy } from '../../services/team-finalize.service.js';
import { selectRedirectUrl } from '../../services/authorization-code.service.js';
import { lockAndAssertAuthenticationEpoch } from '../../services/authentication-epoch.service.js';
import { lockRefreshSessionUserDomain } from '../../services/refresh-session-lock.service.js';
import { socialCallbackRateLimiter } from './rate-limit-keys.js';
import { isPublicSocialState } from '../../services/oauth/social-ticket.service.js';
import { handlePublicSocialCallback } from '../../services/oauth/social-login.service.js';
import { rememberCompletedSocialProvider } from '../../services/social/social-browser-preference.service.js';
import { bindFacebookIdentity, prepareFacebookProfile } from '../../services/social/facebook-email-proof-callback.service.js';
import { clearFacebookProofCookie, parseFacebookProofCode, readFacebookProofCookie } from '../../services/social/facebook-email-proof.service.js';

const ParamsSchema = z.object({
  provider: z.enum(['google', 'apple', 'facebook', 'github', 'linkedin', 'x']),
});

const QuerySchema = z
  .object({
    code: z.string().min(1).max(2048).optional(),
    state: z.string().min(1).max(4096).optional(),
    error: z.string().min(1).max(256).optional(),
  })
  .passthrough();

function buildAuthFailedRedirectUrl(redirectUrl: string, state?: string): string {
  const u = new URL(redirectUrl);
  u.searchParams.set('error', 'auth_failed');
  // Echoed on failure as well as success so the relying party can match the
  // outcome to its pending record instead of leaving it to time out.
  if (state) u.searchParams.set('state', state);
  return u.toString();
}

function redirectNoStore(reply: FastifyReply, url: string): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
  reply.redirect(url, 302);
}

export function registerAuthCallbackRoute(app: FastifyInstance): void {
  app.route({
    method: ['GET', 'POST'],
    url: '/auth/callback/:provider',
    preHandler: [socialCallbackRateLimiter],
    handler: async (request, reply) => {
      const { provider } = ParamsSchema.parse(request.params);
      if (request.method === 'POST' && provider !== 'apple') {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_SOCIAL_CALLBACK_METHOD');
      }
      const { code, state, error } = QuerySchema.parse(
        request.method === 'POST' ? request.body : request.query,
      );

      if (state && isPublicSocialState(state)) return handlePublicSocialCallback(request, reply, state, code, provider, error);

      const xContext = provider === 'x' ? readXSocialContextCookie(request) : null;
      if (provider === 'x') clearXSocialContextCookie(reply);
      const facebookProofCookie = provider === 'facebook' ? readFacebookProofCookie(request) : null;
      if (provider === 'facebook') clearFacebookProofCookie(reply);

      // Any provider error is a generic auth failure. Don't leak specifics.
      if (error) {
        throw new AppError('UNAUTHORIZED', 401, 'SOCIAL_PROVIDER_ERROR');
      }

      if (!code || !state) {
        throw new AppError('BAD_REQUEST', 400, 'MISSING_SOCIAL_CALLBACK_PARAMS');
      }
      if (provider === 'x' && (!xContext || xContext.state !== state)) {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_SOCIAL_STATE');
      }

      const { SHARED_SECRET, CONFIG_JWKS_URL } = requireEnv('SHARED_SECRET', 'CONFIG_JWKS_URL');
      const authServiceIdentifier = getAuthServiceIdentifier();
      const env = getEnv();
      const baseUrl = (env.PUBLIC_BASE_URL ?? `http://${env.HOST}:${env.PORT}`).trim().replace(/\/+$/, '');

      const socialState = await verifySocialState({
        stateJwt: xContext?.stateJwt ?? state,
        sharedSecret: SHARED_SECRET,
        audience: authServiceIdentifier,
        issuer: `${baseUrl}/social-state`,
      });

      // The verified state — not the query string — carries config_url/redirect_url
      // at the callback. Seed the debug context so any failure from here on (incl.
      // the cookie check below) reports the real URLs and a callback-stage hint
      // instead of the misleading "config_url is missing".
      setSocialCallbackDebugContext(request, {
        configUrl: socialState.config_url,
        redirectUrl: socialState.redirect_url,
      });

      // Login-CSRF protection: the state nonce must match the signed, HttpOnly
      // cookie set on the browser that initiated the flow. Clear the cookie first
      // so it is single-use regardless of outcome, then reject (generically) on
      // any mismatch or missing/forged cookie.
      const nonceMatches = socialStateCookieMatches(request, socialState.nonce);
      const inviteToken = socialState.team_invite ? readSocialInviteCookie(request) : null;
      clearSocialStateCookie(reply);
      clearSocialInviteCookie(reply);
      if (!nonceMatches || (socialState.team_invite && !inviteToken)) {
        throw new AppError('BAD_REQUEST', 400, 'INVALID_SOCIAL_STATE');
      }

      if (socialState.provider !== provider) {
        throw new AppError('BAD_REQUEST', 400, 'SOCIAL_PROVIDER_MISMATCH');
      }

      const configUrl = socialState.config_url;
      const requestedRedirectUrl = socialState.redirect_url;

      // Brief 22.1 + 22.4: fetch and verify config on each auth initiation.
      const configJwt = await readConfigJwtFromTrustedSource(configUrl);
      const { payload, keyDomain } = await verifyConfigJwtSignatureWithKeyDomain(configJwt, CONFIG_JWKS_URL);
      if (containsSecretValue(payload, SHARED_SECRET)) throw new AppError('BAD_REQUEST', 400, 'CONFIG_PAYLOAD_SECRET_REJECTED');
      const baseConfig = validateConfigFields(payload);
      assertConfigDomainMatchesConfigUrl(baseConfig.domain, configUrl);
      if (keyDomain && normalizeDomain(keyDomain) !== normalizeDomain(baseConfig.domain)) throw new AppError('BAD_REQUEST', 400, 'CONFIG_KEY_DOMAIN_MISMATCH');
      assertSocialProviderAllowed({ config: baseConfig, provider });

      // Mirror configVerifier (which doesn't run here — the provider redirect is unauthenticated
      // and config_url travels inside `state`): union any admin-managed redirect allowlist so the
      // redirect check below enforces the same merged set as the other auth routes.
      const config = await applyDomainRedirectAllowlist(baseConfig);

      request.config = config;
      request.configUrl = configUrl;

      // Re-validate redirect URL against current config (config can change between initiation and callback).
      const redirectUrl = selectRedirectUrl({
        allowedRedirectUrls: config.redirect_urls,
        requestedRedirectUrl,
      });

      const facebookProofId = provider === 'facebook' ? parseFacebookProofCode(code) : null;
      let profile = facebookProofId
        ? null
        : await getSocialProfileFromCode(provider, code, baseUrl, xContext?.codeVerifier);
      if (provider === 'facebook') {
        const prepared = await prepareFacebookProfile({
          profile, proofId: facebookProofId, proofCookie: facebookProofCookie,
          stateJwt: state, state: socialState, inviteToken, config,
          prisma: request.adminDb, reply,
        });
        if (!prepared) {
          const u = new URL(`${baseUrl}/auth`);
          u.searchParams.set('config_url', configUrl);
          u.searchParams.set('flow', 'facebook_proof');
          redirectNoStore(reply, u.toString());
          return;
        }
        profile = prepared.profile;
      }
      if (!profile) throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');

      const outcome = await runWithRequestAdminTransaction(request, async (prisma) => {
        await lockProductTeamPolicyShared(prisma);

        if (!profile.emailVerified) {
          await requestRegistrationInstructions(
            {
              email: profile.email,
              config,
              configUrl,
              redirectUrl,
              state: socialState.state,
              requestAccess: socialState.request_access === true,
              codeChallenge: socialState.code_challenge,
              codeChallengeMethod: socialState.code_challenge_method,
            },
            { prisma },
          );
          return { kind: 'auth_failed' as const };
        }

        // Validate the invitation while its pre-user epoch proof is still true. A newly created
        // social identity intentionally makes that proof inapplicable afterwards; the consume
        // helper below binds the verified social email and resulting user row instead.
        const invite = inviteToken
          ? await getTeamInviteLandingData(
              { token: inviteToken, configUrl, config },
              { prisma },
            )
          : null;
        if (invite && invite.email.toLowerCase() !== profile.email.trim().toLowerCase()) {
          return { kind: 'auth_failed' as const };
        }

        const socialLoginResult = await loginWithSocialProfile(
          {
            profile,
            config,
            requestAccess: socialState.request_access === true,
            ip: request.ip ?? null,
          },
          {
            prisma,
            allowInviteRegistration: Boolean(invite),
            skipAutoPlacement: Boolean(invite),
            beforeExistingUserUpdate: async (userId) =>
              lockRefreshSessionUserDomain({ userId, domain: config.domain }, { prisma }),
          },
        );

        if (socialLoginResult.status === 'blocked') {
          return { kind: 'auth_failed' as const };
        }

        const { userId, twoFaEnabled } = socialLoginResult;
        if (provider === 'facebook') {
          await bindFacebookIdentity({ userId, profile, proofId: facebookProofId, prisma });
        }
        const returnedEpoch = (socialLoginResult as { credentialEpoch?: unknown }).credentialEpoch;
        if (
          returnedEpoch !== undefined &&
          (typeof returnedEpoch !== 'number' ||
            !Number.isInteger(returnedEpoch) ||
            returnedEpoch < 0)
        ) {
          throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
        }
        let credentialEpoch = typeof returnedEpoch === 'number' ? returnedEpoch : 0;
        if (returnedEpoch === undefined && getEnv().DATABASE_URL) {
          const currentUser = await prisma.user.findUnique({
            where: { lifecycleStatus: 'ACTIVE', id: userId },
            select: { tokenVersion: true },
          });
          if (!currentUser) {
            throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
          }
          credentialEpoch = currentUser.tokenVersion;
        }
        const authenticationState = await lockAndAssertAuthenticationEpoch(
          { userId, domain: config.domain, credentialEpoch },
          { prisma, fallbackTwoFaEnabled: twoFaEnabled },
        );
        const rememberMe = config.session?.remember_me_default ?? true;

        const acceptedInvite = inviteToken
          ? await acceptTeamInviteTokenForSocialLogin(
              {
                token: inviteToken,
                configUrl,
                config,
                userId,
                credentialEpoch,
                email: profile.email,
              },
              { prisma },
            )
          : null;

        // A direct invitation is an account/membership-creation flow, not a relying-party OAuth
        // request. No PKCE challenge means there is no client-held verifier to bind an auth code
        // to, so complete the invite without issuing a browser-visible authorization result.
        if (acceptedInvite && !socialState.code_challenge) {
          return { kind: 'invite_accepted' as const, userId, acceptedInvite };
        }

        let autoSelectedTeam: AutoSelectedTeam | null = acceptedInvite
          ? { orgId: acceptedInvite.orgId, teamId: acceptedInvite.teamId }
          : null;
        if (!acceptedInvite && (socialState.machine_request_id || socialState.machine_management || socialState.management_org_id || config.login_flow?.team_selection === 'auto')) {
          const choices = await buildSessionChoices(
            { userId, config },
            {
              crossProductPrisma: prisma,
              policyPrisma: prisma,
              prisma,
            },
          );
          autoSelectedTeam = resolveAutoSelectedTeam(choices);
          if (socialState.machine_request_id || socialState.machine_management || shouldPresentTeamChooser(choices, autoSelectedTeam)) {
            const loginToken = await signLoginSession({
              userId,
              credentialEpoch,
              authMethod: provider,
              config,
              configUrl,
              redirectUrl,
              rememberMe,
              requestAccess: socialState.request_access === true,
              state: socialState.state,
              codeChallenge: socialState.code_challenge,
              codeChallengeMethod: socialState.code_challenge_method,
              sharedSecret: SHARED_SECRET,
              audience: LOGIN_SESSION_AUDIENCE,
            }, { prisma: prisma, verifiedEvent: { kind: 'provider', authenticatedAt: null } });
            return { kind: 'team_chooser' as const, loginToken };
          }
        }

        autoSelectedTeam ??= await resolveProductTeamBeforeTwoFa(
          { userId, config },
          { prisma, teamPrisma: prisma },
        );

        // The team decision happens before 2FA: an explicit chooser returns above, while an
        // unambiguous auto-skip is carried through any 2FA bridge and bound to the final code.
        const finalized = await finalizeWithTwoFaPolicy(
          {
            userId,
            credentialEpoch,
            twoFaEnabled,
            config,
            configUrl,
            redirectUrl,
            rememberMe,
            state: socialState.state,
            requestAccess: socialState.request_access === true,
            primaryJustVerified: true,
            verifiedPrimaryEvent: { kind: 'provider', authenticatedAt: null },
            authMethod: provider,
            codeChallenge: socialState.code_challenge,
            codeChallengeMethod: socialState.code_challenge_method,
            ip: request.ip ?? null,
            ...(autoSelectedTeam ?? {}),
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

        if (finalized.kind !== 'granted') {
          return finalized.kind === 'twofa_enroll_required'
            ? {
                kind: 'twofa_enroll_required' as const,
                setupToken: finalized.setup.setup_token,
              }
            : finalized;
        }

        return { ...finalized, userId };
      });

      // After the login committed, never inside it: a failed best-effort write inside the
      // transaction would abort it, and the issued code would silently roll back with it.
      const recordSocialLogin = async (userId: string): Promise<void> => {
        try {
          await recordLoginLog(
            {
              userId,
              email: profile.email,
              domain: config.domain,
              authMethod: provider,
              providerSubject: profile.providerSubject,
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
      };

      if (outcome.kind === 'auth_failed') {
        redirectNoStore(reply, buildAuthFailedRedirectUrl(redirectUrl, socialState.state));
        return;
      }

      if (outcome.kind === 'invite_accepted') {
        await recordSocialLogin(outcome.userId);
        const u = new URL(`${baseUrl}/auth`);
        u.searchParams.set('config_url', configUrl);
        u.searchParams.set('flow', 'invite_accepted');
        u.searchParams.set('redirect_url', redirectUrl);
        u.searchParams.set('uoa_invite_org', outcome.acceptedInvite.orgId);
        u.searchParams.set('uoa_invite_team', outcome.acceptedInvite.teamId);
        redirectNoStore(reply, u.toString());
        return;
      }

      if (outcome.kind === 'twofa') {
        const u = new URL(`${baseUrl}/auth`);
        u.searchParams.set('config_url', configUrl);
        u.searchParams.set('redirect_url', redirectUrl);
        u.searchParams.set('twofa_token', outcome.twofa_token);
        if (socialState.request_access === true) {
          u.searchParams.set('request_access', 'true');
        }
        redirectNoStore(reply, u.toString());
        return;
      }

      if (outcome.kind === 'team_chooser') {
        const u = new URL(`${baseUrl}/auth`);
        u.searchParams.set('config_url', configUrl);
        u.searchParams.set('redirect_url', redirectUrl);
        // Gap-fix B follow-up: unlike the twofa/twofa_enroll redirects below (whose bridge JWTs
        // embed the PKCE challenge — signTwoFaChallenge/startTwoFactorSetup carry it inside the
        // token), the login_token bridge holds only userId+domain. The SPA must re-present the
        // challenge on POST /auth/select-team, where issueAuthorizationCode requires it — so it
        // has to survive this redirect via the URL, same as email-registration-link.ts's
        // buildTeamChooserAuthUrl.
        if (socialState.code_challenge && socialState.code_challenge_method) {
          u.searchParams.set('code_challenge', socialState.code_challenge);
          u.searchParams.set('code_challenge_method', socialState.code_challenge_method);
        }
        u.searchParams.set('login_token', outcome.loginToken);
        if (socialState.team_hint) u.searchParams.set('team_hint', socialState.team_hint);
        u.searchParams.set('flow', socialState.management_org_id ? 'organisation_management' : 'team_chooser');
        if (socialState.management_org_id) u.searchParams.set('management_org_id', socialState.management_org_id);
        if (socialState.machine_request_id) u.searchParams.set('machine_request_id', socialState.machine_request_id);
        if (socialState.machine_management) u.searchParams.set('machine_management', 'true');
        if (socialState.request_access === true) {
          u.searchParams.set('request_access', 'true');
        }
        redirectNoStore(reply, u.toString());
        return;
      }

      if (outcome.kind === 'twofa_enroll_required') {
        const u = new URL(`${baseUrl}/auth`);
        u.searchParams.set('config_url', configUrl);
        u.searchParams.set('redirect_url', redirectUrl);
        u.searchParams.set('twofa_enroll_required', 'true');
        u.searchParams.set('twofa_setup_token', outcome.setupToken);
        if (socialState.request_access === true) {
          u.searchParams.set('request_access', 'true');
        }
        redirectNoStore(reply, u.toString());
        return;
      }

      await recordSocialLogin(outcome.userId);

      if (outcome.finalResult.status === 'granted') rememberCompletedSocialProvider(reply, provider);

      if (isCustomSchemeUrl(outcome.finalResult.redirectTo)) {
        // Native deep link: hand off via a "signed in" page instead of a 302 to a custom
        // scheme, which would launch the app but strand the browser on a blank tab.
        await sendDeepLinkHandoff(reply, {
          config,
          configUrl,
          target: outcome.finalResult.redirectTo,
        });
        return;
      }

      redirectNoStore(reply, outcome.finalResult.redirectTo);
    },
  });
}
