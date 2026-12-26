import type { ClientConfig } from './config.service.js';

import { getPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { selectRedirectUrl } from './authorization-code.service.js';
import { extractEmailTheme } from './email-theme.service.js';
import { sendTeamInviteEmail } from './email.service.js';
import { resolveInviterName } from './invite-inviter-label.service.js';
import {
  assertDatabaseEnabled,
  auditOrg,
  type OrgActorProvenance,
  resolveOrgActor,
  resolveOrganisation,
} from './organisation.service.base.js';
import { GUEST_ROLE } from './role-grants.js';
import { memberInvitePermission } from './team-invite.service.permissions.js';
import { buildUserIdentity } from './user-scope.service.js';
import {
  ACTIONABLE_TEAM_INVITE_WHERE,
  TEAM_INVITE_SELECT,
  computeInviteExpiresAt,
  type InviteDeps,
  type TeamInviteRecord,
  buildTeamInviteLink,
  buildTeamInviteTrackingPixelUrl,
  getEnv,
  hashEmailToken,
  issueInviteToken,
  normalizeClientReference,
  normalizeEmail,
  normalizeInviteName,
  resolveBaseUrl,
  resolveInviteTarget,
  toInviteRecord,
  type InvitePrisma,
} from './team-invite.service.base.js';
import {
  assertTeamInviteTransition,
  decideTeamInviteTransition,
} from './team-invite-state-machine.js';

// Phase 4 Task 4 (design §4.7): member-initiated invites + the owner/admin approval workflow. Split
// out of team-invite.service.management.ts (which was already at the 500-line cap before this task)
// so the permission matrix and the approve/deny flow have their own home, mirroring the existing
// base/token/acceptance/management/resend slicing.

/**
 * Member-initiated invite (user-token variant of the backend bulk-invite endpoint, same route).
 * Permission (design §4.7):
 *   - org OR team owner/admin: always allowed, `approvalStatus: NOT_REQUIRED`, email sent immediately.
 *   - plain ACTIVE team member: gated by the org's `memberInvites` setting —
 *       "allowed" -> NOT_REQUIRED, sent immediately
 *       "admin_approval" -> PENDING, requestedByUserId recorded, NO email sent yet
 *       "disabled" -> rejected
 *   - a deactivated/non-member actor is rejected (Phase 2 `activeOnly` actor rule).
 * The HTTP response is intentionally the same shape regardless of whether the email already has an
 * account, is already a member, or belongs to a user in a conflicting org — no email enumeration.
 */
export async function createMemberInvite(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    config: ClientConfig;
    configUrl: string;
    actorUserId: string;
    actor?: OrgActorProvenance;
    redirectUrl?: string;
    invite: { email: string; name?: string; teamRole?: string; clientReference?: string };
  },
  deps?: InviteDeps & { sendTeamInviteEmail?: typeof sendTeamInviteEmail },
): Promise<{ status: 'ok' }> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const now = deps?.now ? deps.now() : new Date();
  const sendInviteEmail = deps?.sendTeamInviteEmail ?? sendTeamInviteEmail;

  const { org, team } = await resolveInviteTarget({
    prisma,
    orgId: params.orgId,
    teamId: params.teamId,
  });

  const redirectUrl = params.redirectUrl
    ? selectRedirectUrl({
        allowedRedirectUrls: params.config.redirect_urls,
        requestedRedirectUrl: params.redirectUrl,
      })
    : undefined;

  const { approvalStatus, teamRole, manager } = await memberInvitePermission(prisma, {
    orgId: org.id, teamId: team.id, actorUserId: params.actorUserId,
    config: params.config, teamRole: params.invite.teamRole,
  });
  const email = normalizeEmail(params.invite.email);
  const inviteName = normalizeInviteName(params.invite.name);
  const clientReference = normalizeClientReference(params.invite.clientReference);

  // A reference names one invitation for its product. A retried create — the first may have
  // committed before the response was lost — finds it and changes nothing.
  if (clientReference && await prisma.teamInvite.findFirst({
    where: { teamId: team.id, clientReference },
    select: { id: true },
  })) {
    return { status: 'ok' };
  }

  const identity = buildUserIdentity({
    userScope: params.config.user_scope,
    email,
    domain: params.config.domain,
  });
  const existingUser = await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', userKey: identity.userKey },
    select: { id: true, tokenVersion: true },
  });

  if (existingUser) {
    // A REMOVED row is a tombstone: inviting that person again is the re-add acceptance performs.
    // An ACTIVE guest may still be invited to a full role, which acceptance turns into an upgrade.
    const existingTeamMembership = await prisma.teamMember.findFirst({
      where: { teamId: team.id, userId: existingUser.id, status: { not: 'REMOVED' } },
      select: { status: true, teamRole: true },
    });
    const upgradesGuest =
      existingTeamMembership?.status === 'ACTIVE' &&
      existingTeamMembership.teamRole === GUEST_ROLE &&
      teamRole !== GUEST_ROLE;
    if (existingTeamMembership && !upgradesGuest) {
      // Already a member — no invite to create, but the response must not say so.
      return { status: 'ok' };
    }

    if (params.config.existing_user_registration_behavior === 'inline_sign_in') {
      return { status: 'ok' };
    }
  }

  // Only the one actionable invite counts as "existing"; replacing it frees the slot the partial
  // unique index guards, before the create below.
  const existingInvite = await prisma.teamInvite.findFirst({
    where: { ...ACTIONABLE_TEAM_INVITE_WHERE, teamId: team.id, email },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      invitedByUserId: true,
      teamRole: true,
      acceptedAt: true,
      declinedAt: true,
      revokedAt: true,
      expiresAt: true,
      approvalStatus: true,
    },
  });
  const replacesExisting =
    decideTeamInviteTransition({ transition: 'create', invite: existingInvite, now }).kind ===
    'no-op';
  if (replacesExisting && existingInvite) {
    // Non-managers may not silently revoke/replace an admin's or another member's actionable invite.
    const canReplace =
      manager ||
      (existingInvite.invitedByUserId === params.actorUserId &&
        existingInvite.approvalStatus === 'PENDING' &&
        existingInvite.teamRole === teamRole);
    if (!canReplace) {
      return { status: 'ok' };
    }
    await prisma.teamInvite.updateMany({
      where: { ...ACTIONABLE_TEAM_INVITE_WHERE, teamId: team.id, email },
      data: { revokedAt: now, revokedReason: 'REPLACED' },
    });
  }

  // A concurrent create with the same reference loses on
  // `team_invites_one_actionable_per_team_client_reference`; its retry then takes the early return.
  const invite = await prisma.teamInvite.create({
    data: {
      orgId: org.id,
      teamId: team.id,
      email,
      inviteName,
      teamRole,
      clientReference,
      issuerDomain: normalizeDomain(params.config.domain),
      redirectUrl: redirectUrl ?? null,
      invitedByUserId: params.actorUserId,
      requestedByUserId: approvalStatus === 'PENDING' ? params.actorUserId : null,
      approvalStatus,
      ...(replacesExisting && existingInvite ? { resendOfId: existingInvite.id } : {}),
      lastSentAt: now,
      expiresAt: computeInviteExpiresAt(now),
    },
    select: TEAM_INVITE_SELECT,
  });

  if (approvalStatus === 'NOT_REQUIRED') {
    const deliver = async (prisma: InvitePrisma, context?: { inviterName?: string | null }) => {
      const inviterName =
        context && 'inviterName' in context
          ? (context.inviterName ?? undefined)
          : ((await resolveInviterName(invite, { prisma: deps?.inviterPrisma })) ?? undefined);
      const token = await issueInviteToken({
        prisma,
        inviteId: invite.id,
        existingUser,
        email,
        userKey: identity.userKey,
        domain: identity.domain,
        config: params.config,
        configUrl: params.configUrl,
        now,
        sharedSecret: deps?.sharedSecret,
        generateEmailTokenFn: deps?.generateEmailToken,
        hashEmailTokenFn: deps?.hashEmailToken ?? hashEmailToken,
      });

      const link = buildTeamInviteLink({
        baseUrl: resolveBaseUrl(env),
        token,
      });

      await sendInviteEmail({
        to: email,
        link,
        trackingPixelUrl: buildTeamInviteTrackingPixelUrl({
          baseUrl: resolveBaseUrl(env),
          inviteId: invite.id,
        }),
        organisationName: org.name,
        teamName: team.name,
        inviteeName: inviteName ?? undefined,
        inviterName,
        theme: extractEmailTheme(params.config),
      });
    };
    if (deps?.afterCommit) deps.afterCommit(invite.id, deliver, invite);
    else await deliver(prisma);

  }

  await auditOrg({
    orgId: org.id,
    actorUserId: params.actorUserId,
    actor: params.actor,
    action: 'invite.created',
    targetType: 'invite',
    targetId: invite.id,
    metadata: { teamId: team.id, approvalStatus },
  }, { prisma: deps?.auditPrisma });

  return { status: 'ok' };
}

