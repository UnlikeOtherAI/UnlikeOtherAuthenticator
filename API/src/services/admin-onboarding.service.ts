import type { PrismaClient } from '@prisma/client';
import { getAdminPrisma } from '../db/prisma.js';
import { asPrismaClient, runInTransaction } from '../db/tenant-context.js';
import {
  loadService,
  registeredService,
  type Draft,
} from './admin-onboarding-directory.service.js';
import { reviewOnboarding, changed, serviceForDraft } from './admin-onboarding-review.service.js';
import { requireLifecycleActor, type LifecycleActor } from './internal-admin-lifecycle.service.js';
import { lockProductTeamPolicyExclusive } from './product-team-policy-lock.service.js';
import { createAdminOrganisationRecords } from './internal-admin.service.organisations.js';
import { createTeam } from './team.service.teams.js';
import { addAdminUserToTeam } from './internal-admin-team-members.service.js';
import { createTeamInvites } from './team-invite.service.management.js';
import { resendTeamInvite } from './team-invite.service.resend.js';
import { resolveInviterName, type InviterLabelRow } from './invite-inviter-label.service.js';
import type { InviteDeliveryQueue } from './team-invite.service.base.js';
import {
  invitationFundingRequest,
  collectInvitationPayment,
} from './billing-invitation-seat.service.js';
import { assertEntityAccess } from './entity-lifecycle.service.js';
import { lockRefreshSessionUser } from './refresh-session-lock.service.js';

type Apply = { draft: Draft; revision: string; requestId: string; confirmAdmins: boolean };
type Delivery = {
  email: string;
  inviteId: string;
  deliver: Parameters<InviteDeliveryQueue>[1];
  inviter?: InviterLabelRow;
};

export async function previewDraft(draft: Draft) {
  const db = getAdminPrisma();
  const service = await loadService(await serviceForDraft(db, draft), db);
  return reviewOnboarding(db, draft, service);
}

function auditId(actor: LifecycleActor, requestId: string) {
  return 'onboarding/' + actor.userId + '/' + requestId;
}

export async function onboardingStatus(actor: LifecycleActor, requestId: string) {
  const record = await getAdminPrisma().adminAuditLog.findUnique({
    where: { id: auditId(actor, requestId), action: 'onboarding.applied' },
    select: { metadata: true },
  });
  return { committed: !!record, target: record?.metadata ?? null };
}

