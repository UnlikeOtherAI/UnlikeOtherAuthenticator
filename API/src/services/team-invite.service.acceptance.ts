import { assertEntryTeam } from './entry-team-interface.service.js';
import { isActiveUser, requireIdentityEmail } from './entity-lifecycle.service.js';
import type { Prisma } from '@prisma/client';
import type { ClientConfig } from './config.service.js';
import { inviteOrgReach } from './pending-invite-scope.service.js';
import { resolveProductTeamPolicy, type ProductTeamPolicyPrisma } from './product-team-policy.service.js';

import { AppError } from '../utils/errors.js';
import { ensureOrgRole, parseOrgFeatureRoles, parseOrgLimit } from './organisation.service.base.js';
import { GUEST_ROLE } from './role-grants.js';
import {
  normalizeTeamRole,
  parseMaxMembersPerTeam,
  parseMaxTeamMembershipsPerUser,
} from './team.service.base.js';
import {
  writeOrgAuditLog,
  type OrgAuditLogPrisma,
  type WriteOrgAuditLogParams,
} from './org-audit-log.service.js';
import { assertTeamInviteTransition, isExpired } from './team-invite-state-machine.js';
import {
  assertActiveTeamMembership,
  lockAndAssertActiveTeamMembership,
  lockTeamMembershipRows,
} from './team-scope.service.js';

/**
 * Reactivation audit rows are written inside the acceptance transaction, so a later rollback in
 * the caller (token consumption, team-scope policy, 2FA) never leaves a row for a reactivation that
 * did not happen. That is RLS-safe on every caller: they run either on the BYPASSRLS admin client
 * or in a tenant transaction scoped to the invite's organisation, and `org_audit_log_insert`
 * checks the same `org_id = app.org_id` predicate `org_members_update` already had to pass.
 */
async function writeInviteAuditLog(
  prisma: Prisma.TransactionClient,
  entry: Omit<WriteOrgAuditLogParams, 'actor'>,
): Promise<void> {
  await writeOrgAuditLog(entry, { prisma: prisma as unknown as OrgAuditLogPrisma });
}

