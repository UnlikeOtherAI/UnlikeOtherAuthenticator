import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { AppError } from '../utils/errors.js';
import { requireLifecycleActor, type LifecycleActor } from './internal-admin-lifecycle.service.js';
import { lockProductTeamPolicyExclusive, lockProductTeamPolicyShared } from './product-team-policy-lock.service.js';
import { resolveProductTeamPolicy } from './product-team-policy.service.js';

type TeamKey = { orgId: string; teamId: string };

export async function setTeamInferenceAccess(
  input: TeamKey & { allowed: boolean; actor: LifecycleActor },
  prisma: PrismaClient = getAdminPrisma(),
) {
  return runInTransaction(prisma, async (tx) => {
    await lockProductTeamPolicyExclusive(tx);
    const actorEmail = await requireLifecycleActor(tx, input.actor);
    const team = await tx.team.findFirst({
      where: { id: input.teamId, orgId: input.orgId },
      select: { nessieInferenceGrant: true, lifecycleStatus: true, org: { select: { lifecycleStatus: true } } },
    });
    if (!team) throw new AppError('NOT_FOUND', 404);
    if (input.allowed && (team.lifecycleStatus !== 'ACTIVE' || team.org.lifecycleStatus !== 'ACTIVE')) {
      throw new AppError('FORBIDDEN', 403);
    }
    if (Boolean(team.nessieInferenceGrant) !== input.allowed) {
      await tx.team.update({
        where: { id: input.teamId, orgId: input.orgId },
        data: { nessieInferenceGrant: input.allowed ? randomUUID() : null },
      });
      await tx.adminAuditLog.create({ data: {
        actorEmail, action: 'team.nessie_inference_changed',
        metadata: { orgId: input.orgId, teamId: input.teamId, allowed: input.allowed },
      } });
    }
    return { allowed: input.allowed };
  });
}

/** The product separately authenticates both people. This decision only covers the team. */
export async function readTeamInferenceAccess(
  input: TeamKey & { domain: string },
  prisma: PrismaClient = getAdminPrisma(),
) {
  return runInTransaction(prisma, async (tx) => {
    await lockProductTeamPolicyShared(tx);
    const product = await resolveProductTeamPolicy({ domain: input.domain }, { prisma: tx });
    if (product.scope !== 'all_active_memberships' || product.product !== 'nessie') {
      throw new AppError('FORBIDDEN', 403);
    }
    const team = await tx.team.findFirst({
      where: { id: input.teamId, orgId: input.orgId, lifecycleStatus: 'ACTIVE', org: { lifecycleStatus: 'ACTIVE' } },
      select: { nessieInferenceGrant: true },
    });
    return { allowed: Boolean(team?.nessieInferenceGrant), grant: team?.nessieInferenceGrant ?? null };
  });
}
