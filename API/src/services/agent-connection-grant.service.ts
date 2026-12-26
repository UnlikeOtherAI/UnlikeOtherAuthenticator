import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';

import { getPublicBaseUrl } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { asPrismaClient } from '../db/tenant-context.js';
import { AppError } from '../utils/errors.js';
import { assertAgentGrantEvidence, type AgentGrantEvidence } from './agent-connection-grant-evidence.service.js';
import {
  DAY_MS, RESOURCE_SCOPES, assertAgentGrantOrgControls, effectiveExpiry, evidenceOf,
  isFirstPartyAgentConnection, type Grant,
} from './agent-connection-grant-policy.service.js';
import { assertNotBannedAtLogin } from './ban-policy.service.js';
import { assertEmailDomainAllowedForLogin } from './login-domain-policy.service.js';
import { evaluateSignaturePolicy } from './signature-policy.service.js';
import { isAuthenticationEpochMismatchError, lockAndAssertAuthenticationEpoch } from './authentication-epoch.service.js';
import { lockRefreshSessionUserDomain } from './refresh-session-lock.service.js';
import {
  CONFIDENTIAL_ASSERTION_CLOCK_TOLERANCE_SECONDS,
  consumeConfidentialAssertion,
} from './confidential-assertion-use.service.js';
import { resolveConfidentialDelegation } from './confidential-delegation.service.js';
import { verifyConfidentialSubjectToken } from './confidential-token-exchange.service.js';
import type { PublicRsaJwks } from './client-jwk.service.js';
import { agentGrantOrgContext, getActiveClientOrgContext, type OrgContext } from './org-context.service.js';
import { signConfidentialAccessToken } from './oauth/access-token.service.js';
import { lockProductTeamPolicyShared, lockTokenIssuanceProductPolicy } from './product-team-policy-lock.service.js';
import { assertProductParticipation } from './product-participation.service.js';
import type { RoleGrantsConfig } from './role-grants.js';
import { validateSessionAssurance } from './session-assurance.service.js';
import { requireTeamCapability } from './team.service.base.js';
import { lockTeamMembershipRows, lockTeamOrganisationRow } from './team-scope.service.js';

/**
 * A program a person connected to a product, as one person in one organisation team.
 *
 * Issued only from that person's live session proof. Afterwards it lives on an idle clock that
 * only the program's own use moves (`touch`), optionally under the organisation's maximum
 * lifetime, and is rechecked on every renewal against the credential epoch, account, product
 * role, organisation and team membership, unpaid seats, the product mapping and the sign-in
 * evidence it was issued from. It is never a session proof: it carries no assurance id, cannot
 * satisfy account control, step-up, brokering or another grant's issue, and its resource tokens
 * carry only the scopes the product's mapping lists.
 */

export { FIRST_PARTY_AGENT_CONNECTIONS } from './agent-connection-grant-policy.service.js';

export const AGENT_GRANT_AUDIENCE_PATH = '/auth/agent-grants';
export const AGENT_GRANT_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
export const AGENT_GRANT_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
export const AGENT_GRANT_RESOURCE_TOKEN_TTL_SECONDS = 120;

const Uuid = z.string().uuid();
const ConnectionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u);
const Product = z.string().regex(/^[a-z][a-z0-9-]{0,99}$/u);
const Resource = z.string().url().max(2048);

type Config = RoleGrantsConfig & { '2fa_enabled'?: boolean; org_features?: { enabled?: boolean; groups_enabled?: boolean } };

function unavailable(): never {
  throw new AppError('FORBIDDEN', 403, 'AGENT_GRANT_UNAVAILABLE');
}

function invalidRequest(): never {
  throw new AppError('BAD_REQUEST', 400, 'AGENT_GRANT_REQUEST_INVALID');
}

function requestConflict(): never {
  throw new AppError('BAD_REQUEST', 409, 'AGENT_GRANT_REQUEST_CONFLICT');
}