export async function acceptTeamInviteWithinTransaction(params: {
  prisma: Prisma.TransactionClient;
  teamInviteId: string;
  userId: string;
  config: ClientConfig;
  now: Date;
}): Promise<{ orgId: string; teamId: string }> {
  if (typeof (params.prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await params.prisma.$queryRaw`SELECT id FROM team_invites WHERE id = ${params.teamInviteId} FOR UPDATE`;
  }
  const invite = await params.prisma.teamInvite.findUnique({
    where: { id: params.teamInviteId },
    select: {
      id: true,
      orgId: true,
      teamId: true,
      email: true,
      inviteName: true,
      teamRole: true,
      orgRole: true,
      expectedUserKey: true,
      issuerDomain: true,
      acceptedUserId: true,
      acceptedAt: true,
      declinedAt: true,
      revokedAt: true,
      expiresAt: true,
      approvalStatus: true,
      team: {
        select: {
          lifecycleStatus: true,
        },
      },
      org: {
        select: {
          id: true,
          domain: true,
          lifecycleStatus: true,
        },
      },
    },
  });

  if (!invite) {
    throw new AppError('BAD_REQUEST', 400);
  }
  await assertEntryTeam(params.config, invite, params.prisma);
  if (
    invite.revokedAt ||
    (invite.team?.lifecycleStatus && invite.team.lifecycleStatus !== 'ACTIVE') ||
    (invite.org?.lifecycleStatus && invite.org.lifecycleStatus !== 'ACTIVE')
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVITE_INVALID');
  }

  // The invite's org may have been created by another UOA-integrated product: one organisation is
  // usable from every product, so the org's ORIGIN domain is not an acceptance predicate. What
  // binds the acceptance is the invite token itself — issued for, and verified against, the
  // issuing product's domain — plus the team-scope gate below.

  if (invite.acceptedAt) {
    if (invite.acceptedUserId === params.userId) {
      await lockAndAssertActiveTeamMembership(
        {
          userId: params.userId,
          orgId: invite.orgId,
          teamId: invite.teamId,
        },
        { prisma: params.prisma },
      );
      return { orgId: invite.orgId, teamId: invite.teamId };
    }
    throw new AppError('BAD_REQUEST', 400);
  }

  if (
    isExpired(invite, params.now) &&
    (invite.approvalStatus === 'NOT_REQUIRED' || invite.approvalStatus === 'APPROVED')
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVITE_EXPIRED');
  }

  // Declined or unapproved invitations remain the same generic invalid result. The shared state
  // machine keeps this transition aligned with decline/resend/revoke by construction.
  assertTeamInviteTransition({ transition: 'accept', invite, now: params.now });

  const user = await params.prisma.user.findUnique({
    where: { id: params.userId },
    select: { id: true, email: true, name: true, userKey: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!user || !isActiveUser(user, params.now)) {
    throw new AppError('BAD_REQUEST', 400);
  }

  if (requireIdentityEmail(user.email).toLowerCase() !== invite.email.toLowerCase()) {
    throw new AppError('BAD_REQUEST', 400);
  }
  if (invite.orgRole === 'admin' && invite.expectedUserKey && user.userKey !== invite.expectedUserKey) {
    throw new AppError('BAD_REQUEST', 400);
  }

  // The inviter's guess at a name only fills a gap. Guard the write on the blank name rather
  // than on the value read above: `POST /auth/verify-email` may commit a name the person typed
  // themselves between that read and this write, and check-then-act would overwrite it.
  if (!user.name && invite.inviteName) {
    await params.prisma.user.updateMany({
      where: { id: params.userId, OR: [{ name: null }, { name: '' }] },
      data: { name: invite.inviteName },
    });
  }

  ensureOrgRole('member', parseOrgFeatureRoles(params.config));
  // A stored `guest` role was granted by a manager's named invitation; it is valid here only while
  // the domain still names it.
  const teamRole = normalizeTeamRole(invite.teamRole, params.config, { allowGuest: true });
  const isGuestInvite = teamRole === GUEST_ROLE;
  // The org role a new or re-added org membership starts with. An ACTIVE one is never touched here:
  // a full team membership lifts an org guest to `member` in the database
  // (migration 20261220190000_team_guest_role), and a guest invitation never lowers anyone.
  const joiningOrgRole = isGuestInvite ? GUEST_ROLE : 'member';
  // Only a brand-new organisation membership can start as admin. A guest invitation never can.
  const newMemberOrgRole = !isGuestInvite && invite.orgRole === 'admin' ? 'admin' : joiningOrgRole;
  // A guest membership belongs to the product that issued the invitation, which need not be the
  // organisation's own product (guest-membership.ts); every other role carries none.
  const guestDomain = isGuestInvite ? invite.issuerDomain : null;
  await lockTeamMembershipRows(
    {
      userId: params.userId,
      orgId: invite.orgId,
      teamId: invite.teamId,
    },
    { prisma: params.prisma },
  );

  const existingMembershipInOrganisation = await params.prisma.orgMember.findFirst({
    where: {
      userId: params.userId,
      orgId: invite.orgId,
    },
    select: {
      id: true,
      orgId: true,
      role: true,
      status: true,
    },
  });
  const existingTeamMembership = await params.prisma.teamMember.findFirst({
    where: {
      teamId: invite.teamId,
      userId: params.userId,
    },
    select: { id: true, status: true, teamRole: true },
  });

  // DEACTIVATED is an administrative suspension (design §4.1/§4.5): only
  // `POST .../members/:userId/reactivate` lifts it, and an invitation is not that
  // decision. REMOVED is a tombstone of a past membership, and a fresh, valid
  // invitation is exactly the re-add that design §4.1 says flips it back to ACTIVE.
  if (
    existingMembershipInOrganisation?.status === 'DEACTIVATED' ||
    existingTeamMembership?.status === 'DEACTIVATED'
  ) {
    throw new AppError('BAD_REQUEST', 400, 'MEMBERSHIP_DEACTIVATED');
  }

  // Limits count ACTIVE rows, like every other add path: a tombstone is not a membership, and a
  // reactivated row consumes a seat exactly as a newly created one does.
  if (!existingMembershipInOrganisation || existingMembershipInOrganisation.status === 'REMOVED') {
    const memberCount = await params.prisma.orgMember.count({
      where: { orgId: invite.orgId, status: 'ACTIVE' },
    });
    if (memberCount >= parseOrgLimit(params.config)) {
      throw new AppError('BAD_REQUEST', 400);
    }
  }

  if (!existingMembershipInOrganisation) {
    if (newMemberOrgRole === 'admin') ensureOrgRole('admin', parseOrgFeatureRoles(params.config));
    await params.prisma.orgMember.create({
      data: {
        orgId: invite.orgId,
        userId: params.userId,
        role: newMemberOrgRole,
      },
      select: { id: true },
    });
  } else if (existingMembershipInOrganisation.status === 'REMOVED') {
    // The invitation grants the default member role (or guest). A role held before removal (admin,
    // owner, a custom role) is never silently restored; an owner re-grants it deliberately.
    await params.prisma.orgMember.update({
      where: { id: existingMembershipInOrganisation.id },
      data: { role: joiningOrgRole, status: 'ACTIVE', statusChangedAt: params.now },
      select: { id: true },
    });
    await writeInviteAuditLog(params.prisma, {
      orgId: invite.orgId,
      actorUserId: params.userId,
      action: 'member.reactivated',
      targetType: 'org_member',
      targetId: existingMembershipInOrganisation.id,
      metadata: {
        userId: params.userId,
        role: joiningOrgRole,
        previousRole: existingMembershipInOrganisation.role,
        previousStatus: 'REMOVED',
        via: 'invite',
        inviteId: invite.id,
      },
    });
  }

  if (!existingTeamMembership || existingTeamMembership.status === 'REMOVED') {
    const teamMemberCount = await params.prisma.teamMember.count({
      where: { teamId: invite.teamId, status: 'ACTIVE' },
    });
    if (teamMemberCount >= parseMaxMembersPerTeam(params.config)) {
      throw new AppError('BAD_REQUEST', 400);
    }

    const userMembershipCount = await params.prisma.teamMember.count({
      where: {
        userId: params.userId,
        status: 'ACTIVE',
        team: {
          orgId: invite.orgId,
        },
      },
    });
    if (userMembershipCount >= parseMaxTeamMembershipsPerUser(params.config)) {
      throw new AppError('BAD_REQUEST', 400);
    }
  }

  if (!existingTeamMembership) {
    await params.prisma.teamMember.create({
      data: {
        teamId: invite.teamId,
        userId: params.userId,
        teamRole,
        guestDomain,
      },
      select: { id: true },
    });
  } else if (existingTeamMembership.status === 'REMOVED') {
    await params.prisma.teamMember.update({
      where: { id: existingTeamMembership.id },
      data: { teamRole, guestDomain, status: 'ACTIVE', statusChangedAt: params.now },
      select: { id: true },
    });
    await writeInviteAuditLog(params.prisma, {
      orgId: invite.orgId,
      actorUserId: params.userId,
      action: 'team_member.added',
      targetType: 'team_member',
      targetId: existingTeamMembership.id,
      metadata: {
        teamId: invite.teamId,
        userId: params.userId,
        teamRole,
        via: 'invite',
        reactivated: true,
        inviteId: invite.id,
      },
    });
  } else if (existingTeamMembership.teamRole === GUEST_ROLE && !isGuestInvite) {
    // A full invitation into a team where the person is a guest upgrades them; the org role
    // follows in the database. Every other ACTIVE role is kept, below.
    await params.prisma.teamMember.update({
      where: { id: existingTeamMembership.id },
      data: { teamRole, guestDomain },
      select: { id: true },
    });
    await writeInviteAuditLog(params.prisma, {
      orgId: invite.orgId,
      actorUserId: params.userId,
      action: 'team_member.role_changed',
      targetType: 'team_member',
      targetId: existingTeamMembership.id,
      metadata: {
        teamId: invite.teamId,
        userId: params.userId,
        teamRole,
        previousTeamRole: GUEST_ROLE,
        via: 'invite',
        inviteId: invite.id,
      },
    });
  }

  // Every row is now ACTIVE or the call has already refused; this re-reads the committed state
  // under the locks taken above so a concurrent lifecycle write cannot slip between.
  // An ACTIVE row keeps its existing role — accepting an invite never overwrites it, except the
  // guest upgrade above.
  //
  // Deliberately domain-agnostic, because the paragraph at the top of this
  // function is only true if it is: an organisation founded through one product
  // and invited into through another has no membership row on the inviting
  // product's domain, so a domain-scoped assertion refused every such
  // acceptance with a bare 401. The invitation itself is the authority here —
  // minted for, and verified against, the issuing product's domain — and the
  // ACTIVE requirement above is what this call still enforces.
  await assertActiveTeamMembership(
    {
      userId: params.userId,
      orgId: invite.orgId,
      teamId: invite.teamId,
    },
    { prisma: params.prisma },
  );

  if (typeof (params.prisma.teamInvite as { updateMany?: unknown }).updateMany === 'function') {
    const claimed = await params.prisma.teamInvite.updateMany({
      where: {
        id: invite.id,
        acceptedAt: null,
        declinedAt: null,
        revokedAt: null,
      },
      data: {
        acceptedAt: params.now,
        acceptedUserId: params.userId,
      },
    });
    if (claimed.count !== 1) {
      throw new AppError('BAD_REQUEST', 400, 'INVITE_INVALID');
    }
  } else {
    await params.prisma.teamInvite.update({
      where: { id: invite.id },
      data: {
        acceptedAt: params.now,
        acceptedUserId: params.userId,
      },
      select: { id: true },
    });
  }

  return { orgId: invite.orgId, teamId: invite.teamId };
}

/**
 * Phase 3b (design §4.3/§11.5): decline a pending invite from the team chooser, authenticated
 * by an already-verified userId (the login_token bridge) rather than the emailed invite token used
 * by `declineTeamInviteByToken`. Generic `BAD_REQUEST` on every validation failure (unknown invite,
 * invite already resolved, email mismatch) — no oracle on invite existence.
 */
export async function declineTeamInviteForUser(params: {
  prisma: Prisma.TransactionClient;
  teamInviteId: string;
  userId: string;
  config: ClientConfig;
  now: Date;
  skipOrgReach?: boolean;
}): Promise<void> {
  const inviteSelect = {
    id: true,
    email: true,
    expectedUserKey: true,
    acceptedAt: true,
    declinedAt: true,
    revokedAt: true,
    expiresAt: true,
    approvalStatus: true,
  } as const;
  const invite = params.skipOrgReach
    ? await params.prisma.teamInvite.findUnique({ where: { id: params.teamInviteId }, select: inviteSelect })
    : await params.prisma.teamInvite.findFirst({
        where: {
          AND: [
            { id: params.teamInviteId },
            inviteOrgReach({
              userId: params.userId,
              domain: params.config.domain,
              policy: await resolveProductTeamPolicy(
                { domain: params.config.domain },
                { prisma: params.prisma as unknown as ProductTeamPolicyPrisma },
              ),
            }),
          ],
        },
        select: inviteSelect,
      });

  if (!invite || invite.revokedAt || invite.acceptedAt || invite.approvalStatus === 'PENDING') {
    throw new AppError('BAD_REQUEST', 400);
  }

  const user = await params.prisma.user.findUnique({
    where: { id: params.userId },
    select: { email: true, userKey: true, lifecycleStatus: true, accountExpiresAt: true },
  });
  if (!user || !isActiveUser(user, params.now) || requireIdentityEmail(user.email).toLowerCase() !== invite.email.toLowerCase()) {
    throw new AppError('BAD_REQUEST', 400);
  }
  if (invite.expectedUserKey && user.userKey !== invite.expectedUserKey) {
    throw new AppError('BAD_REQUEST', 400);
  }

  if (invite.declinedAt) {
    // Idempotent: declining an already-declined invite is a success with no second write.
    return;
  }

  assertTeamInviteTransition({ transition: 'decline', invite, now: params.now });

  await params.prisma.teamInvite.update({
    where: { id: invite.id },
    data: { declinedAt: params.now },
    select: { id: true },
  });
  await params.prisma.verificationToken.updateMany({
    where: { teamInviteId: invite.id, usedAt: null },
    data: { usedAt: params.now },
  });
}
