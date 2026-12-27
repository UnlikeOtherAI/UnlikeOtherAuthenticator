import type { Prisma, PrismaClient } from '@prisma/client';
import type Stripe from 'stripe';

import { getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { clientService } from '../utils/client-service.js';
import { AppError } from '../utils/errors.js';
import { getStripeConstructor } from '../utils/stripe-lazy.js';
import { getRegistrableDomain } from '../utils/tldts-lazy.js';
import { STRIPE_BILLING_API_VERSION, stripeSecretKeyLivemode } from './billing-stripe-client.service.js';
import { GUEST_ROLE } from './role-grants.js';

export type KycState = 'none' | 'checking' | 'verified' | 'refused';
export type KycRefusalReason = 'cancelled' | 'expired' | 'mismatch' | 'unreadable';

export type SelfKycStatus = {
  user_id: string;
  state: KycState;
  verified_at: string | null;
  verified_name: string | null;
  refusal_reason: KycRefusalReason | null;
};

export type MemberKycStatus = {
  state: KycState;
  verified_at: string | null;
};

export type StripeIdentityClient = {
  identity: {
    verificationSessions: {
      create: (
        params: Stripe.Identity.VerificationSessionCreateParams,
      ) => Promise<Stripe.Identity.VerificationSession>;
      retrieve: (id: string) => Promise<Stripe.Identity.VerificationSession>;
    };
  };
};

const STRIPE_IDENTITY_EVENTS = new Set([
  'identity.verification_session.verified',
  'identity.verification_session.processing',
  'identity.verification_session.requires_input',
  'identity.verification_session.canceled',
]);

const cachedIdentityClients = new Map<string, Stripe>();

export function isStripeIdentityWebhookEvent(eventType: string): boolean {
  return STRIPE_IDENTITY_EVENTS.has(eventType);
}

export function resolveStripeIdentityRuntime(): { client: StripeIdentityClient; livemode: boolean } {
  const env = getEnv();
  const key =
    env.STRIPE_IDENTITY_SECRET_KEY ??
    env.STRIPE_LIVE_SECRET_KEY ??
    env.STRIPE_SANDBOX_SECRET_KEY ??
    env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'KYC_PROVIDER_NOT_CONFIGURED');
  }
  const livemode = stripeSecretKeyLivemode(key);
  let client = cachedIdentityClients.get(key);
  if (!client) {
    const StripeClient = getStripeConstructor();
    client = new StripeClient(key, {
      apiVersion: STRIPE_BILLING_API_VERSION,
      maxNetworkRetries: 2,
      timeout: 20_000,
    });
    cachedIdentityClients.set(key, client);
  }
  return { client, livemode };
}

export function mapStripeErrorToRefusal(code: string | null | undefined): KycRefusalReason {
  if (!code) return 'unreadable';
  if (code.includes('expired')) return 'expired';
  if (code.includes('cancel')) return 'cancelled';
  if (
    code.includes('mismatch') ||
    code.includes('manipulated') ||
    code.includes('missing_photo') ||
    code.includes('selfie')
  ) {
    return 'mismatch';
  }
  return 'unreadable';
}

export function mapStripeSessionProjection(
  session: Pick<
    Stripe.Identity.VerificationSession,
    'id' | 'status' | 'last_error' | 'verified_outputs' | 'livemode'
  >,
  fallbackName?: string | null,
): {
  status: KycState;
  refusalReason: KycRefusalReason | null;
  verifiedName: string | null;
  verifiedAt: Date | null;
  lastErrorCode: string | null;
  livemode: boolean;
} {
  const livemode = Boolean(session.livemode);
  if (session.status === 'verified') {
    const first = session.verified_outputs?.first_name?.trim() ?? '';
    const last = session.verified_outputs?.last_name?.trim() ?? '';
    const verifiedName = [first, last].filter(Boolean).join(' ') || fallbackName?.trim() || null;
    return {
      status: 'verified',
      refusalReason: null,
      verifiedName,
      verifiedAt: new Date(),
      lastErrorCode: null,
      livemode,
    };
  }
  if (session.status === 'canceled') {
    return {
      status: 'refused',
      refusalReason: 'cancelled',
      verifiedName: null,
      verifiedAt: null,
      lastErrorCode: session.last_error?.code ?? 'canceled',
      livemode,
    };
  }
  if (session.status === 'requires_input') {
    const errorCode = session.last_error?.code ?? null;
    if (!errorCode) {
      return {
        status: 'checking',
        refusalReason: null,
        verifiedName: null,
        verifiedAt: null,
        lastErrorCode: null,
        livemode,
      };
    }
    return {
      status: 'refused',
      refusalReason: mapStripeErrorToRefusal(errorCode),
      verifiedName: null,
      verifiedAt: null,
      lastErrorCode: errorCode,
      livemode,
    };
  }
  return {
    status: 'checking',
    refusalReason: null,
    verifiedName: null,
    verifiedAt: null,
    lastErrorCode: null,
    livemode,
  };
}

