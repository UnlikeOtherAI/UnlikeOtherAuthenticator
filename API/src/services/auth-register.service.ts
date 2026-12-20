import { randomBytes } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';
import argon2 from 'argon2';

import type { ClientConfig } from './config.service.js';

import { EMAIL_TOKEN_TTL_MS } from '../config/constants.js';
import { getAdminAuthDomain, getEnv, requireEnv } from '../config/env.js';
import { getPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { isAdminSuperuserBootstrap } from './domain-role.service.js';
import { buildUserIdentity } from './user-scope.service.js';
import { extractEmailTheme } from './email-theme.service.js';
import {
  sendAccountExistsEmail,
  sendLoginLinkEmail,
  sendVerifyEmailEmail,
  sendVerifyEmailSetPasswordEmail,
  sendRegistrationVerificationEmail,
} from './email.service.js';
import { extractEmailDomain } from '../utils/email-domain.js';
import { generateEmailToken, hashEmailToken } from '../utils/verification-token.js';
import { isPrincipalBannedForRegistration } from './ban-policy.service.js';

/**
 * Brief 11: Registration must not reveal whether the email exists.
 *
 * Task 4.3 implements the endpoint + constant response behavior.
 * Task 4.4 will implement "email determines next step" (existing -> login link,
 * new -> verification + set password) without changing the public response.
 */
type RegisterPrisma = PrismaClient;

type RegisterDeps = {
  env?: ReturnType<typeof getEnv>;
  now?: () => Date;
  sharedSecret?: string;
  sendAccountExistsEmail?: typeof sendAccountExistsEmail;
  sendLoginLinkEmail?: typeof sendLoginLinkEmail;
  sendVerifyEmailEmail?: typeof sendVerifyEmailEmail;
  sendVerifyEmailSetPasswordEmail?: typeof sendVerifyEmailSetPasswordEmail;
  generateEmailToken?: typeof generateEmailToken;
  hashEmailToken?: typeof hashEmailToken;
  consumeAccountFlowTimingBudget?: () => Promise<void>;
  isPrincipalBannedForRegistration?: typeof isPrincipalBannedForRegistration;
  prisma?: RegisterPrisma;
};

/**
 * What happened to the email behind the generic response, for the sign-up funnel only
 * (Docs/Auth/signup-funnel-metrics.md). Never returned to the caller of the public endpoint.
 */
export type RegistrationDelivery =
  | 'verification_sent'
  | 'verification_failed'
  | 'login_link_sent'
  | 'login_link_failed'
  | 'blocked';

type RegistrationInstructionResult =
  | { status: 'sent'; delivery?: RegistrationDelivery }
  | { status: 'existing_user' };

/**
 * Brief 11: equalize CPU/IO between the user-exists and user-missing/blocked branches
 * so the response time does not leak account existence or registration eligibility.
 * Argon2id is the heaviest single step in the exists branch (HMAC + token.create +
 * email send) — matching its cost within an order of magnitude is enough. The hash
 * result is discarded; no token persisted and no mail sent.
 */
async function consumeAccountFlowTimingBudget(): Promise<void> {
  try {
    await argon2.hash(randomBytes(16).toString('hex'), {
      type: argon2.argon2id,
      timeCost: 3,
      memoryCost: 2 ** 15,
      parallelism: 1,
      hashLength: 32,
    });
  } catch {
    // Never let a timing-equalisation failure surface as an account-flow error.
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function buildRegistrationEmailLandingLink(params: {
  baseUrl: string;
  token: string;
  configUrl: string;
  redirectUrl?: string;
  /** Relying-party opaque `state`. Carried in the emailed link exactly like the
   *  redirect URL and PKCE challenge already are — none of the three is secret,
   *  and all three must survive to the final redirect. */
  state?: string;
  requestAccess?: boolean;
  codeChallenge?: string;
  codeChallengeMethod?: 'S256';
}): string {
  const baseUrl = normalizeBaseUrl(params.baseUrl);
  // Neutral landing route for registration flows (existing-user login link vs new-user
  // verify+set-password) to avoid leaking account state via URL semantics.
  const url = new URL(`${baseUrl}/auth/email/link`);
  url.searchParams.set('token', params.token);
  url.searchParams.set('config_url', params.configUrl);
  if (params.redirectUrl) {
    url.searchParams.set('redirect_url', params.redirectUrl);
  }
  if (params.state) {
    url.searchParams.set('state', params.state);
  }
  if (params.requestAccess) {
    url.searchParams.set('request_access', 'true');
  }
  if (params.codeChallenge) {
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', params.codeChallengeMethod ?? 'S256');
  }
  return url.toString();
}

export function isEmailAuthMethodAllowed(config: ClientConfig): boolean {
  return (
    config.enabled_auth_methods.includes('email_password') ||
    config.registration_mode === 'passwordless' ||
    Boolean(config.login_flow?.email_code_enabled)
  );
}

export function isNewUserEmailRegistrationAllowed(params: {
  email: string;
  config: ClientConfig;
  requestAccess?: boolean;
  adminDomain?: boolean;
}): boolean {
  if (params.config.allow_registration === false) {
    return false;
  }
  // Align issuance with verify-email consumption: password_required registration
  // mints VERIFY_EMAIL_SET_PASSWORD, which requires email_password to be enabled.
  if (
    params.config.registration_mode !== 'passwordless' &&
    !params.config.enabled_auth_methods.includes('email_password')
  ) {
    return false;
  }

  if (params.requestAccess && params.config.access_requests?.enabled && !params.adminDomain) {
    return true;
  }

  const domains = params.config.allowed_registration_domains;
  if (!domains?.length) {
    return true;
  }

  const emailDomain = extractEmailDomain(params.email);
  if (!emailDomain) {
    return false;
  }

  return domains.includes(emailDomain);
}

export async function requestRegistrationInstructions(
  params: {
    email: string;
    config: ClientConfig;
    configUrl: string;
    redirectUrl?: string;
    state?: string;
    requestAccess?: boolean;
    codeChallenge?: string;
    codeChallengeMethod?: 'S256';
    ip?: string | null;
    browserRegistration?: { completionToken: string; link: string; code: string; expiresAt: Date };
  },
  deps?: RegisterDeps,
): Promise<RegistrationInstructionResult> {
  const env = deps?.env ?? getEnv();

  // Keep API behavior stable in environments where the DB isn't configured yet.
  if (!env.DATABASE_URL) return { status: 'sent' };

  const { userKey, domain, email } = buildUserIdentity({
    userScope: params.config.user_scope,
    email: params.email,
    domain: params.config.domain,
  });

  // Admin ban list (domain scope). A banned email/pattern/IP gets the same silent,
  // timing-equalised response as a blocked registration — never reveal the ban.
  const banned = await (deps?.isPrincipalBannedForRegistration ?? isPrincipalBannedForRegistration)(
    {
      domain: params.config.domain,
      email: params.email,
      ip: params.ip ?? null,
    },
  );
  if (banned || !isEmailAuthMethodAllowed(params.config)) {
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return { status: 'sent', delivery: 'blocked' };
  }

  const prisma = deps?.prisma ?? getPrisma();
  const existing = await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', userKey },
    select: { id: true, tokenVersion: true },
  });

  if (existing && params.config.existing_user_registration_behavior === 'inline_sign_in') {
    // The 409-style existing_user response is an explicit existence signal by design, but
    // consume the same timing budget as every other exit so no path through this function
    // is the odd one out on response shape.
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return { status: 'existing_user' };
  }

  const adminDomain = normalizeDomain(params.config.domain) === normalizeDomain(getAdminAuthDomain(env));
  const adminBootstrap = !existing && adminDomain && params.config.enabled_auth_methods.includes('email_password')
    ? await isAdminSuperuserBootstrap({ env, prisma, domain: params.config.domain, email })
    : false;
  if (
    !existing &&
    !adminBootstrap &&
    !isNewUserEmailRegistrationAllowed({
      email,
      config: params.config,
      requestAccess: params.requestAccess,
      adminDomain,
    })
  ) {
    // Don't leak "registration blocked" vs "registration in progress" via timing.
    await (deps?.consumeAccountFlowTimingBudget ?? consumeAccountFlowTimingBudget)();
    return { status: 'sent', delivery: 'blocked' };
  }

  const token = params.browserRegistration?.completionToken ?? (deps?.generateEmailToken ? deps.generateEmailToken() : generateEmailToken());
  const sharedSecret = deps?.sharedSecret ?? requireEnv('SHARED_SECRET').SHARED_SECRET;
  const tokenHash = deps?.hashEmailToken
    ? deps.hashEmailToken(token, sharedSecret)
    : hashEmailToken(token, sharedSecret);

  const now = deps?.now ? deps.now() : new Date();
  const expiresAt = params.browserRegistration?.expiresAt ?? new Date(now.getTime() + EMAIL_TOKEN_TTL_MS);

  const type = existing
    ? 'LOGIN_LINK'
    : params.config.registration_mode === 'passwordless'
      ? 'VERIFY_EMAIL'
      : 'VERIFY_EMAIL_SET_PASSWORD';
  await prisma.verificationToken.create({
    data: {
      type,
      email,
      userKey,
      domain,
      configUrl: params.configUrl,
      tokenHash,
      expiresAt,
      userId: existing?.id ?? null,
      tokenVersion: existing?.tokenVersion ?? null,
    },
  });

  const baseUrl = env.PUBLIC_BASE_URL
    ? normalizeBaseUrl(env.PUBLIC_BASE_URL)
    : `http://${env.HOST}:${env.PORT}`;

  const theme = extractEmailTheme(params.config);

  if (params.browserRegistration) {
    const delivered = await sendRegistrationVerificationEmail({
      to: email, link: params.browserRegistration.link, code: params.browserRegistration.code, theme,
    });
    return { status: 'sent', delivery: existing
      ? (delivered === false ? 'login_link_failed' : 'login_link_sent')
      : (delivered === false ? 'verification_failed' : 'verification_sent') };
  }

  if (existing) {
    const link = buildRegistrationEmailLandingLink({
      baseUrl,
      token,
      configUrl: params.configUrl,
      redirectUrl: params.redirectUrl,
      state: params.state,
      requestAccess: params.requestAccess,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
    });
    const delivered = await (deps?.sendAccountExistsEmail ?? sendAccountExistsEmail)({
      to: email,
      link,
      theme,
    });
    return { status: 'sent', delivery: delivered === false ? 'login_link_failed' : 'login_link_sent' };
  }

  const link = buildRegistrationEmailLandingLink({
    baseUrl,
    token,
    configUrl: params.configUrl,
    redirectUrl: params.redirectUrl,
    state: params.state,
    requestAccess: params.requestAccess,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
  });
  const send =
    type === 'VERIFY_EMAIL'
      ? (deps?.sendVerifyEmailEmail ?? sendVerifyEmailEmail)
      : (deps?.sendVerifyEmailSetPasswordEmail ?? sendVerifyEmailSetPasswordEmail);
  const delivered = await send({ to: email, link, theme });
  return { status: 'sent', delivery: delivered === false ? 'verification_failed' : 'verification_sent' };
}
