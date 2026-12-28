import type { PrismaClient } from '@prisma/client';
import { AppError } from '../utils/errors.js';
import { lockAndAssertGlobalAuthenticationEpoch } from './authentication-epoch.service.js';
import { runEnterpriseAuthorityTransaction } from './enterprise-authority-transaction.service.js';
import { lockOrganisationMemberships } from './organisation-membership-lock.service.js';
import { lockProductTeamPolicyExclusive, lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import { lockRefreshSessionUser } from './refresh-session-lock.service.js';
import { revokeAllRefreshTokensForUser } from './refresh-token-revocation.service.js';
import { strongestTwoFaPolicy } from './twofactor-policy.service.js';

export type FactorOperation =
  | { kind: 'read' }
  | { kind: 'policy'; required: boolean }
  | { kind: 'reset'; userId: string };

type Actor = { domain: string; orgId: string; actorUserId: string; tokenVersion: number };

export async function manageOrgFactor(db: PrismaClient, actor: Actor, operation: FactorOperation) {
  const { domain, orgId, actorUserId, tokenVersion } = actor;
  const targetId = operation.kind === 'reset' ? operation.userId : orgId;
  const event = {
    orgId, actorUserId, targetId,
    action: operation.kind === 'reset' ? 'member.two_factor_reset' : 'org.two_factor_policy',
    targetType: operation.kind === 'reset' ? 'user' : 'organisation',
  };
  try {
    return await runEnterpriseAuthorityTransaction(db, async (tx) => {
      if (operation.kind === 'policy') await lockProductTeamPolicyExclusive(tx);
      else await lockProductTeamPolicyShared(tx);
      const ids = operation.kind === 'reset' ? [actorUserId, operation.userId] : [actorUserId];
      for (const id of [...new Set(ids)].sort()) await lockRefreshSessionUser(id, { prisma: tx });
      await lockAndAssertGlobalAuthenticationEpoch(
        { userId: actorUserId, credentialEpoch: tokenVersion }, { prisma: tx },
      );
      await lockOrganisationMemberships(tx, orgId, ids);
      const org = await tx.organisation.findFirst({
        where: { id: orgId, domain, lifecycleStatus: 'ACTIVE',
          members: { some: { userId: actorUserId, status: 'ACTIVE', role: { in: ['owner', 'admin'] } } } },
        select: { twoFaPolicy: true, ownerId: true },
      });
      if (!org) throw new AppError('FORBIDDEN', 403);
      const save = async (before: boolean | string | null, after: boolean | string) => {
        await tx.orgAuditLog.create({ data: { ...event, metadata: { before, after, result: 'success' } } });
        return { before, after };
      };
      if (operation.kind === 'reset') {
        const userId = operation.userId;
        if (userId === actorUserId || userId === org.ownerId) throw new AppError('FORBIDDEN', 403);
        // A factor belongs to the whole identity. One tenant cannot reset a shared account.
        const user = await tx.user.findFirst({
          where: {
            id: userId, lifecycleStatus: 'ACTIVE', OR: [{ domain }, { domain: null }],
            orgMembers: {
              some: { orgId, status: 'ACTIVE', role: { not: 'owner' } },
              none: { orgId: { not: orgId }, status: { not: 'REMOVED' } },
            },
            domainRoles: { none: { OR: [{ domain: { not: domain } }, { role: 'SUPERUSER' }] } },
          },
          select: { twoFaEnabled: true },
        });
        if (!user) throw new AppError('FORBIDDEN', 403);
        await tx.user.update({ where: { id: userId }, data: {
          twoFaEnabled: false, twoFaSecret: null, twoFaLastAcceptedCounter: null, twoFaReenrollRequired: true,
        } });
        await revokeAllRefreshTokensForUser(userId, { prisma: tx });
        return { ...await save(user.twoFaEnabled, false), reset: true, reenrollmentRequired: true };
      }
      const service = await tx.clientDomain.findUniqueOrThrow({
        where: { domain }, select: { twoFaPolicy: true },
      });
      const current = org.twoFaPolicy ?? 'OFF';
      if (operation.kind === 'read') {
        return {
          required: strongestTwoFaPolicy(service.twoFaPolicy, current) === 'REQUIRED',
          enforcedByService: service.twoFaPolicy === 'REQUIRED',
        };
      }
      if (!operation.required && service.twoFaPolicy === 'REQUIRED') {
        throw new AppError('BAD_REQUEST', 409, 'DOMAIN_REQUIRES_TWO_FACTOR');
      }
      const policy = operation.required ? 'REQUIRED' : 'OPTIONAL';
      await tx.organisation.update({ where: { id: orgId }, data: { twoFaPolicy: policy } });
      return { ...await save(org.twoFaPolicy, policy), required: operation.required };
    });
  } catch (error) {
    if (operation.kind !== 'read') {
      await db.orgAuditLog.create({ data: { ...event, metadata: { result: 'failure', before: null, after: null } } });
    }
    throw error;
  }
}
