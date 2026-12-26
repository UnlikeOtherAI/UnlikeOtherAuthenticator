import type { ClientConfig } from './config.service.js';

import { getPrisma } from '../db/prisma.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { assertDatabaseEnabled } from './organisation.service.base.js';
import { buildUserIdentity } from './user-scope.service.js';
import { extractEmailTheme } from './email-theme.service.js';
import { sendTeamInviteEmail } from './email.service.js';
import { resolveInviterName } from './invite-inviter-label.service.js';
import { selectRedirectUrl } from './authorization-code.service.js';
import { GUEST_ROLE } from './role-grants.js';
import { productTeamInviteWhere } from './guest-membership.js';
import {
  ACTIONABLE_TEAM_INVITE_WHERE,
  TEAM_INVITE_SELECT,
  computeInviteExpiresAt,
  normalizeInviteGrantRole,
  type InviteDeps,
  type TeamInviteRecord,
  type TeamInviteCreateResult,
  buildTeamInviteLink,
  buildTeamInviteTrackingPixelUrl,
  getEnv,
  hashEmailToken,
  issueInviteToken,
  normalizeEmail,
  normalizeInviteName,
  resolveBaseUrl,
  resolveInviteTarget,
  toInviteRecord,
  type InvitePrisma,
} from './team-invite.service.base.js';
import { decideTeamInviteTransition } from './team-invite-state-machine.js';

export async function createTeamInvites(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
    config: ClientConfig;
    configUrl: string;
    redirectUrl?: string;
    invitedBy?: {
      userId?: string;
      name?: string;
      email?: string;
    };
    invites: Array<{
      email: string;
      name?: string;
      teamRole?: string;
      orgRole?: 'member' | 'admin';
    }>;
  },
  deps?: InviteDeps & {
    sendTeamInviteEmail?: typeof sendTeamInviteEmail;
    /** An operator reviewed a new account. Never convert it to a resend or existing user. */
    requireNewRecipient?: boolean;
  },
): Promise<{ results: TeamInviteCreateResult[] }> {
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

  const theme = extractEmailTheme(params.config);
  const baseUrl = resolveBaseUrl(env);
  const invitedByName = normalizeInviteName(params.invitedBy?.name);
  const invitedByEmail = params.invitedBy?.email ? normalizeEmail(params.invitedBy.email) : null;
  const invitedByUserId = params.invitedBy?.userId?.trim() || null;
  const inviterRow = { invitedByName, invitedByUserId };
  // Defer admin inviter lookup outside `withTenantTx` when `afterCommit` handles delivery (§10.16).
  let directInviterName: string | undefined;
  let directInviterResolved = false;
  const results: TeamInviteCreateResult[] = [];

  for (const input of params.invites) {
    const email = normalizeEmail(input.email);
    const inviteName = normalizeInviteName(input.name);
    const teamRole = normalizeInviteGrantRole(input.teamRole, params.config);
    const orgRole = input.orgRole === 'admin' ? 'admin' : input.orgRole === 'member' ? 'member' : null;
    if (orgRole === 'admin' && params.config.org_features?.org_roles && !params.config.org_features.org_roles.includes('admin')) {
      throw new AppError('BAD_REQUEST', 400);
    }
    // Only the one actionable invite counts as "existing": a terminal row (accepted, declined,
    // revoked, or DENIED) must never be treated as the live invite for this email.
    const existingInvite = await prisma.teamInvite.findFirst({
      where: {
        ...ACTIONABLE_TEAM_INVITE_WHERE,
        teamId: team.id,
        email,
      },
      orderBy: { createdAt: 'desc' },
      select: TEAM_INVITE_SELECT,
    });

    const identity = buildUserIdentity({
      userScope: params.config.user_scope,
      email,
      domain: params.config.domain,
    });

    const existingUser = await prisma.user.findUnique({
      where: { lifecycleStatus: 'ACTIVE', userKey: identity.userKey },
      select: { id: true, tokenVersion: true },
    });

    if (deps?.requireNewRecipient && (existingUser || existingInvite)) {
      throw new AppError('BAD_REQUEST', 409, 'ONBOARDING_CHANGED');
    }
    if (existingUser) {
      // A REMOVED row is a tombstone, re-added on acceptance; an ACTIVE guest may be invited to a
      // full role (bulk invitations never grant `guest` — `normalizeInviteGrantRole` refuses it).
      const existingTeamMembership = await prisma.teamMember.findFirst({
        where: {
          teamId: team.id,
          userId: existingUser.id,
          status: { not: 'REMOVED' },
        },
        select: { status: true, teamRole: true },
      });
      if (
        existingTeamMembership &&
        !(existingTeamMembership.status === 'ACTIVE' && existingTeamMembership.teamRole === GUEST_ROLE)
      ) {
        results.push({ email, status: 'already_member' });
        continue;
      }

      const existingDomainMembership = await prisma.orgMember.findFirst({
        where: {
          userId: existingUser.id,
          org: {
            domain: org.domain,
          },
        },
        select: { orgId: true },
      });
      if (existingDomainMembership && existingDomainMembership.orgId !== org.id) {
        results.push({ email, status: 'conflict' });
        continue;
      }

      if (params.config.existing_user_registration_behavior === 'inline_sign_in') {
        results.push({ email, status: 'existing_user' });
        continue;
      }
    }

    // The shared policy decides whether this is a fresh invite or a replacement of the live one.
    const hadExistingUnresolvedInvite =
      decideTeamInviteTransition({ transition: 'create', invite: existingInvite, now }).kind ===
      'no-op';
    if (hadExistingUnresolvedInvite) {
      // Frees the actionable slot before the create below, which is what keeps the new row from
      // colliding with `team_invites_one_actionable_per_team_email`.
      await prisma.teamInvite.updateMany({
        where: {
          ...ACTIONABLE_TEAM_INVITE_WHERE,
          teamId: team.id,
          email,
        },
        data: {
          revokedAt: now,
          revokedReason: 'REPLACED',
        },
      });
    }

    const invite = await prisma.teamInvite.create({
      data: {
        orgId: org.id,
        teamId: team.id,
        email,
        inviteName,
        teamRole,
        orgRole,
        expectedUserKey: orgRole === 'admin' ? identity.userKey : null,
        issuerDomain: normalizeDomain(params.config.domain),
        redirectUrl: redirectUrl ?? null,
        invitedByUserId,
        invitedByName,
        invitedByEmail,
        ...(hadExistingUnresolvedInvite && existingInvite ? { resendOfId: existingInvite.id } : {}),
        lastSentAt: now,
        expiresAt: computeInviteExpiresAt(now),
      },
      select: TEAM_INVITE_SELECT,
    });

    const deliver = async (prisma: InvitePrisma, context?: { inviterName?: string | null }) => {
      let inviterName: string | undefined;
      if (context && 'inviterName' in context) {
        inviterName = context.inviterName ?? undefined;
      } else {
        if (!directInviterResolved) {
          directInviterName =
            (await resolveInviterName(inviterRow, { prisma: deps?.inviterPrisma })) ?? undefined;
          directInviterResolved = true;
        }
        inviterName = directInviterName;
      }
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
        baseUrl,
        token,
      });

      await sendInviteEmail({
        to: email,
        link,
        trackingPixelUrl: buildTeamInviteTrackingPixelUrl({
          baseUrl,
          inviteId: invite.id,
        }),
        organisationName: org.name,
        teamName: team.name,
        inviteeName: inviteName ?? undefined,
        inviterName,
        theme,
      });
    };
    if (deps?.afterCommit) deps.afterCommit(invite.id, deliver, inviterRow);
    else await deliver(prisma);

    results.push({
      email,
      status: hadExistingUnresolvedInvite ? 'resent_existing' : 'invited',
      invite: toInviteRecord(invite, now, org.domain),
    });
  }

  return { results };
}

