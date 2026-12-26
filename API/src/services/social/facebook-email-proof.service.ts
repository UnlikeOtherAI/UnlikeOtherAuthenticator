import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';

import { LOGIN_CODE_MAX_ATTEMPTS, LOGIN_CODE_TTL_MS } from '../../config/constants.js';
import { getAuthServiceIdentifier, getEnv, requireEnv } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { hashEmailToken } from '../../utils/verification-token.js';
import type { ClientConfig } from '../config.service.js';
import { sendLoginCodeEmail } from '../email.service.js';
import { extractEmailTheme } from '../email-theme.service.js';
import { validateSocialProfile, type SocialProfile } from './provider.base.js';
import { generateSocialStateNonce } from './social-state-cookie.js';
import { signSocialState, type SocialState } from './social-state.service.js';

const COOKIE_NAME = 'uoa_facebook_email_proof';
const COOKIE_PATH = '/auth';
const PROOF_CODE_PREFIX = 'facebook-proof:';

export type FacebookProofState = SocialState | { native_flow_id: string };

type ProofPrisma = Pick<PrismaClient, 'facebookEmailProof'> &
  Partial<Pick<PrismaClient, '$transaction' | '$queryRaw'>>;
export type FacebookProofCookie = { id: string; nonce: string };

function failed(): AppError {
  return new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
}

function hashScoped(value: string): string {
  return hashEmailToken(value, requireEnv('SHARED_SECRET').SHARED_SECRET);
}

function equalHash(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieOptions() {
  return { httpOnly: true, secure: true, sameSite: 'lax' as const, path: COOKIE_PATH, signed: true };
}

export function readFacebookProofCookie(request: FastifyRequest): FacebookProofCookie | null {
  const raw = request.cookies?.[COOKIE_NAME];
  if (typeof raw !== 'string') return null;
  const unsigned = request.unsignCookie(raw);
  if (!unsigned.valid || typeof unsigned.value !== 'string') return null;
  try {
    const value: unknown = JSON.parse(unsigned.value);
    if (!value || typeof value !== 'object') return null;
    const { id, nonce } = value as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) ||
        typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return null;
    return { id, nonce };
  } catch {
    return null;
  }
}

export function clearFacebookProofCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { ...cookieOptions(), maxAge: 0 });
}

export function facebookProofCode(id: string): string {
  return `${PROOF_CODE_PREFIX}${id}`;
}

export function parseFacebookProofCode(code: string): string | null {
  const id = code.startsWith(PROOF_CODE_PREFIX) ? code.slice(PROOF_CODE_PREFIX.length) : '';
  return /^[0-9a-f-]{36}$/.test(id) ? id : null;
}

export async function issueFacebookEmailProof(params: {
  profile: SocialProfile;
  state: FacebookProofState;
  inviteToken: string | null;
  config: ClientConfig;
  prisma: ProofPrisma;
  reply: FastifyReply;
}): Promise<void> {
  if (!params.profile.providerSubject) throw failed();
  const id = randomUUID();
  const nonce = randomBytes(32).toString('base64url');
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const now = new Date();
  await params.prisma.facebookEmailProof.create({
    data: {
      id,
      email: params.profile.email,
      providerSubject: params.profile.providerSubject,
      name: params.profile.name,
      avatarUrl: params.profile.avatarUrl,
      stateJson: JSON.stringify(params.state),
      inviteToken: params.inviteToken,
      browserHash: hashScoped(`${id}:${nonce}`),
      codeHash: hashScoped(`${id}:${code}`),
      expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MS),
    },
  });
  await sendLoginCodeEmail({ to: params.profile.email, code, theme: extractEmailTheme(params.config) });
  params.reply.setCookie(COOKIE_NAME, JSON.stringify({ id, nonce }), {
    ...cookieOptions(),
    maxAge: Math.floor(LOGIN_CODE_TTL_MS / 1000),
  });
}

async function loadProof(params: {
  cookie: FacebookProofCookie | null;
  prisma: ProofPrisma;
  requireVerified: boolean;
  completionStateJwt?: string;
}) {
  if (!params.cookie) throw failed();
  const proof = await params.prisma.facebookEmailProof.findUnique({ where: { id: params.cookie.id } });
  if (!proof || proof.usedAt || proof.expiresAt.getTime() <= Date.now() ||
      (!params.requireVerified && proof.attempts >= LOGIN_CODE_MAX_ATTEMPTS) ||
      (params.requireVerified && !proof.verifiedAt) ||
      (params.completionStateJwt !== undefined && proof.completionStateJwt !== params.completionStateJwt) ||
      !equalHash(proof.browserHash, hashScoped(`${params.cookie.id}:${params.cookie.nonce}`))) {
    throw failed();
  }
  return proof;
}