async function findOrgInviteOrThrow(params: {
  prisma: InvitePrisma;
  orgId: string;
  inviteId: string;
}) {
  const invite = await params.prisma.teamInvite.findFirst({
    where: { id: params.inviteId, orgId: params.orgId },
    select: {
      ...TEAM_INVITE_SELECT,
      team: { select: { id: true, name: true, lifecycleStatus: true } },
      org: { select: { name: true, domain: true, lifecycleStatus: true } },
    },
  });
  if (!invite) {
    throw new AppError('NOT_FOUND', 404);
  }
  return invite;
}

/** `GET /org/organisations/:orgId/invitations?approval=pending` — owner/admin only. */
export async function listPendingApprovalInvites(
  params: { orgId: string; domain: string },
  deps?: InviteDeps,
): Promise<{ data: TeamInviteRecord[] }> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const org = await resolveOrganisation(prisma, { orgId: params.orgId });

  // `approvalStatus: 'PENDING'` alone is not enough: a row can be revoked or declined while still
  // stamped PENDING, and an approver must not be shown work that no longer exists. The actionable
  // predicate is spread FIRST so the explicit PENDING below wins over its `not: 'DENIED'`, then an
  // expiry filter — an expired invite can no longer be approved, so listing it is a dead end.
  const now = deps?.now ? deps.now() : new Date();
  const rows = await prisma.teamInvite.findMany({
    where: {
      ...ACTIONABLE_TEAM_INVITE_WHERE,
      orgId: org.id,
      team: { lifecycleStatus: 'ACTIVE' },
      approvalStatus: 'PENDING',
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: { createdAt: 'desc' },
    select: TEAM_INVITE_SELECT,
  });

  return { data: rows.map((row) => toInviteRecord(row, now, org.domain)) };
}