export async function listTeamInvites(
  params: {
    orgId: string;
    teamId: string;
    domain: string;
  },
  deps?: InviteDeps,
): Promise<{ data: TeamInviteRecord[] }> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const { org, team } = await resolveInviteTarget({
    prisma,
    orgId: params.orgId,
    teamId: params.teamId,
  });

  const rows = await prisma.teamInvite.findMany({
    where: {
      orgId: org.id,
      teamId: team.id,
      identityErasedAt: null,
      AND: [productTeamInviteWhere(normalizeDomain(params.domain))],
    },
    orderBy: { createdAt: 'desc' },
    select: TEAM_INVITE_SELECT,
  });

  const now = deps?.now ? deps.now() : new Date();
  return { data: rows.map((row) => toInviteRecord(row, now, org.domain)) };
}

/**
 * `GET /org/organisations/:orgId/teams/:teamId/invitations/:inviteId` — read one invitation by id.
 *
 * The by-id companion to `listTeamInvites`: same resolution, same authorization surface, same
 * `toInviteRecord` shape, so a consumer that holds an id (from the bulk-invite result, the list, or
 * a resend) can re-read that one row instead of paging the whole team's invite history. Read-only —
 * nothing is written and no audit row is produced.
 *
 * An unknown id, an invitation belonging to another org/team, and a cross-domain org all answer the
 * same generic 404 (`resolveInviteTarget` for the org/team leg, the `findFirst` guard for the
 * invitation itself), so the endpoint is never an existence oracle.
 */
export async function getTeamInvite(
  params: {
    orgId: string;
    teamId: string;
    inviteId: string;
    domain: string;
  },
  deps?: InviteDeps,
): Promise<TeamInviteRecord> {
  const env = deps?.env ?? getEnv();
  assertDatabaseEnabled(env);

  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const { org, team } = await resolveInviteTarget({
    prisma,
    orgId: params.orgId,
    teamId: params.teamId,
  });

  const row = await prisma.teamInvite.findFirst({
    where: {
      id: params.inviteId,
      orgId: org.id,
      teamId: team.id,
      identityErasedAt: null,
      AND: [productTeamInviteWhere(normalizeDomain(params.domain))],
    },
    select: TEAM_INVITE_SELECT,
  });
  if (!row) {
    throw new AppError('NOT_FOUND', 404);
  }

  const now = deps?.now ? deps.now() : new Date();
  return toInviteRecord(row, now, org.domain);
}

export async function trackTeamInviteOpen(
  params: { inviteId: string },
  deps?: InviteDeps,
): Promise<void> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) {
    return;
  }

  const prisma = deps?.prisma ?? (getPrisma() as InvitePrisma);
  const now = deps?.now ? deps.now() : new Date();

  // Open tracking only ever touches the live invite. A pixel fetched from an old email — after the
  // invite was accepted, declined, revoked or replaced — must not keep incrementing a terminal
  // row's counters, and must not rewrite a row the role rail would now re-check.
  await prisma.teamInvite.updateMany({
    where: {
      ...ACTIONABLE_TEAM_INVITE_WHERE,
      id: params.inviteId,
      openedAt: null,
    },
    data: {
      openedAt: now,
    },
  });
  await prisma.teamInvite.updateMany({
    where: {
      ...ACTIONABLE_TEAM_INVITE_WHERE,
      id: params.inviteId,
    },
    data: {
      openCount: {
        increment: 1,
      },
    },
  });
}