export async function verifyFacebookEmailProof(params: {
  cookie: FacebookProofCookie | null;
  code: string;
  prisma: ProofPrisma;
}): Promise<{ stateJwt: string; nonce: string; inviteToken: string | null; id: string }> {
  if (!params.cookie) throw failed();
  const cookie = params.cookie;
  const expectedBrowserHash = hashScoped(`${cookie.id}:${cookie.nonce}`);

  const runAttempt = async (db: Pick<PrismaClient, 'facebookEmailProof'> & Partial<Pick<PrismaClient, '$queryRaw'>>) => {
    if (typeof db.$queryRaw === 'function') {
      await db.$queryRaw`SELECT id FROM facebook_email_proofs WHERE id = ${cookie.id} FOR UPDATE`;
    }
    const now = new Date();
    const proof = await db.facebookEmailProof.findUnique({ where: { id: cookie.id } });
    if (
      !proof ||
      proof.usedAt ||
      proof.verifiedAt ||
      proof.expiresAt.getTime() <= now.getTime() ||
      proof.attempts >= LOGIN_CODE_MAX_ATTEMPTS ||
      !equalHash(proof.browserHash, expectedBrowserHash)
    ) {
      return null;
    }
    // Atomically consume an attempt slot under the row lock before checking the code so
    // concurrent brute-force requests cannot bypass LOGIN_CODE_MAX_ATTEMPTS.
    const claimed = await db.facebookEmailProof.updateMany({
      where: {
        id: proof.id,
        browserHash: proof.browserHash,
        usedAt: null,
        verifiedAt: null,
        attempts: { lt: LOGIN_CODE_MAX_ATTEMPTS },
        expiresAt: { gt: now },
      },
      data: { attempts: { increment: 1 } },
    });
    if (claimed.count !== 1) return null;

    const candidate = hashScoped(`${proof.id}:${params.code}`);
    if (!equalHash(proof.codeHash, candidate)) {
      return null;
    }

    const state = JSON.parse(proof.stateJson) as FacebookProofState;
    const nonce = generateSocialStateNonce();
    const env = getEnv();
    const baseUrl = (env.PUBLIC_BASE_URL ?? `http://${env.HOST}:${env.PORT}`).replace(/\/+$/, '');
    // Native proof continues its existing browser-bound database flow, never a website JWT.
    const stateJwt = 'native_flow_id' in state ? state.native_flow_id : await signSocialState({
      provider: 'facebook',
      configUrl: state.config_url,
      redirectUrl: state.redirect_url,
      state: state.state,
      managementOrgId: state.management_org_id,
      machineRequestId: state.machine_request_id,
      machineManagement: state.machine_management,
      requestAccess: state.request_access,
      teamInvite: state.team_invite === true,
      codeChallenge: state.code_challenge,
      codeChallengeMethod: state.code_challenge_method,
      teamHint: state.team_hint,
      nonce,
      sharedSecret: requireEnv('SHARED_SECRET').SHARED_SECRET,
      audience: getAuthServiceIdentifier(),
      baseUrlForIssuer: baseUrl,
    });
    const verified = await db.facebookEmailProof.updateMany({
      where: {
        id: proof.id,
        browserHash: proof.browserHash,
        codeHash: proof.codeHash,
        usedAt: null,
        verifiedAt: null,
        expiresAt: { gt: now },
      },
      data: { verifiedAt: now, completionStateJwt: stateJwt },
    });
    if (verified.count !== 1) return null;
    return { stateJwt, nonce, inviteToken: proof.inviteToken, id: proof.id };
  };

  // Return null on mismatch inside $transaction so failed attempt increments always commit.
  const result =
    typeof params.prisma.$transaction === 'function'
      ? await params.prisma.$transaction((tx) => runAttempt(tx))
      : await runAttempt(params.prisma);
  if (!result) throw failed();
  return result;
}

export async function loadVerifiedFacebookProof(params: {
  id: string;
  stateJwt: string;
  cookie: FacebookProofCookie | null;
  prisma: ProofPrisma;
}): Promise<SocialProfile> {
  if (params.cookie?.id !== params.id) throw failed();
  const proof = await loadProof({
    cookie: params.cookie,
    prisma: params.prisma,
    requireVerified: true,
    completionStateJwt: params.stateJwt,
  });
  return validateSocialProfile({
    provider: 'facebook',
    providerSubject: proof.providerSubject,
    email: proof.email,
    emailVerified: true,
    name: proof.name,
    avatarUrl: proof.avatarUrl,
  });
}

export async function consumeFacebookEmailProof(params: {
  id: string;
  prisma: ProofPrisma;
}): Promise<void> {
  const updated = await params.prisma.facebookEmailProof.updateMany({
    where: { id: params.id, verifiedAt: { not: null }, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (updated.count !== 1) throw failed();
}
