import type { AgentGrantEvidence } from './agent-connection-grant-evidence.service.js';
import { credentialArtifactSource } from './credential-artifact.service.js';
import type { PrismaClient } from '@prisma/client';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { z } from 'zod';

import { ACCESS_TOKEN_AUDIENCE } from '../config/constants.js';
import {
  getAuthServiceIdentifier,
  getEnv,
  isUserAccessTokenRs256Enabled,
  requireEnv,
} from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { verifyUserAccessTokenRs256 } from './user-access-token-key.service.js';
import { isActiveUser, assertEntityAccess } from './entity-lifecycle.service.js';
import { type AccountRequirement } from './session-assurance.service.js';
import { authorizeCredentialSurface } from './credential-route-registry.service.js';
import { tryFastVerifyAccessToken } from './access-token-fast-verify.service.js';

// Both are accepted for the whole transition, and neither can stand in for the
// other: the branch is chosen by the protected header and each branch pins its
// own single algorithm and its own key material. HS256 is only ever verified
// with the shared secret and RS256 only ever against the published JWKS, so a
// token cannot be downgraded from one to the other.
const ACCESS_TOKEN_ALLOWED_ALGS = ['HS256'] as const;
const ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;

const AccessTokenClaimsSchema = z
  .object({
    email: z.string().trim().min(1),
    domain: z.string().trim().min(1),
    client_id: z.string().trim().min(1),
    role: z.enum(['superuser', 'user']),
    twofa: z.boolean().optional(),
    // Staged rollout: pre-epoch HS256 tokens may omit tv only while the live
    // user epoch remains zero. Every new UOA token includes this claim.
    tv: z.number().int().nonnegative().optional(),
    assurance_id: z.string().min(1).max(256).optional(),
    org: z
      .object({
        org_id: z.string().trim().min(1),
        tenant_slug: z.string().trim().min(1).optional(),
        org_role: z.string().trim().min(1),
        teams: z.array(z.string().trim().min(1)),
        team_roles: z.record(z.string().trim().min(1), z.string().trim().min(1)),
        groups: z.array(z.string().trim().min(1)).optional(),
        group_admin: z.array(z.string().trim().min(1)).optional(),
      })
      .passthrough()
      .optional(),
    // Slack-style team-scoped sessions (design §7 step 3-4), populated by explicit selection
    // or an unambiguous server-side auto-selection.
    active: z
      .object({
        orgId: z.string().trim().min(1),
        teamId: z.string().trim().min(1),
        // Added for tenant-aware clients. Older, already-issued tokens do not
        // carry it and remain valid until expiry.
        tenantSlug: z.string().trim().min(1).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type AccessTokenClaims = {
  /** Set when a product's subject assertion named an agent connection grant; never a session proof. */
  agentGrant?: AgentGrantEvidence;
  userId: string;
  tokenVersion: number;
  email: string;
  domain: string;
  clientId: string;
  role: 'superuser' | 'user';
  twoFaCompleted?: boolean;
  assuranceId?: string;
  org?: {
    org_id: string;
    tenant_slug?: string;
    org_role: string;
    teams: string[];
    team_roles: Record<string, string>;
    groups?: string[];
    group_admin?: string[];
  };
  active?: {
    orgId: string;
    teamId: string;
    tenantSlug?: string;
  };
};

const textEncoder = new TextEncoder();
const secretKeyCache = new Map<string, Uint8Array>();

function sharedSecretKey(sharedSecret: string): Uint8Array {
  const cached = secretKeyCache.get(sharedSecret);
  if (cached) return cached;
  const encoded = textEncoder.encode(sharedSecret);
  if (secretKeyCache.size >= 8) {
    const oldest = secretKeyCache.keys().next().value;
    if (oldest !== undefined) secretKeyCache.delete(oldest);
  }
  secretKeyCache.set(sharedSecret, encoded);
  return encoded;
}

type AccessTokenPrisma = Pick<PrismaClient, 'user'> & Partial<Pick<PrismaClient, 'organisation' | 'team'>>;

/**
 * Verify the signature and the registered claims, choosing the branch from the
 * protected header.
 *
 * RS256 is accepted only while this deployment publishes a verification key, and
 * is verified only against that published set — never with the shared secret.
 * HS256 keeps its existing single-algorithm pin. An `alg` that is neither, or
 * RS256 on a deployment that publishes no key, fails here and is normalised to
 * the generic error by the caller.
 */
async function verifySignature(
  token: string,
  params: { sharedSecret: string; issuer: string; allowRs256?: boolean },
): Promise<Record<string, unknown>> {
  const header = decodeProtectedHeader(token);
  if (header.alg === 'RS256') {
    if (params.allowRs256 === false || !isUserAccessTokenRs256Enabled()) {
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }
    return verifyUserAccessTokenRs256(token, {
      issuer: params.issuer,
      audience: ACCESS_TOKEN_AUDIENCE,
      clockTolerance: ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS,
    });
  }

  const { payload } = await jwtVerify(token, sharedSecretKey(params.sharedSecret), {
    algorithms: [...ACCESS_TOKEN_ALLOWED_ALGS],
    issuer: params.issuer,
    audience: ACCESS_TOKEN_AUDIENCE,
    // Parity with config.service.ts and auto-onboarding.service.ts: allow a tiny
    // amount of clock skew between client/server. 30 seconds keeps the token still
    // short-lived while preventing brittle "barely-expired" rejections.
    clockTolerance: ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS,
  });
  return payload as Record<string, unknown>;
}

export async function verifyAccessToken(
  token: string,
  deps?: {
    sharedSecret?: string;
    issuer?: string;
    prisma?: AccessTokenPrisma;
    requirement?: AccountRequirement;
    allowRs256?: boolean;
    requireAdminDomain?: string;
    includePendingIntegrationCount?: boolean;
    onFastAdminLookup?: (result: { adminDomainRole: string | null; pendingIntegrationRequestsCount?: number }) => void;
  },
): Promise<AccessTokenClaims> {
  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');

  const sharedSecret = deps?.sharedSecret ?? SHARED_SECRET;
  const issuer = deps?.issuer ?? getAuthServiceIdentifier();
  // Access-token verification runs before tenant context exists. Use the
  // BYPASSRLS client by default so a valid user never looks absent under FORCE
  // RLS. DB-less/boot mode has no users table, so the lookup is skipped.
  const prisma =
    deps?.prisma ??
    (getEnv().DATABASE_URL ? (getAdminPrisma() as unknown as AccessTokenPrisma) : undefined);

  let parsed: z.infer<typeof AccessTokenClaimsSchema>;
  let userId: string;
  try {
    const payload = await verifySignature(token, { sharedSecret, issuer, allowRs256: deps?.allowRs256 });

    parsed = AccessTokenClaimsSchema.parse(payload);
    userId = typeof payload.sub === 'string' ? payload.sub : '';
    if (!userId) throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  } catch {
    // Normalize all verification/parsing failures into a generic, user-safe error.
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  // Stateless JWTs survive logout/credential changes by signature+exp alone.
  // Cross-check the per-user token version so revocation events invalidate
  // already-issued access tokens. Only a missing user or version mismatch is
  // an authentication failure; unexpected DB failures must remain observable
  // as 5xx so clients do not erase otherwise-valid sessions during outages.
  const artifact = credentialArtifactSource(parsed, 'session');
  const credentialEpoch = parsed.tv ?? 0;
  const hasDatabase = Boolean(getEnv().DATABASE_URL);
  const orgId = parsed.active?.orgId ?? parsed.org?.org_id;
  const teamId = parsed.active?.teamId;
  const requiresGlobal = (deps?.requirement ?? 'global_account_control') === 'global_account_control' || !orgId;

  let fastHandled = false;
  if (prisma && hasDatabase) {
    const fast = await tryFastVerifyAccessToken(prisma as Partial<PrismaClient>, {
      userId,
      clientDomain: parsed.domain,
      credentialEpoch,
      artifact,
      orgId,
      teamId,
      assuranceId: parsed.assurance_id,
      requiresGlobal,
      requireAdminDomain: deps?.requireAdminDomain,
      includePendingIntegrationCount: deps?.includePendingIntegrationCount,
    });
    if (fast.handled) {
      fastHandled = true;
      if (deps?.onFastAdminLookup && deps.requireAdminDomain !== undefined) {
        deps.onFastAdminLookup({
          adminDomainRole: fast.adminDomainRole ?? null,
          pendingIntegrationRequestsCount: fast.pendingIntegrationRequestsCount,
        });
      }
    }
  }

  if (!fastHandled) {
    if (prisma) {
      const current = await prisma.user.findUnique({
        where: { lifecycleStatus: 'ACTIVE', id: userId },
        select: { tokenVersion: true, lifecycleStatus: true, accountExpiresAt: true },
      });
      if (!current || !isActiveUser(current) || current.tokenVersion !== credentialEpoch) {
        throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
      }
      const scope = parsed.active ?? (parsed.org ? { orgId: parsed.org.org_id } : undefined);
      if (scope) {
        if (!prisma.organisation || ('teamId' in scope && scope.teamId && !prisma.team)) throw new AppError('INTERNAL', 500, 'LIFECYCLE_STORE_REQUIRED');
        await assertEntityAccess(scope, prisma as Pick<PrismaClient, 'user' | 'organisation' | 'team'>);
      }
    } else if (parsed.tv === undefined) {
      // Missing-tv compatibility is never an offline signature-only bypass.
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }

    if (hasDatabase) {
      await authorizeCredentialSurface(requiresGlobal ? 'configured_access' : 'organisation_access', { assuranceId: parsed.assurance_id, userId,
        clientDomain: parsed.domain, credentialEpoch, artifact, method: artifact.method, orgId,
        teamId }, prisma as PrismaClient);
    } else if (parsed.assurance_id) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'ASSURANCE_STORE_REQUIRED');
    }
  }

  return {
    userId,
    tokenVersion: credentialEpoch,
    email: parsed.email,
    domain: parsed.domain,
    clientId: parsed.client_id,
    role: parsed.role,
    ...(parsed.twofa !== undefined ? { twoFaCompleted: parsed.twofa } : {}),
    ...(parsed.assurance_id ? { assuranceId: parsed.assurance_id } : {}),
    ...(parsed.org ? { org: parsed.org } : {}),
    ...(parsed.active ? { active: parsed.active } : {}),
  };
}