/** `POST /org/organisations/:orgId/invitations/:inviteId/approve` — owner/admin only. */
export async function approveInvite(
  params: {
    orgId: string;
    domain: string;
    inviteId: string;
    config: ClientConfig;
    configUrl: string;
    /** Absent in backend mode: nobody reviewed it, the backend decided. */
    reviewerUserId?: string;
    actor?: OrgActorProvenance;
  },
  deps?: InviteDeps & { sendTeamInviteEmail?: typeof sendTeamInviteEmail },
): Promise<TeamInviteRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  // Reject a call that names neither a reviewer nor a backend rather than
  // silently writing an unattributed approval.
  const reviewerUserId = resolveOrgActor({ actorUserId: params.reviewerUserId, actor: params.actor });
  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const now = deps?.now ? deps.now() : new Date();
  const sendInviteEmail = deps?.sendTeamInviteEmail ?? sendTeamInviteEmail;

  const org = await resolveOrganisation(prisma, { orgId: params.orgId });
  if (typeof (prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await prisma.$queryRaw`SELECT id FROM team_invites WHERE id = ${params.inviteId} AND org_id = ${org.id} FOR UPDATE`;
  }
  const invite = await findOrgInviteOrThrow({ prisma, orgId: org.id, inviteId: params.inviteId });
  if (invite.team.lifecycleStatus !== 'ACTIVE' || invite.org.lifecycleStatus !== 'ACTIVE') {
    throw new AppError('BAD_REQUEST', 400);
  }

  // Shared policy: only an unresolved, unexpired invite still awaiting approval. A revoked,
  // declined or accepted invite is no longer approvable — approving would email a link acceptance
  // refuses — and neither is an expired one. Generic 400 for every case, so this is no oracle.
  assertTeamInviteTransition({ transition: 'approve', invite, now });

  const identity = buildUserIdentity({
    userScope: params.config.user_scope,
    email: invite.email,
    domain: params.config.domain,
  });
  const existingUser = await prisma.user.findUnique({
    where: { lifecycleStatus: 'ACTIVE', userKey: identity.userKey },
    select: { id: true, tokenVersion: true },
  });

  let updated: typeof invite;
  if (typeof (prisma.teamInvite as { updateMany?: unknown }).updateMany === 'function') {
    const claimed = await prisma.teamInvite.updateMany({
      where: {
        ...ACTIONABLE_TEAM_INVITE_WHERE,
        id: invite.id,
        approvalStatus: 'PENDING',
        expiresAt: { gt: now },
      },
      data: { approvalStatus: 'APPROVED' },
    });
    if (claimed.count !== 1) throw new AppError('BAD_REQUEST', 400);
    updated = { ...invite, approvalStatus: 'APPROVED' };
  } else {
    updated = (await prisma.teamInvite.update({
      where: { id: invite.id },
      data: { approvalStatus: 'APPROVED' },
      select: TEAM_INVITE_SELECT,
    })) as typeof invite;
  }

  const deliver = async (prisma: InvitePrisma, context?: { inviterName?: string | null }) => {
    const inviterName =
      context && 'inviterName' in context
        ? (context.inviterName ?? undefined)
        : ((await resolveInviterName(updated, { prisma: deps?.inviterPrisma })) ?? undefined);
    const token = await issueInviteToken({
      prisma,
      inviteId: updated.id,
      existingUser,
      email: updated.email,
      userKey: identity.userKey,
      domain: identity.domain,
      config: params.config,
      configUrl: params.configUrl,
      now,
      sharedSecret: deps?.sharedSecret,
      generateEmailTokenFn: deps?.generateEmailToken,
      hashEmailTokenFn: deps?.hashEmailToken ?? hashEmailToken,
    });

    const link = buildTeamInviteLink({
      baseUrl: resolveBaseUrl(env),
      token,
    });

    await sendInviteEmail({
      to: updated.email,
      link,
      trackingPixelUrl: buildTeamInviteTrackingPixelUrl({
        baseUrl: resolveBaseUrl(env),
        inviteId: updated.id,
      }),
      organisationName: invite.org.name,
      teamName: invite.team.name,
      inviteeName: updated.inviteName ?? undefined,
      inviterName,
      theme: extractEmailTheme(params.config),
    });
  };
  if (deps?.afterCommit) deps.afterCommit(updated.id, deliver, updated);
  else await deliver(prisma);

  await auditOrg({
    orgId: org.id,
    actorUserId: reviewerUserId,
    actor: params.actor,
    action: 'invite.approved',
    targetType: 'invite',
    targetId: updated.id,
    metadata: { teamId: invite.team.id },
  }, { prisma: deps?.auditPrisma });

  return toInviteRecord(updated, now, org.domain);
}