function bindingHash(input: (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex');
}

function isRetryableTransactionConflict(error: unknown): boolean {
  const candidate = error as { code?: string; meta?: { code?: string } };
  return ['P2002', 'P2034'].includes(candidate.code ?? '')
    || (candidate.code === 'P2010' && candidate.meta?.code === '40001');
}

async function serializable<T>(db: PrismaClient, action: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await db.$transaction(action, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (!isRetryableTransactionConflict(error)) throw error;
      if (attempt === 4) break;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
  throw new AppError('INTERNAL', 503, 'AGENT_GRANT_RETRY_EXHAUSTED');
}


/** The organisation's absolute ceiling, read live so lowering it applies to existing grants. */
async function maxExpiresAt(tx: Prisma.TransactionClient, orgId: string, createdAt: Date): Promise<Date | null> {
  const org = await tx.organisation.findUnique({ where: { id: orgId }, select: { agentConnectionMaxDays: true } });
  return org?.agentConnectionMaxDays ? new Date(createdAt.getTime() + org.agentConnectionMaxDays * DAY_MS) : null;
}


/** Live authority for one person in one team, standing in for a session only where evidence allows. */
type GrantAuthorityInput = {
  clientDomainId: string; sourceDomain: string; config: Config; product: string; resource: string;
  subjectId: string; orgId: string; teamId: string; tokenVersion: number;
  assuranceId?: string; mfaSource?: string; agentGrant?: AgentGrantEvidence;
};

async function accountAuthority(tx: Prisma.TransactionClient, args: GrantAuthorityInput, now?: Date): Promise<{ email: string; twoFaEnabled: boolean }> {
  const prisma = asPrismaClient(tx);
  await lockTokenIssuanceProductPolicy({ clientDomainId: args.clientDomainId, domain: args.sourceDomain }, { prisma });
  try {
    await lockAndAssertAuthenticationEpoch({ userId: args.subjectId, domain: args.sourceDomain,
      credentialEpoch: args.tokenVersion }, { prisma: tx });
  } catch (error) {
    if (isAuthenticationEpochMismatchError(error)) return unavailable();
    throw error;
  }
  try {
    await assertProductParticipation(prisma, args.subjectId, args.sourceDomain);
  } catch (error) {
    if (error instanceof AppError && [401, 403].includes(error.statusCode)) unavailable();
    throw error;
  }
  if (!isFirstPartyAgentConnection(args.product, args.sourceDomain, args.resource)) {
    await resolveConfidentialDelegation({ authenticatedClientDomainId: args.clientDomainId,
      sourceDomain: args.sourceDomain, product: args.product, resource: args.resource,
      scope: 'agent.connection', agentConnectionGrant: true }, { prisma });
  }
  if (args.agentGrant) await assertAgentGrantEvidence(args.agentGrant, prisma);
  const [user, domainRole] = await Promise.all([
    tx.user.findFirst({ where: { id: args.subjectId, lifecycleStatus: 'ACTIVE' }, select: { email: true, twoFaEnabled: true } }),
    tx.domainRole.findUnique({ where: { domain_userId: { domain: args.sourceDomain, userId: args.subjectId } },
      select: { role: true } }),
  ]);
  if (!user?.email || !domainRole) unavailable();
  try {
    const scope = { orgId: args.orgId || null, teamId: args.teamId || null };
    await assertNotBannedAtLogin({ userId: args.subjectId, domain: args.sourceDomain, ip: null, ...scope }, { prisma });
    await assertEmailDomainAllowedForLogin({ userId: args.subjectId, domain: args.sourceDomain, ...scope }, { prisma });
  } catch (error) {
    if (error instanceof AppError && [401, 403].includes(error.statusCode)) unavailable();
    throw error;
  }
  const signatures = await evaluateSignaturePolicy({ domain: args.sourceDomain, userId: args.subjectId, now }, { prisma });
  if (!signatures.complete) unavailable();
  return { email: user.email, twoFaEnabled: user.twoFaEnabled };
}

async function currentTeamContext(
  tx: Prisma.TransactionClient,
  args: GrantAuthorityInput,
  userTwoFaEnabled: boolean,
  now?: Date,
) {
  const prisma = asPrismaClient(tx);
  if (args.agentGrant && args.agentGrant.method !== 'independent' && args.agentGrant.orgId !== args.orgId) {
    unavailable();
  }
  const mfaSource = args.agentGrant?.mfaSource ?? args.mfaSource;
  if (mfaSource !== undefined) {
    await assertAgentGrantOrgControls({
      userId: args.subjectId,
      domain: args.sourceDomain,
      orgId: args.orgId,
      teamId: args.teamId,
      twoFaEnabled: args.config['2fa_enabled'] === true,
      mfaSource,
      userTwoFaEnabled,
      now,
    }, prisma);
  }
  const org = await getActiveClientOrgContext({ userId: args.subjectId, domain: args.sourceDomain, orgId: args.orgId,
      groupsEnabled: args.config.org_features?.groups_enabled, assuranceId: args.assuranceId,
      agentGrant: args.agentGrant }, { crossProductPrisma: prisma, policyPrisma: prisma, prisma });
  if (!org || !org.teams.includes(args.teamId)) unavailable();
  return agentGrantOrgContext(org, args.teamId);
}

async function currentAuthority(tx: Prisma.TransactionClient, args: GrantAuthorityInput, now?: Date) {
  const account = await accountAuthority(tx, args, now);
  return { email: account.email, twoFaEnabled: account.twoFaEnabled, org: await currentTeamContext(tx, args, account.twoFaEnabled, now) };
}

export async function issueAgentConnectionGrant(
  params: { clientDomainId: string; sourceDomain: string; configJwt: string; config: Config;
    allTeams?: boolean; teamAvatarUpload?: boolean; requestId: string; connectionId: string; product: string;
    resource: string; subjectToken: string },
  deps: { prisma?: PrismaClient; now?: () => number;
    fetchJwks?: (jwksUrl: string, opts: { expectedHost: string }) => Promise<PublicRsaJwks> } = {},
): Promise<{ grantHandle: string; idleExpiresAt: string; expiresAt: string; allTeams: boolean;
  teamAvatarUpload: boolean; created: boolean }> {
  if (!params.clientDomainId || !Uuid.safeParse(params.requestId).success
    || !ConnectionId.safeParse(params.connectionId).success || !Product.safeParse(params.product).success
    || !Resource.safeParse(params.resource).success) invalidRequest();
  if (params.teamAvatarUpload && (params.allTeams || params.product !== 'nessie'
    || !isFirstPartyAgentConnection(params.product, params.sourceDomain, params.resource))) invalidRequest();
  const nowSeconds = deps.now?.() ?? Math.floor(Date.now() / 1000);
  const assertion = await verifyConfidentialSubjectToken({
    subjectToken: params.subjectToken, configJwt: params.configJwt, sourceDomain: params.sourceDomain,
    audience: `${getPublicBaseUrl()}${AGENT_GRANT_AUDIENCE_PATH}`,
  }, { now: () => nowSeconds, fetchJwks: deps.fetchJwks });
  // A grant starts only from a person's live, proven sign-in in that exact team.
  if (!assertion.active || assertion.source_domain !== params.sourceDomain || !assertion.verifiedAssuranceId) {
    invalidRequest();
  }
  const active = assertion.active;
  const assuranceId = assertion.verifiedAssuranceId;
  const now = new Date(nowSeconds * 1000);
  const binding = bindingHash([params.clientDomainId, params.sourceDomain, params.requestId, params.connectionId,
    assertion.sub, active.orgId, active.teamId, assertion.tv, params.product, params.resource,
    ...(params.allTeams ? ['all-teams'] : []), ...(params.teamAvatarUpload ? ['team-avatar-upload'] : [])]);
  const db = deps.prisma ?? getAdminPrisma();
  const outcome = await serializable(db, async (tx) => {
    const existing = await tx.agentConnectionGrant.findUnique({ where: {
      clientDomainId_requestId: { clientDomainId: params.clientDomainId, requestId: params.requestId } } });
    if (existing && existing.bindingHash !== binding) requestConflict();
    const proof = await validateSessionAssurance({ id: assuranceId, userId: assertion.sub,
      credentialEpoch: assertion.tv, clientDomain: params.sourceDomain, orgId: active.orgId,
      teamId: active.teamId }, asPrismaClient(tx));
    if (proof.method !== 'independent' && proof.method !== 'sso') unavailable();
    await currentAuthority(tx, { clientDomainId: params.clientDomainId, sourceDomain: params.sourceDomain,
      config: params.config, product: params.product, resource: params.resource, subjectId: assertion.sub,
      orgId: active.orgId, teamId: active.teamId, tokenVersion: assertion.tv, assuranceId: proof.id,
      mfaSource: proof.mfaSource }, now);
    if (params.teamAvatarUpload) {
      await requireTeamCapability(asPrismaClient(tx), 'teams.manage', {
        orgId: active.orgId, teamId: active.teamId, actorUserId: assertion.sub, config: params.config,
      });
    }
    if (existing) {
      // Lost-response recovery: the same request returns the same handle while it is alive.
      const max = await maxExpiresAt(tx, existing.orgId, existing.createdAt);
      if (existing.revokedAt || effectiveExpiry(existing.idleExpiresAt, max) <= now) unavailable();
      return { row: existing, max, created: false };
    }
    await consumeConfidentialAssertion({ expiresAtEpochSeconds: assertion.exp, jti: assertion.jti,
      sourceDomain: params.sourceDomain }, { prisma: asPrismaClient(tx), now: () => now });
    const row = await tx.agentConnectionGrant.create({ data: {
      clientDomainId: params.clientDomainId, requestId: params.requestId, connectionId: params.connectionId,
      sourceDomain: params.sourceDomain, subjectId: assertion.sub, orgId: active.orgId, teamId: active.teamId,
      tokenVersion: assertion.tv, originTokenJti: assertion.jti, product: params.product,
      allTeams: params.allTeams === true, teamAvatarUpload: params.teamAvatarUpload === true,
      resource: params.resource, bindingHash: binding, sourceAssuranceId: proof.id, method: proof.method,
      connectionRef: proof.connectionId, connectionRevision: proof.connectionRevision,
      connectionGeneration: proof.connectionGeneration, externalIdentityId: proof.externalIdentityId,
      mfaSource: proof.mfaSource, amr: proof.amr, policyGeneration: proof.policyGeneration,
      idleExpiresAt: new Date(now.getTime() + AGENT_GRANT_IDLE_MS), lastTouchedAt: now, createdAt: now,
    } });
    return { row, max: await maxExpiresAt(tx, row.orgId, row.createdAt), created: true };
  });
  return { allTeams: outcome.row.allTeams, teamAvatarUpload: outcome.row.teamAvatarUpload,
    grantHandle: outcome.row.id, idleExpiresAt: outcome.row.idleExpiresAt.toISOString(),
    expiresAt: effectiveExpiry(outcome.row.idleExpiresAt, outcome.max).toISOString(), created: outcome.created };
}

/**
 * Final authorization for the signed team-avatar PUT. Use the same transaction for
 * these checks, the one-use assertion receipt and the avatar write.
 */
export async function authorizeAgentTeamAvatarUpload(
  params: { grantHandle: string; clientDomainId: string; sourceDomain: string; orgId: string; teamId: string;
    subjectId: string; tokenVersion: number; exp: number; jti: string; config: Config },
  tx: Prisma.TransactionClient,
): Promise<void> {
  await lockProductTeamPolicyShared(tx);
  // Acquire the user+domain epoch advisory lock before agent_connection_grants everywhere
  // to match /org/me, tenant-effect authority, and confidential exchange (prevents AB-BA deadlocks).
  await lockRefreshSessionUserDomain({ userId: params.subjectId, domain: params.sourceDomain }, { prisma: tx });
  // Revocation and renewal of this grant take FOR UPDATE on the same row.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM agent_connection_grants WHERE id = ${params.grantHandle} FOR SHARE`);
  const row = await tx.agentConnectionGrant.findUnique({ where: { id: params.grantHandle } });
  if (!row?.teamAvatarUpload || row.allTeams || row.revokedAt || row.product !== 'nessie'
    || !isFirstPartyAgentConnection(row.product, row.sourceDomain, row.resource)
    || row.clientDomainId !== params.clientDomainId || row.sourceDomain !== params.sourceDomain
    || row.subjectId !== params.subjectId || row.tokenVersion !== params.tokenVersion
    || row.orgId !== params.orgId || row.teamId !== params.teamId) unavailable();

  const args = { ...row, config: params.config, agentGrant: evidenceOf(row) };
  const account = await accountAuthority(tx, args);
  // The policy lock fences lifecycle changes. Hold the organisation and the
  // actor's membership rows to serialize with ownership and role changes.
  if (!await lockTeamOrganisationRow(row.orgId, { prisma: tx })) unavailable();
  await lockTeamMembershipRows({ orgId: row.orgId, teamId: row.teamId, userId: row.subjectId }, { prisma: tx });
  await assertProductParticipation(asPrismaClient(tx), row.subjectId, row.sourceDomain);
  await currentTeamContext(tx, args, account.twoFaEnabled);
  await requireTeamCapability(asPrismaClient(tx), 'teams.manage', {
    orgId: row.orgId, teamId: row.teamId, actorUserId: row.subjectId, config: params.config,
  });

  const max = await maxExpiresAt(tx, row.orgId, row.createdAt);
  const now = new Date();
  if (effectiveExpiry(row.idleExpiresAt, max) <= now) unavailable();
  if ((params.exp + CONFIDENTIAL_ASSERTION_CLOCK_TOLERANCE_SECONDS) * 1000 <= now.getTime()) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_SUBJECT_TOKEN');
  }
  await consumeConfidentialAssertion({ sourceDomain: params.sourceDomain, jti: params.jti,
    expiresAtEpochSeconds: params.exp }, { prisma: tx, now: () => now });
}

async function lockGrant(tx: Prisma.TransactionClient, handle: string, caller: {
  clientDomainId: string; sourceDomain: string; requestId: string;
}): Promise<Grant> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM agent_connection_grants WHERE id = ${handle} FOR UPDATE`);
  const row = await tx.agentConnectionGrant.findUnique({ where: { id: handle } });
  if (!row || row.clientDomainId !== caller.clientDomainId || row.sourceDomain !== caller.sourceDomain
    || row.requestId !== caller.requestId) unavailable();
  return row;
}

export type AgentGrantRenewal = {
  idleExpiresAt: string;
  expiresAt: string;
  org?: OrgContext;
  teams?: { org_id: string; team_id: string; name: string }[];
  resourceToken?: { accessToken: string; expiresIn: number; resource: string; scope: string };
};

export async function renewAgentConnectionGrant(
  params: { grantHandle: string; clientDomainId: string; sourceDomain: string; config: Config;
    requestId: string; touch: boolean; target?: { org_id: string; team_id: string }; listTeams?: boolean; connectionOnly?: boolean; resource?: string; scope?: string },
  deps: { prisma?: PrismaClient; now?: Date } = {},
): Promise<AgentGrantRenewal> {
  if (!Uuid.safeParse(params.grantHandle).success || !Uuid.safeParse(params.requestId).success
    || (params.resource === undefined) !== (params.scope === undefined)
    || (params.resource !== undefined && !Resource.safeParse(params.resource).success)) invalidRequest();
  const scopes = params.scope?.trim().split(/\s+/u) ?? [];
  if (scopes.some((scope) => !RESOURCE_SCOPES.has(scope))) invalidRequest();
  const db = deps.prisma ?? getAdminPrisma();
  const now = deps.now ?? new Date();
  return serializable(db, async (tx) => {
    await lockProductTeamPolicyShared(tx);
    // Lock the user+domain epoch advisory key before agent_connection_grants to match
    // /org/me, tenant-effect authority, and confidential exchange and prevent deadlocks.
    const peek = await tx.agentConnectionGrant.findUnique({
      where: { id: params.grantHandle },
      select: { subjectId: true },
    });
    if (!peek) unavailable();
    await lockRefreshSessionUserDomain({ userId: peek.subjectId, domain: params.sourceDomain }, { prisma: tx });
    const row = await lockGrant(tx, params.grantHandle, params);
    if (row.subjectId !== peek.subjectId) unavailable();
    const max = await maxExpiresAt(tx, row.orgId, row.createdAt);
    if (row.revokedAt || effectiveExpiry(row.idleExpiresAt, max) <= now) unavailable();
    const target = params.target ?? { org_id: row.orgId, team_id: row.teamId };
    const directory = params.listTeams || params.connectionOnly;
    if ((params.listTeams && !row.allTeams) || (directory && (params.resource || params.target))) invalidRequest();
    if ((!row.allTeams && (target.org_id !== row.orgId || target.team_id !== row.teamId))
      || (row.method !== 'independent' && target.org_id !== row.orgId)) unavailable();
    const args = { ...row, config: params.config, orgId: target.org_id, teamId: target.team_id,
      agentGrant: evidenceOf(row) };
    let current: Awaited<ReturnType<typeof currentAuthority>> | undefined;
    let account: { email: string; twoFaEnabled: boolean };
    if (directory) account = await accountAuthority(tx, args, now);
    else {
      current = await currentAuthority(tx, args, now);
      account = { email: current.email, twoFaEnabled: current.twoFaEnabled };
    }
    const targetLimit = target.org_id === row.orgId ? max : await maxExpiresAt(tx, target.org_id, row.createdAt);
    if (targetLimit && targetLimit <= now) unavailable();
    let idleExpiresAt = row.idleExpiresAt;
    // Only the program's own use keeps the grant alive; reconciliation and background work do not.
    if (params.touch && now.getTime() - row.lastTouchedAt.getTime() >= AGENT_GRANT_TOUCH_INTERVAL_MS) {
      idleExpiresAt = new Date(now.getTime() + AGENT_GRANT_IDLE_MS);
      await tx.agentConnectionGrant.update({ where: { id: row.id }, data: { idleExpiresAt, lastTouchedAt: now } });
    }
    const expiresAt = effectiveExpiry(effectiveExpiry(idleExpiresAt, max), targetLimit);
    const renewal: AgentGrantRenewal = { idleExpiresAt: idleExpiresAt.toISOString(),
      expiresAt: expiresAt.toISOString(), ...(current ? { org: current.org } : {}) };
    if (params.listTeams) {
      if (!row.allTeams) unavailable();
      const memberships = await tx.orgMember.findMany({
        where: { userId: row.subjectId, status: 'ACTIVE', ...(row.method !== 'independent' ? { orgId: row.orgId } : {}) },
        select: { orgId: true },
      });
      const teams: NonNullable<AgentGrantRenewal['teams']> = [];
      for (const { orgId } of memberships) {
        const limit = await maxExpiresAt(tx, orgId, row.createdAt);
        if (limit && limit <= now) continue;
        const prisma = asPrismaClient(tx);
        let org: OrgContext | null;
        try {
          await assertAgentGrantOrgControls({
            userId: row.subjectId, domain: row.sourceDomain, orgId,
            twoFaEnabled: params.config['2fa_enabled'] === true,
            mfaSource: row.mfaSource, userTwoFaEnabled: account.twoFaEnabled, now,
          }, prisma);
          org = await getActiveClientOrgContext({ userId: row.subjectId, domain: row.sourceDomain,
            orgId, agentGrant: evidenceOf(row) }, { prisma, crossProductPrisma: prisma, policyPrisma: prisma });
        } catch (error) {
          if (error instanceof AppError && error.statusCode === 403) continue;
          throw error;
        }
        if (!org) continue;
        const admitted = await tx.team.findMany({ where: { orgId, id: { in: org.teams } }, select: { id: true, name: true } });
        teams.push(...admitted.map(team => ({ org_id: orgId, team_id: team.id, name: team.name })));
      }
      renewal.teams = teams;
    }
    if (!params.resource || !params.scope || !current) return renewal;
    const delegation = await resolveConfidentialDelegation({ authenticatedClientDomainId: row.clientDomainId,
      sourceDomain: row.sourceDomain, product: row.product, resource: params.resource, scope: params.scope },
    { prisma: asPrismaClient(tx) });
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const tokenExpiresAt = Math.min(Math.floor(expiresAt.getTime() / 1000),
      nowSeconds + AGENT_GRANT_RESOURCE_TOKEN_TTL_SECONDS);
    if (tokenExpiresAt <= nowSeconds) unavailable();
    const accessToken = await signConfidentialAccessToken({
      subject: row.subjectId, credentialEpoch: row.tokenVersion, email: current.email,
      sourceDomain: row.sourceDomain, product: delegation.product, resource: delegation.resource,
      issuer: getPublicBaseUrl(), ttlSeconds: AGENT_GRANT_RESOURCE_TOKEN_TTL_SECONDS,
      expiresAtEpochSeconds: tokenExpiresAt, scope: delegation.scope, org: current.org,
      active: { orgId: target.org_id, teamId: target.team_id },
      agentConnection: { grant_handle: row.id, connection_id: row.connectionId },
    });
    return { ...renewal, resourceToken: { accessToken, expiresIn: tokenExpiresAt - nowSeconds,
      resource: delegation.resource, scope: delegation.scope } };
  });
}

/** Idempotent; needs no current membership, so a product can always end what it holds. */
export async function revokeAgentConnectionGrant(
  params: { grantHandle: string; clientDomainId: string; sourceDomain: string; requestId: string },
  deps: { prisma?: PrismaClient; now?: Date } = {},
): Promise<{ revoked: true }> {
  if (!Uuid.safeParse(params.grantHandle).success || !Uuid.safeParse(params.requestId).success) invalidRequest();
  const db = deps.prisma ?? getAdminPrisma();
  const now = deps.now ?? new Date();
  await serializable(db, async (tx) => {
    const row = await lockGrant(tx, params.grantHandle, params);
    if (!row.revokedAt) await tx.agentConnectionGrant.update({ where: { id: row.id }, data: { revokedAt: now } });
  });
  return { revoked: true };
}