export function formatSelfKycStatus(
  userId: string,
  row: {
    status: string;
    verifiedAt: Date | null;
    verifiedName: string | null;
    refusalReason: string | null;
  } | null,
  fallbackName?: string | null,
): SelfKycStatus {
  const state = (row?.status ?? 'none') as KycState;
  return {
    user_id: userId,
    state: state === 'checking' || state === 'verified' || state === 'refused' ? state : 'none',
    verified_at: row?.verifiedAt ? row.verifiedAt.toISOString() : null,
    verified_name: state === 'verified' ? (row?.verifiedName ?? fallbackName ?? null) : null,
    refusal_reason:
      state === 'refused'
        ? ((row?.refusalReason as KycRefusalReason | null) ?? 'unreadable')
        : null,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

export function validateKycReturnUrl(returnUrl: string, verifiedDomain: string): string {
  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new AppError('BAD_REQUEST', 400, 'KYC_RETURN_URL_INVALID');
  }
  if (parsed.username || parsed.password) {
    throw new AppError('BAD_REQUEST', 400, 'KYC_RETURN_URL_INVALID');
  }
  const host = parsed.hostname.toLowerCase();
  const serviceHostname = (clientService(verifiedDomain)?.hostname ?? verifiedDomain).toLowerCase();
  const isLoopback = isLoopbackHost(host);
  const loopbackAllowed =
    isLoopback && (getEnv().NODE_ENV !== 'production' || isLoopbackHost(serviceHostname));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopbackAllowed)) {
    throw new AppError('BAD_REQUEST', 400, 'KYC_RETURN_URL_INVALID');
  }
  if (!loopbackAllowed) {
    if (isLoopback) {
      throw new AppError('BAD_REQUEST', 400, 'KYC_RETURN_URL_INVALID');
    }
    const registrable = getRegistrableDomain(serviceHostname, { allowPrivateDomains: true });
    const matchesDomain =
      host === serviceHostname ||
      host.endsWith(`.${serviceHostname}`) ||
      (registrable !== null && (host === registrable || host.endsWith(`.${registrable}`)));
    if (!matchesDomain) {
      throw new AppError('BAD_REQUEST', 400, 'KYC_RETURN_URL_INVALID');
    }
  }
  return parsed.toString();
}

type KycDb = Pick<PrismaClient, 'user' | 'userIdentityVerification' | 'orgMember' | 'organisation'>;

export async function getSelfKycStatus(
  userId: string,
  deps?: { prisma?: KycDb },
): Promise<SelfKycStatus> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const [user, row] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
    prisma.userIdentityVerification.findUnique({ where: { userId } }),
  ]);
  return formatSelfKycStatus(userId, row, user?.name);
}

export async function getOrgMembersKycStatus(
  params: { orgId: string; callerUserId: string; userIds: string[] },
  deps?: { prisma?: KycDb },
): Promise<Record<string, MemberKycStatus>> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const [org, caller] = await Promise.all([
    prisma.organisation.findUnique({
      where: { id: params.orgId },
      select: { lifecycleStatus: true },
    }),
    prisma.orgMember.findUnique({
      where: { orgId_userId: { orgId: params.orgId, userId: params.callerUserId } },
      select: { status: true, role: true },
    }),
  ]);
  if (
    !org ||
    org.lifecycleStatus !== 'ACTIVE' ||
    !caller ||
    caller.status !== 'ACTIVE' ||
    caller.role === GUEST_ROLE
  ) {
    throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
  }
  const uniqueIds = [...new Set(params.userIds.filter(Boolean))].slice(0, 200);
  if (uniqueIds.length === 0) return {};
  const activeMembers = await prisma.orgMember.findMany({
    where: {
      orgId: params.orgId,
      userId: { in: uniqueIds },
      status: 'ACTIVE',
      role: { not: GUEST_ROLE },
    },
    select: { userId: true },
  });
  const allowedIds = activeMembers.map((member) => member.userId);
  if (allowedIds.length === 0) return {};
  const rows = await prisma.userIdentityVerification.findMany({
    where: { userId: { in: allowedIds } },
    select: { userId: true, status: true, verifiedAt: true },
  });
  const byUser = new Map(rows.map((row) => [row.userId, row]));
  const result: Record<string, MemberKycStatus> = {};
  for (const id of allowedIds) {
    const row = byUser.get(id);
    const status = (row?.status ?? 'none') as KycState;
    result[id] = {
      state: status === 'checking' || status === 'verified' || status === 'refused' ? status : 'none',
      verified_at: row?.verifiedAt ? row.verifiedAt.toISOString() : null,
    };
  }
  return result;
}

