import type { Prisma, PrismaClient } from '@prisma/client';
import type { FastifyRequest } from 'fastify';

import { getAdminAuthDomain } from '../config/env.js';
import type { TenantContext } from '../db/tenant-context.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { admitAgentGrantAssertion } from './agent-connection-grant-policy.service.js';
import { verifyDomainAuthToken } from './domain-secret.service.js';
import { assertEntityAccess, isActiveUser } from './entity-lifecycle.service.js';
import { lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import { activeTeamAuthorityWhere } from './organisation-team-authority.service.js';
import {
  lockRefreshSessionUser,
  lockRefreshSessionUserShared,
} from './refresh-session-lock.service.js';
import { tryFastAssertTenantEffectReads } from './tenant-effect-authority-fast.service.js';

type EffectRequest = Pick<FastifyRequest, 'accessTokenClaims' | 'adminAccessTokenClaims' |
  'orgBackendCaller' | 'domainAuthClientDomainId' | 'domainAuthClientId' | 'params' | 'body' | 'config'>;

function field(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = (value as Record<string, unknown>)[key];
  return typeof result === 'string' && result.trim().length > 0 && result.length <= 256
    ? result.trim() : undefined;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

/** Hold live request authority through the tenant transaction's effects and commit.
 * Policy precedes sorted canonical user locks, matching lifecycle issuance/revocation.
 * Target identity comes from the route's known fields, never the RLS subject override.
 */
export async function assertTenantEffectAuthority(
  request: EffectRequest,
  context: TenantContext,
  tx: Prisma.TransactionClient,
  adminDb: PrismaClient,
  options?: { authority?: 'domain'; userEpochLock?: 'exclusive' | 'shared' },
): Promise<void> {
  await lockProductTeamPolicyShared(tx);
  const claims = request.adminAccessTokenClaims ?? request.accessTokenClaims;
  const backend = request.orgBackendCaller;
  const normalizedContextDomain = normalizeDomain(context.domain);
  if (!claims && options?.authority !== 'domain' && (!backend || !context.domainBackend ||
    normalizeDomain(backend.domain) !== normalizedContextDomain)) deny();

  const userIds = [claims?.userId, field(request.params, 'userId'),
    field(request.body, 'userId'), field(request.body, 'newOwnerId'), field(request.body, 'ownerId')];
  for (const id of [...new Set(userIds.filter((id): id is string => Boolean(id)))].sort()) {
    if (options?.userEpochLock === 'shared') {
      await lockRefreshSessionUserShared(id, { prisma: tx });
    } else {
      await lockRefreshSessionUser(id, { prisma: tx });
    }
  }

  const isAdminClaims = Boolean(request.adminAccessTokenClaims);
  const adminDomain = isAdminClaims ? normalizeDomain(getAdminAuthDomain()) : '';
  if (claims) {
    if (isAdminClaims) {
      if (claims.role !== 'superuser' || normalizeDomain(claims.domain) !== adminDomain) deny();
    } else if (normalizeDomain(claims.domain) !== normalizedContextDomain) {
      deny();
    }
  }
  const domainAuthClientId = request.domainAuthClientId;
  if (!isAdminClaims && (!request.domainAuthClientDomainId || !domainAuthClientId)) deny();

  const selectedOrg = claims && !isAdminClaims ? (claims.active?.orgId ?? claims.org?.org_id) : undefined;
  const selectedTeamId = claims && !isAdminClaims ? claims.active?.teamId : undefined;
  const verifiedOrgId = selectedOrg;
  const verifiedTeamId = selectedOrg && selectedTeamId ? selectedTeamId : undefined;
  const paramTeamId = field(request.params, 'teamId');
  const alreadyVerifiedOrg = !context.orgId || context.orgId === verifiedOrgId;
  const alreadyVerifiedTeam = !paramTeamId
    || (paramTeamId === verifiedTeamId && Boolean(context.orgId) && context.orgId === verifiedOrgId);

  const agentGrantId = claims && !isAdminClaims ? claims.agentGrant?.id : undefined;
  const hasAgentGrant = Boolean(agentGrantId && selectedOrg && selectedTeamId);
  const [fastRes, fastAgentRes] = await Promise.all([
    settle(
      tryFastAssertTenantEffectReads(adminDb as Partial<PrismaClient>, {
        userId: claims?.userId,
        tokenVersion: claims?.tokenVersion,
        isAdminClaims,
        adminDomain,
        contextDomain: context.domain,
        normalizedContextDomain,
        contextOrgId: context.orgId ?? null,
        domainAuthClientId,
        domainAuthClientDomainId: request.domainAuthClientDomainId,
        selectedOrg,
        selectedTeamId,
        paramTeamId,
        alreadyVerifiedOrg,
        alreadyVerifiedTeam,
        checkDomainOrgOwnership: options?.authority === 'domain',
      }),
    ),
    hasAgentGrant && claims && agentGrantId && selectedOrg && selectedTeamId
      ? settle(admitAgentGrantAssertion({
          handle: agentGrantId, sourceDomain: normalizedContextDomain,
          subjectId: claims.userId, orgId: selectedOrg, teamId: selectedTeamId,
          tokenVersion: claims.tokenVersion, twoFaEnabled: request.config?.['2fa_enabled'] === true,
        }, adminDb))
      : Promise.resolve(null),
  ]);
  if (!fastRes.ok) throw fastRes.error;
  if (fastRes.value) {
    if (fastAgentRes && !fastAgentRes.ok) throw fastAgentRes.error;
    return;
  }

  const [
    userRes, adminRoleRes, selectedAccessRes, orgMemberRes,
    teamRes, agentGrantRes, domainAuthRes, domainOrgRes, targetAccessRes,
  ] = await Promise.all([
    claims
      ? settle(adminDb.user.findUnique({ where: { id: claims.userId },
          select: { lifecycleStatus: true, accountExpiresAt: true, tokenVersion: true } }))
      : Promise.resolve(null),
    claims && isAdminClaims
      ? settle(adminDb.domainRole.findUnique({
          where: { domain_userId: { domain: adminDomain, userId: claims.userId } }, select: { role: true } }))
      : Promise.resolve(null),
    claims && !isAdminClaims && (selectedOrg || selectedTeamId)
      ? settle(assertEntityAccess({ orgId: selectedOrg, teamId: selectedTeamId }, adminDb))
      : Promise.resolve(null),
    claims && !isAdminClaims && selectedOrg
      ? settle(adminDb.orgMember.findUnique({
          where: { orgId_userId: { orgId: selectedOrg, userId: claims.userId } }, select: { status: true } }))
      : Promise.resolve(null),
    claims && !isAdminClaims && selectedTeamId
      ? settle(adminDb.team.findFirst({
          where: { id: selectedTeamId, orgId: selectedOrg, AND: [activeTeamAuthorityWhere(claims.userId)] },
          select: { id: true } }))
      : Promise.resolve(null),
    claims && !isAdminClaims && claims.agentGrant?.id && selectedOrg && selectedTeamId
      ? settle(admitAgentGrantAssertion({
          handle: claims.agentGrant.id, sourceDomain: normalizedContextDomain,
          subjectId: claims.userId, orgId: selectedOrg, teamId: selectedTeamId,
          tokenVersion: claims.tokenVersion, twoFaEnabled: request.config?.['2fa_enabled'] === true,
        }, adminDb))
      : Promise.resolve(null),
    !isAdminClaims && domainAuthClientId
      ? settle(verifyDomainAuthToken({ domain: context.domain,
          token: domainAuthClientId }, { prisma: adminDb }))
      : Promise.resolve(null),
    options?.authority === 'domain' && context.orgId
      ? settle(adminDb.organisation.findUnique({ where: { id: context.orgId }, select: { domain: true } }))
      : Promise.resolve(null),
    !alreadyVerifiedOrg || !alreadyVerifiedTeam
      ? settle(assertEntityAccess({
          orgId: context.orgId, teamId: alreadyVerifiedTeam ? null : paramTeamId,
        }, adminDb))
      : Promise.resolve(null),
  ]);

  if (claims) {
    if (!userRes?.ok) throw userRes?.error;
    const user = userRes.value;
    if (!user || !isActiveUser(user) || user.tokenVersion !== claims.tokenVersion) deny();
    if (isAdminClaims) {
      if (!adminRoleRes?.ok) throw adminRoleRes?.error;
      if (adminRoleRes.value?.role !== 'SUPERUSER') deny();
    } else {
      if (selectedAccessRes && !selectedAccessRes.ok) throw selectedAccessRes.error;
      if (selectedOrg) {
        if (!orgMemberRes?.ok) throw orgMemberRes?.error;
        if (orgMemberRes.value?.status !== 'ACTIVE') deny();
      }
      if (selectedTeamId) {
        if (!teamRes?.ok) throw teamRes?.error;
        if (!teamRes.value) deny();
      }
      if (agentGrantRes && !agentGrantRes.ok) throw agentGrantRes.error;
    }
  }
  if (!isAdminClaims) {
    if (!domainAuthRes?.ok) throw domainAuthRes?.error;
    if (domainAuthRes.value.clientDomainId !== request.domainAuthClientDomainId) deny();
  }
  if (options?.authority === 'domain' && context.orgId) {
    if (!domainOrgRes?.ok) throw domainOrgRes?.error;
    if (!domainOrgRes.value || normalizeDomain(domainOrgRes.value.domain) !== normalizedContextDomain) {
      throw new AppError('NOT_FOUND', 404);
    }
  }
  if (targetAccessRes && !targetAccessRes.ok) throw targetAccessRes.error;
}

function deny(): never { throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED'); }