export async function applyDraft(input: Apply, actor: LifecycleActor) {
  const { draft, revision, requestId } = input;
  const db = getAdminPrisma();
  const service = await loadService(await serviceForDraft(db, draft), db);
  const { config, configUrl } = service;
  const { domain } = config;
  const deliveries: Delivery[] = [];
  const id = auditId(actor, requestId);
  const target = await db.$transaction(
    async (transaction) => {
      const tx = asPrismaClient(transaction);
      await lockProductTeamPolicyExclusive(tx);
      const email = await requireLifecycleActor(tx, actor);
      const provenance = { via: 'admin_superuser' as const, userId: actor.userId, email };
      if (await tx.adminAuditLog.findUnique({ where: { id }, select: { id: true } })) changed();
      if ((await registeredService(domain, tx)) !== configUrl) changed();
      if ('ownerId' in draft.organisation)
        await lockRefreshSessionUser(draft.organisation.ownerId, { prisma: tx });
      const plan = await reviewOnboarding(tx, draft, service);
      if (
        plan.revision !== revision ||
        plan.rows.some((r) => r.action === 'blocked') ||
        (!input.confirmAdmins && plan.rows.some((r) => (r.role === 'admin' || r.orgRole === 'admin') && r.action !== 'skip'))
      )
        changed();
      const org =
        'id' in draft.organisation
          ? { id: draft.organisation.id, teamId: null }
          : await createAdminOrganisationRecords(
              tx,
              draft.organisation,
              draft.organisation.ownerId,
            );
      const orgId = org.id;
      const teamId =
        'id' in draft.team
          ? draft.team.id
          : 'name' in draft.team
            ? (
                await createTeam(
                  {
                    orgId,
                    domain,
                    actor: provenance,
                    name: draft.team.name,
                    description: draft.team.description,
                    config,
                  },
                  { prisma: tx, auditPrisma: tx },
                )
              ).id
            : (org.teamId ?? changed());
      await assertEntityAccess({ orgId, teamId }, tx);
      for (const row of plan.rows) {
        if (row.action === 'add') {
          const userId = row.userId ?? changed();
          await lockRefreshSessionUser(userId, { prisma: tx });
          if (
            !(await tx.user.findFirst({
              where: { id: userId, email: row.email },
              select: { id: true },
            }))
          )
            changed();
          await addAdminUserToTeam(
            {
              userId,
              orgId,
              teamId,
              teamRole: row.role,
              orgRole: row.orgRole,
              actor: { ...provenance, tokenVersion: actor.tokenVersion },
            },
            { prisma: tx },
          );
        }
      }
      const params = { orgId, teamId, domain, config, configUrl };
      for (const row of plan.rows) {
        const afterCommit: InviteDeliveryQueue = (inviteId, deliver, inviter) =>
          deliveries.push({ email: row.email, inviteId, deliver, inviter });
        if (row.action === 'invite') {
          const response = await createTeamInvites(
            {
              ...params,
              invitedBy: { userId: actor.userId, email },
              invites: [{ email: row.email, teamRole: row.role, orgRole: row.orgRole }],
            },
            { prisma: tx, inviterPrisma: db, afterCommit, requireNewRecipient: true },
          );
          if (response.results[0]?.status !== 'invited') changed();
        } else if (row.action === 'resend') {
          const resent = await resendTeamInvite(
            { ...params, inviteId: row.inviteId },
            { prisma: tx, inviterPrisma: db, afterCommit, allowPrivilegedOrgRoleResend: true },
          );
          if (resent.email !== row.email || resent.teamRole !== row.role) changed();
        }
      }
      const metadata = {
        orgId,
        teamId,
        added: plan.rows.filter((row) => row.action === 'add').length,
        invitations: deliveries.length,
      };
      await tx.adminAuditLog.create({
        data: {
          id,
          actorEmail: email,
          action: 'onboarding.applied',
          targetDomain: domain,
          metadata,
        },
      });
      return metadata;
    },
    { timeout: 30000 },
  );

  // Keep the same funding boundary as product invitations. A mail failure cannot
  // undo other memberships, and the failed address alone can be reviewed again.
  const failed: string[] = [];
  const check = async (tx: PrismaClient, inviteId: string) => {
    await requireLifecycleActor(tx, actor);
    await assertEntityAccess(target, tx);
    if ((await registeredService(domain, tx)) !== configUrl) changed();
    const funding = await invitationFundingRequest(tx, inviteId);
    if (funding.orgId !== target.orgId || funding.teamId !== target.teamId) changed();
    return funding;
  };
  const resolvedInviters = new Map<string, string | null>();
  for (const item of deliveries) {
    try {
      const funding = await runInTransaction(db, (tx) => check(tx, item.inviteId));
      await collectInvitationPayment(funding);
      let context: { inviterName?: string | null } | undefined;
      if (item.inviter) {
        const key = `${item.inviter.invitedByName ?? ''}\0${item.inviter.invitedByUserId ?? ''}`;
        let inviterName = resolvedInviters.get(key);
        if (inviterName === undefined && !resolvedInviters.has(key)) {
          inviterName = await resolveInviterName(item.inviter, { prisma: db });
          resolvedInviters.set(key, inviterName);
        }
        context = { inviterName: inviterName ?? null };
      }
      await runInTransaction(db, async (tx) => {
        await check(tx, item.inviteId);
        await item.deliver(tx, context);
      });
    } catch {
      failed.push(item.email);
    }
  }
  return { target, failed };
}