export async function createStripeKycSession(
  params: { userId: string; domain: string; returnUrl: string },
  deps?: { prisma?: KycDb; stripe?: StripeIdentityClient; livemode?: boolean },
): Promise<{ session_id: string; url: string; status: KycState }> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const safeReturnUrl = validateKycReturnUrl(params.returnUrl, params.domain);
  const existing = await prisma.userIdentityVerification.findUnique({
    where: { userId: params.userId },
  });
  if (existing?.status === 'verified') {
    return {
      session_id: existing.stripeVerificationSessionId ?? 'verified',
      url: safeReturnUrl,
      status: 'verified',
    };
  }
  const runtime = deps?.stripe
    ? { client: deps.stripe, livemode: deps.livemode ?? false }
    : resolveStripeIdentityRuntime();
  const session = await runtime.client.identity.verificationSessions.create({
    type: 'document',
    options: { document: { require_matching_selfie: true } },
    return_url: safeReturnUrl,
    metadata: {
      uoa_user_id: params.userId,
      uoa_kyc_domain: params.domain,
    },
  });
  if (!session.url) {
    throw new AppError('INTERNAL', 502, 'KYC_SESSION_URL_MISSING');
  }
  await prisma.userIdentityVerification.upsert({
    where: { userId: params.userId },
    create: {
      userId: params.userId,
      status: 'checking',
      refusalReason: null,
      verifiedName: null,
      verifiedAt: null,
      stripeVerificationSessionId: session.id,
      stripeLivemode: runtime.livemode,
      lastErrorCode: null,
    },
    update: {
      status: 'checking',
      refusalReason: null,
      stripeVerificationSessionId: session.id,
      stripeLivemode: runtime.livemode,
      lastErrorCode: null,
    },
  });
  return { session_id: session.id, url: session.url, status: 'checking' };
}

export async function refreshStripeKycSession(
  params: { userId: string },
  deps?: { prisma?: KycDb; stripe?: StripeIdentityClient },
): Promise<SelfKycStatus> {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const [user, existing] = await Promise.all([
    prisma.user.findUnique({ where: { id: params.userId }, select: { name: true } }),
    prisma.userIdentityVerification.findUnique({ where: { userId: params.userId } }),
  ]);
  if (!existing || existing.status === 'verified' || !existing.stripeVerificationSessionId) {
    return formatSelfKycStatus(params.userId, existing, user?.name);
  }
  const client = deps?.stripe ?? resolveStripeIdentityRuntime().client;
  const session = await client.identity.verificationSessions.retrieve(
    existing.stripeVerificationSessionId,
  );
  const projected = mapStripeSessionProjection(session, user?.name);
  const updated = await prisma.userIdentityVerification.update({
    where: { userId: params.userId },
    data: {
      status: projected.status,
      refusalReason: projected.refusalReason,
      verifiedName: projected.verifiedName ?? existing.verifiedName,
      verifiedAt: projected.verifiedAt ?? existing.verifiedAt,
      lastErrorCode: projected.lastErrorCode,
      stripeLivemode: projected.livemode,
    },
  });
  return formatSelfKycStatus(params.userId, updated, user?.name);
}

export async function applyStripeIdentityWebhookEvent(
  event: Stripe.Event,
  deps: { prisma: Prisma.TransactionClient | PrismaClient },
): Promise<boolean> {
  if (!isStripeIdentityWebhookEvent(event.type)) return false;
  const session = event.data.object as Stripe.Identity.VerificationSession;
  if (!session?.id) return false;
  const userIdFromMeta = session.metadata?.uoa_user_id?.trim() || null;
  const existing =
    (await deps.prisma.userIdentityVerification.findUnique({
      where: { stripeVerificationSessionId: session.id },
    })) ??
    (userIdFromMeta
      ? await deps.prisma.userIdentityVerification.findUnique({
          where: { userId: userIdFromMeta },
        })
      : null);
  const targetUserId = existing?.userId ?? userIdFromMeta;
  if (!targetUserId) return false;
  // Never downgrade an already verified user from a stale or superseded session event.
  if (existing?.status === 'verified') return true;
  if (
    existing?.stripeVerificationSessionId &&
    existing.stripeVerificationSessionId !== session.id &&
    session.status !== 'verified'
  ) {
    return true;
  }
  const user = await deps.prisma.user.findUnique({
    where: { id: targetUserId },
    select: { id: true, name: true },
  });
  if (!user) return false;
  const projected = mapStripeSessionProjection(session, user.name);
  await deps.prisma.userIdentityVerification.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      status: projected.status,
      refusalReason: projected.refusalReason,
      verifiedName: projected.verifiedName,
      verifiedAt: projected.verifiedAt,
      stripeVerificationSessionId: session.id,
      stripeLivemode: projected.livemode,
      lastErrorCode: projected.lastErrorCode,
    },
    update: {
      status: projected.status,
      refusalReason: projected.refusalReason,
      verifiedName: projected.verifiedName ?? existing?.verifiedName ?? null,
      verifiedAt: projected.verifiedAt ?? existing?.verifiedAt ?? null,
      stripeVerificationSessionId: session.id,
      stripeLivemode: projected.livemode,
      lastErrorCode: projected.lastErrorCode,
    },
  });
  return true;
}