/** `POST /org/organisations/:orgId/invitations/:inviteId/deny` — owner/admin only; silent to the invitee. */
export async function denyInvite(
  params: {
    orgId: string;
    domain: string;
    inviteId: string;
    /** Absent in backend mode: nobody reviewed it, the backend decided. */
    reviewerUserId?: string;
    actor?: OrgActorProvenance;
  },
  deps?: InviteDeps,
): Promise<TeamInviteRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const reviewerUserId = resolveOrgActor({ actorUserId: params.reviewerUserId, actor: params.actor });
  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const now = deps?.now ? deps.now() : new Date();

  const org = await resolveOrganisation(prisma, { orgId: params.orgId });
  if (typeof (prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
    await prisma.$queryRaw`SELECT id FROM team_invites WHERE id = ${params.inviteId} AND org_id = ${org.id} FOR UPDATE`;
  }
  const invite = await findOrgInviteOrThrow({ prisma, orgId: org.id, inviteId: params.inviteId });

  // Shared policy: only an unresolved invite still awaiting approval.
  assertTeamInviteTransition({ transition: 'deny', invite, now });

  let updated: typeof invite;
  if (typeof (prisma.teamInvite as { updateMany?: unknown }).updateMany === 'function') {
    const claimed = await prisma.teamInvite.updateMany({
      where: { ...ACTIONABLE_TEAM_INVITE_WHERE, id: invite.id, approvalStatus: 'PENDING' },
      data: { approvalStatus: 'DENIED' },
    });
    if (claimed.count !== 1) throw new AppError('BAD_REQUEST', 400);
    updated = { ...invite, approvalStatus: 'DENIED' };
  } else {
    updated = (await prisma.teamInvite.update({
      where: { id: invite.id },
      data: { approvalStatus: 'DENIED' },
      select: TEAM_INVITE_SELECT,
    })) as typeof invite;
  }

  await auditOrg({
    orgId: org.id,
    actorUserId: reviewerUserId,
    actor: params.actor,
    action: 'invite.denied',
    targetType: 'invite',
    targetId: updated.id,
    metadata: { teamId: invite.team.id },
  }, { prisma: deps?.auditPrisma });

  return toInviteRecord(updated, now, org.domain);
}
