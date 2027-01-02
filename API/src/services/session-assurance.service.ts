import { assertIndependentSourceStillAdmitted } from './credential-admission.service.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Prisma, PrismaClient, SessionAssurance } from '@prisma/client';
import { tryFastValidateDepth0Assurance } from './session-assurance-fast.service.js';

import { getAdminPrisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';
import { runInTransaction } from '../db/tenant-context.js';
import { assertEnterpriseProvisioningActive } from './enterprise-identity-status.service.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import { activeTeamAuthorityWhere } from './organisation-team-authority.service.js';

export type AssuranceDb = Pick<PrismaClient,
  'sessionAssurance' | 'refreshToken' | 'user' | 'orgSsoPolicy' | 'orgSsoConnection' |
  'externalIdentity' | 'orgMember' | 'teamMember' | 'team' | 'enterpriseProductReadiness' | 'scimResourceLink' | 'organisationEmailDomain'>;
export type AssuranceBinding = {
  userId: string; clientDomain: string; credentialEpoch: number;
  orgId?: string | null; teamId?: string | null;
};
export type AccountRequirement = 'global_account_control' | 'enterprise_org_access' | 'sso_recovery';
const context = new AsyncLocalStorage<SessionAssurance>();
export const hashAssuranceReference = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export function equalAssuranceHash(expected: string, candidate: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  return expectedBuf.length === candidateBuf.length && timingSafeEqual(expectedBuf, candidateBuf);
}

export function withSessionAssurance<T>(assurance: SessionAssurance, run: () => Promise<T>): Promise<T> {
  return context.run(assurance, run);
}

function reject(): never { throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE'); }

/** Resolve ancestors and live authorities. Neither a JWT claim nor an epoch is proof of method. */
export async function validateSessionAssurance(
  binding: AssuranceBinding & { reference?: string; id?: string; requirement?: AccountRequirement },
  db: AssuranceDb = getAdminPrisma(),
  now = new Date(),
): Promise<SessionAssurance> {
  try { return await validateSessionAssuranceInside(binding, db, now); }
  catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'ASSURANCE_AUTHORITY_UNAVAILABLE');
  }
}
function sameAmr(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

async function validateSessionAssuranceInside(
  binding: AssuranceBinding & { reference?: string; id?: string; requirement?: AccountRequirement },
  db: AssuranceDb, now: Date,
): Promise<SessionAssurance> {
  if ((!binding.reference && !binding.id) || (binding.reference && binding.id)) reject();
  const fast = await tryFastValidateDepth0Assurance(binding, db, now);
  if (fast.handled) return fast.assurance;
  let row: SessionAssurance | null = fast.preloadedRow ?? await db.sessionAssurance.findUnique({ where: binding.reference
    ? { referenceHash: hashAssuranceReference(binding.reference) } : { id: binding.id ?? reject() } });
  if (!row || row.userId !== binding.userId || row.clientDomain !== binding.clientDomain ||
    row.credentialEpoch !== binding.credentialEpoch || row.orgId !== (binding.orgId ?? null) ||
    row.teamId !== (binding.teamId ?? null)) reject();
  const leaf = row;
  const visited = new Set<string>();
  let verifiedUserEmail: string | null | undefined;
  let ssoVerified = false;
  let derivedOriginRow: SessionAssurance | null = null;
  for (let depth = 0; row; depth++) {
    const current: SessionAssurance = row;
    if (depth >= 8 || visited.has(current.id) || current.revokedAt || current.expiresAt <= now ||
      current.userId !== leaf.userId || current.credentialEpoch !== leaf.credentialEpoch ||
      current.expiresAt < leaf.expiresAt || current.method !== leaf.method ||
      current.clientDomain !== leaf.clientDomain || current.orgId !== leaf.orgId || current.teamId !== leaf.teamId ||
      current.connectionId !== leaf.connectionId || current.externalIdentityId !== leaf.externalIdentityId ||
      current.authenticatedAt?.getTime() !== leaf.authenticatedAt?.getTime() || current.observedAt.getTime() !== leaf.observedAt.getTime() ||
      current.mfaSource !== leaf.mfaSource || current.acr !== leaf.acr || !sameAmr(current.amr, leaf.amr)) reject();
    if (current.observedAt.getTime() > now.getTime() + 120000 ||
      (current.authenticatedAt && current.authenticatedAt.getTime() > now.getTime() + 120000)) reject();
    if (current.teamId && !current.orgId) reject();
    if (current.method === 'sso' && (!current.connectionId || !current.externalIdentityId)) reject();
    visited.add(current.id);

    const checkUser = depth === 0;
    const checkOrg = Boolean(current.orgId) && depth === 0;
    const checkTeam = Boolean(current.teamId) && depth === 0;
    const checkSso = current.method === 'sso' && !ssoVerified;
    const [user, family, member, policy, team, connection, identity, nextRow, originRow] = await Promise.all([
      checkUser
        ? db.user.findUnique({ where: { id: current.userId }, select: { lifecycleStatus: true, accountExpiresAt: true, tokenVersion: true, email: true } })
        : Promise.resolve(null),
      db.refreshToken.findFirst({ where: { familyId: current.familyId, userId: current.userId,
        domain: current.clientDomain, orgId: current.orgId, teamId: current.teamId,
        revokedAt: null, expiresAt: { gt: now } }, select: { id: true, expiresAt: true } }),
      checkOrg && current.orgId
        ? db.orgMember.findUnique({ where: { orgId_userId: { orgId: current.orgId, userId: current.userId } },
            select: { status: true, org: { select: { lifecycleStatus: true } } } })
        : Promise.resolve(null),
      checkOrg && current.orgId
        ? db.orgSsoPolicy.findUnique({ where: { clientDomain_orgId: { clientDomain: current.clientDomain, orgId: current.orgId } } })
        : Promise.resolve(null),
      checkTeam && current.teamId
        ? db.team.findFirst({ where: { id: current.teamId, orgId: current.orgId ?? undefined,
            AND: [activeTeamAuthorityWhere(current.userId)] }, select: { id: true } })
        : Promise.resolve(null),
      checkSso && current.connectionId
        ? db.orgSsoConnection.findUnique({ where: { id: current.connectionId } })
        : Promise.resolve(null),
      checkSso && current.externalIdentityId
        ? db.externalIdentity.findUnique({ where: { id: current.externalIdentityId } })
        : Promise.resolve(null),
      current.parentId ? db.sessionAssurance.findUnique({ where: { id: current.parentId } }) : Promise.resolve(null),
      !current.parentId && current.derivedFromId
        ? db.sessionAssurance.findUnique({ where: { id: current.derivedFromId } })
        : Promise.resolve(null),
    ]);

    if (checkUser) {
      if (!user || !isActiveUser(user) || user.tokenVersion !== current.credentialEpoch) reject();
      verifiedUserEmail = user.email;
    }
    if (!family || family.expiresAt < current.expiresAt) reject();
    if (checkOrg) {
      if (member?.status !== 'ACTIVE' || member.org.lifecycleStatus !== 'ACTIVE') reject();
      if ((policy?.generation ?? 0) !== current.policyGeneration) reject();
    } else if (current.orgId && current.policyGeneration !== leaf.policyGeneration) {
      reject();
    }
    if (checkTeam && !team) reject();
    if (checkSso) {
      if (!connection || connection.status !== 'active' || connection.clientDomain !== current.clientDomain ||
        connection.orgId !== current.orgId || connection.revision !== current.connectionRevision ||
        connection.generation !== current.connectionGeneration || identity?.status !== 'ACTIVE' ||
        identity.connectionId !== connection.id || identity.userId !== current.userId) reject();
      await assertEnterpriseProvisioningActive(connection.id, identity.id, current.userId, db, {
        domainClaimId: identity.domainClaimId,
        clientDomain: identity.clientDomain,
        orgId: identity.orgId,
      });
      ssoVerified = true;
    }
    if (!current.parentId) {
      if (current.derivedFromId) derivedOriginRow = originRow;
      break;
    }
    if (!nextRow) reject();
    row = nextRow;
  }

  // Run derived-origin verification and independent-source check in parallel when both apply.
  const followups: Array<Promise<void>> = [];
  if (derivedOriginRow !== null || (!leaf.parentId && leaf.derivedFromId)) {
    followups.push(assertDerivedOrigin(derivedOriginRow, leaf, db, now));
  }
  if (leaf.method === 'independent') {
    followups.push(assertIndependentSourceStillAdmitted({
      userId: leaf.userId,
      methods: leaf.amr,
      personalFactorCompleted: leaf.mfaSource === 'uoa_totp',
      knownEmail: verifiedUserEmail,
    }, db));
  }
  if (followups.length === 1) await followups[0];
  else if (followups.length > 1) await Promise.all(followups);

  if (binding.requirement === 'global_account_control' && leaf.method !== 'independent') reject();
  if (binding.requirement === 'sso_recovery' && leaf.method !== 'recovery') reject();
  return leaf;
}

/**
 * The original of a team-session proof: one level, never itself derived or a child, carrying the
 * same evidence and a deadline no earlier than the derived proof's. Its live family, org policy,
 * and team standing are validated here while reusing the already-verified user/SSO/source checks
 * from the leaf (since userId, credentialEpoch, method, connectionId, externalIdentityId, and amr
 * are proven identical below).
 */
async function assertDerivedOrigin(origin: SessionAssurance | null, leaf: SessionAssurance, db: AssuranceDb, now: Date): Promise<void> {
  if (!origin || origin.derivedFromId || origin.parentId || origin.revokedAt || origin.expiresAt <= now ||
    origin.userId !== leaf.userId || origin.clientDomain !== leaf.clientDomain ||
    origin.credentialEpoch !== leaf.credentialEpoch || origin.method !== leaf.method ||
    origin.expiresAt < leaf.expiresAt || origin.connectionId !== leaf.connectionId ||
    origin.externalIdentityId !== leaf.externalIdentityId ||
    origin.authenticatedAt?.getTime() !== leaf.authenticatedAt?.getTime() ||
    origin.observedAt.getTime() !== leaf.observedAt.getTime() || origin.mfaSource !== leaf.mfaSource ||
    origin.acr !== leaf.acr || !sameAmr(origin.amr, leaf.amr)) reject();
  if (origin.observedAt.getTime() > now.getTime() + 120000 ||
    (origin.authenticatedAt && origin.authenticatedAt.getTime() > now.getTime() + 120000)) reject();
  if (origin.teamId && !origin.orgId) reject();

  const sameOrg = origin.orgId === leaf.orgId;
  const sameTeam = sameOrg && origin.teamId === leaf.teamId;
  const [family, member, policy, team] = await Promise.all([
    db.refreshToken.findFirst({ where: { familyId: origin.familyId, userId: origin.userId,
      domain: origin.clientDomain, orgId: origin.orgId, teamId: origin.teamId,
      revokedAt: null, expiresAt: { gt: now } }, select: { id: true, expiresAt: true } }),
    origin.orgId && !sameOrg
      ? db.orgMember.findUnique({ where: { orgId_userId: { orgId: origin.orgId, userId: origin.userId } },
          select: { status: true, org: { select: { lifecycleStatus: true } } } })
      : Promise.resolve(null),
    origin.orgId && (!sameOrg || origin.policyGeneration !== leaf.policyGeneration)
      ? db.orgSsoPolicy.findUnique({ where: { clientDomain_orgId: { clientDomain: origin.clientDomain, orgId: origin.orgId } } })
      : Promise.resolve(null),
    origin.teamId && !sameTeam
      ? db.team.findFirst({ where: { id: origin.teamId, orgId: origin.orgId ?? undefined,
          AND: [activeTeamAuthorityWhere(origin.userId)] }, select: { id: true } })
      : Promise.resolve(null),
  ]);
  if (!family || family.expiresAt < origin.expiresAt) reject();
  if (origin.orgId && !sameOrg && (member?.status !== 'ACTIVE' || member.org.lifecycleStatus !== 'ACTIVE')) reject();
  if (origin.orgId && (!sameOrg || origin.policyGeneration !== leaf.policyGeneration) &&
    (policy?.generation ?? 0) !== origin.policyGeneration) reject();
  if (origin.teamId && !sameTeam && !team) reject();
}

/** Whether the team-session grant may derive a proof for this target from this original. */
export const derivesTeamSessionProof = (origin: SessionAssurance, targetOrgId: string): boolean =>
  !origin.parentId && !origin.derivedFromId
  // An independent sign-in (password, email code, social) is the person's own; an enterprise
  // connection is trusted only inside the organisation that owns it; recovery never travels.
  && (origin.method === 'independent' || (origin.method === 'sso' && origin.orgId === targetOrgId));

/**
 * The team-session grant's exact-target proof: the original sign-in's evidence for another team of
 * the same person, bound to its own new family, never with a later deadline than the original.
 */
export async function issueDerivedSessionAssurance(
  origin: SessionAssurance,
  target: { orgId: string; teamId: string; familyId: string; expiresAt: Date; policyGeneration: number },
  db: AssuranceDb,
): Promise<{ assurance: SessionAssurance; reference: string }> {
  if (!derivesTeamSessionProof(origin, target.orgId) || target.expiresAt > origin.expiresAt) reject();
  const reference = randomBytes(32).toString('base64url');
  const assurance = await db.sessionAssurance.create({ data: {
    referenceHash: hashAssuranceReference(reference), derivedFromId: origin.id,
    userId: origin.userId, credentialEpoch: origin.credentialEpoch, clientDomain: origin.clientDomain,
    orgId: target.orgId, teamId: target.teamId, familyId: target.familyId, method: origin.method,
    connectionId: origin.connectionId, connectionRevision: origin.connectionRevision,
    connectionGeneration: origin.connectionGeneration, externalIdentityId: origin.externalIdentityId,
    observedAt: origin.observedAt, authenticatedAt: origin.authenticatedAt, mfaSource: origin.mfaSource,
    amr: origin.amr, acr: origin.acr, policyGeneration: target.policyGeneration, expiresAt: target.expiresAt,
  } });
  await validateSessionAssuranceInside({ id: assurance.id, userId: assurance.userId,
    clientDomain: assurance.clientDomain, credentialEpoch: assurance.credentialEpoch,
    orgId: assurance.orgId, teamId: assurance.teamId }, db, new Date());
  return { assurance, reference };
}

/** Called only after final proof, under the same transaction that created the source family. */
export async function issueSessionAssurance(
  data: Omit<Prisma.SessionAssuranceUncheckedCreateInput, 'id' | 'referenceHash'>,
  db: AssuranceDb,
): Promise<{ assurance: SessionAssurance; reference: string }> {
  if (typeof (db as Partial<PrismaClient>).$transaction === 'function') {
    return runInTransaction(db as PrismaClient, (tx) => issueSessionAssurance(data, tx));
  }
  if (data.method !== 'independent' && data.method !== 'sso' && data.method !== 'recovery') reject();
  if (data.parentId) {
    const parent = await db.sessionAssurance.findUnique({ where: { id: data.parentId } });
    if (!parent || parent.method !== data.method || parent.userId !== data.userId ||
      parent.credentialEpoch !== data.credentialEpoch || parent.clientDomain !== data.clientDomain ||
      parent.orgId !== (data.orgId ?? null) || parent.teamId !== (data.teamId ?? null) ||
      parent.connectionId !== (data.connectionId ?? null) || parent.externalIdentityId !== (data.externalIdentityId ?? null) ||
      parent.expiresAt < new Date(data.expiresAt) || parent.observedAt.getTime() !== new Date(data.observedAt).getTime() ||
      parent.authenticatedAt?.getTime() !== (data.authenticatedAt ? new Date(data.authenticatedAt).getTime() : undefined) ||
      parent.mfaSource !== data.mfaSource || parent.acr !== (data.acr ?? null) || JSON.stringify(parent.amr) !== JSON.stringify(data.amr)) reject();
  }
  const reference = randomBytes(32).toString('base64url');
  const assurance = await db.sessionAssurance.create({ data: {
    ...data, referenceHash: hashAssuranceReference(reference),
  } });
  await validateSessionAssurance({ id: assurance.id, userId: assurance.userId,
    clientDomain: assurance.clientDomain, credentialEpoch: assurance.credentialEpoch,
    orgId: assurance.orgId, teamId: assurance.teamId }, db);
  return { assurance, reference };
}

/** Server-owned version prevents products from opting back into missing-proof legacy sessions. */
export async function requireProductAssurance(
  binding: AssuranceBinding & { reference?: string; id?: string }, db: AssuranceDb = getAdminPrisma(),
): Promise<SessionAssurance | null> {
  if (binding.reference || binding.id) {
    return validateSessionAssurance(binding, db);
  }
  let product;
  try { product = await db.enterpriseProductReadiness.findUnique({ where: { clientDomain: binding.clientDomain } }); }
  catch { throw new AppError('SERVICE_UNAVAILABLE', 503, 'ASSURANCE_AUTHORITY_UNAVAILABLE'); }
  if (!product?.minimumAssuranceVersion) return null;
  return validateSessionAssurance(binding, db);
}

export function currentSessionAssurance(): SessionAssurance | undefined { return context.getStore(); }
