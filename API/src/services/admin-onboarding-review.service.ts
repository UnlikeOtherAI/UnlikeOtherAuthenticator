import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { AppError } from '../utils/errors.js';
import type { Draft, loadService } from './admin-onboarding-directory.service.js';
import { buildUserIdentity } from './user-scope.service.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import { matchesRule } from './ban-policy.service.js';
import { ACTIONABLE_TEAM_INVITE_WHERE } from './team-invite.service.base.js';

export type Service = Awaited<ReturnType<typeof loadService>>;
export function changed(): never {
  throw new AppError('BAD_REQUEST', 409, 'ONBOARDING_CHANGED');
}
export async function serviceForDraft(db: PrismaClient, draft: Draft) {
  if ('domain' in draft.organisation) return draft.organisation.domain;
  const org = await db.organisation.findFirst({
    where: { id: draft.organisation.id, lifecycleStatus: 'ACTIVE' },
    select: { domain: true },
  });
  return org?.domain ?? changed();
}

const restrictions = { allowedEmailDomains: true, allowedEmails: true } as const;
function restricted(
  email: string,
  rule?: { allowedEmailDomains: string[]; allowedEmails: string[] } | null,
) {
  return (
    !!rule &&
    !!(rule.allowedEmails.length || rule.allowedEmailDomains.length) &&
    !rule.allowedEmails.includes(email) &&
    !rule.allowedEmailDomains.includes(email.split('@')[1] ?? '')
  );
}

export async function reviewOnboarding(db: PrismaClient, draft: Draft, service: Service) {
  const { config } = service;
  const { domain } = config;
  const orgId = 'id' in draft.organisation ? draft.organisation.id : undefined;
  const teamId = 'id' in draft.team ? draft.team.id : undefined;
  const org = orgId
    ? await db.organisation.findFirst({
        where: { id: orgId, domain, lifecycleStatus: 'ACTIVE' },
        select: { name: true, slug: true, ownerId: true, ...restrictions },
      })
    : null;
  const team = teamId
    ? await db.team.findFirst({
        where: { id: teamId, orgId, lifecycleStatus: 'ACTIVE' },
        select: { name: true, slug: true, ...restrictions },
      })
    : null;
  if ((orgId && !org?.ownerId) || (teamId && !team)) changed();
  const identity = (email: string) =>
    buildUserIdentity({ email, domain, userScope: config.user_scope }).userKey;
  const bans = await db.ban.findMany({
    where: {
      OR: [
        { domain, orgId: null, teamId: null },
        ...(orgId ? [{ orgId, teamId: null }] : []),
        ...(teamId ? [{ teamId }] : []),
      ],
    },
    select: { type: true, value: true },
  });
  const banned = (email: string, userId?: string) =>
    bans.some((ban) =>
      matchesRule(ban, { email: email.toLowerCase(), userId: userId ?? null, ip: null }),
    );
  const owner =
    'ownerId' in draft.organisation
      ? await db.user.findUnique({
          where: { id: draft.organisation.ownerId },
          select: {
            id: true,
            email: true,
            userKey: true,
            lifecycleStatus: true,
            accountExpiresAt: true,
          },
        })
      : null;
  if (
    !orgId &&
    (!owner?.email ||
      !isActiveUser(owner) ||
      identity(owner.email) !== owner.userKey ||
      banned(owner.email, owner.id))
  )
    changed();
  const emails = draft.people.map((p) => p.email);
  const users = await db.user.findMany({
    where: { userKey: { in: emails.map(identity) } },
    select: {
      id: true,
      userKey: true,
      email: true,
      name: true,
      accountExpiresAt: true,
      lifecycleStatus: true,
      orgMembers: { where: { org: { domain } }, select: { orgId: true, status: true, role: true } },
      teamMembers: {
        where: { teamId: { in: teamId ? [teamId] : [] } },
        select: { status: true, teamRole: true },
      },
    },
  });
  const invitations = teamId
    ? await db.teamInvite.findMany({
        where: { ...ACTIONABLE_TEAM_INVITE_WHERE, orgId, teamId, email: { in: emails } },
        select: { id: true, email: true, teamRole: true, orgRole: true, expectedUserKey: true, approvalStatus: true, expiresAt: true },
      })
    : [];
  const registry = await db.clientDomain.findUnique({ where: { domain }, select: restrictions });
  const rows = draft.people.map((person) => {
    const { email, role } = person;
    const orgRole = person.orgRole ?? 'member';
    const user = users.find((u) => u.userKey === identity(email));
    const seat = user?.teamMembers[0];
    const pending = invitations.find((inv) => inv.email === email);
    const member = user?.orgMembers.find((m) => m.orgId === orgId);
    const warning = [registry, org, team].some((rule) => restricted(email, rule))
      ? 'Sign-in restrictions may prevent access.'
      : null;
    const existingOrgRole = member?.status === 'ACTIVE' ? member.role : null;
    const row = { ...person, orgRole, existingOrgRole, userId: user?.id ?? null, name: user?.name ?? null, warning };
    const block = (reason: string) => ({ ...row, action: 'blocked' as const, reason });
    if (!config.org_features?.team_roles.includes(role))
      return block('This service does not support that team role.');
    if (member?.status === 'REMOVED' && orgRole === 'admin') {
      return block(
        'Previously removed from this organisation. Add as Member first, then change organisation roles on the organisation Members tab.',
      );
    }
    const effectiveWrittenOrgRole =
      member?.status === 'ACTIVE' ? null : member?.status === 'REMOVED' ? 'member' : orgRole;
    if (
      effectiveWrittenOrgRole &&
      config.org_features?.org_roles &&
      !config.org_features.org_roles.includes(effectiveWrittenOrgRole)
    )
      return block('This service does not support that organisation role.');
    if (user && (!isActiveUser(user) || user.email?.toLowerCase() !== email))
      return block('Account unavailable or expired.');
    if (seat?.status === 'DEACTIVATED' || member?.status === 'DEACTIVATED')
      return block('Membership deactivated. Check the user first.');
    if (banned(email, user?.id)) return block('Access restricted for this destination.');
    if (
      member?.status === 'ACTIVE' &&
      orgRole === 'admin' &&
      member.role !== 'admin' &&
      member.role !== 'owner'
    ) {
      return block(
        'Already in this organisation as ' +
          member.role +
          '. Change organisation roles on the organisation Members tab.',
      );
    }
    if (seat?.status === 'ACTIVE') {
      return seat.teamRole === role
        ? { ...row, action: 'skip' as const, reason: 'Already in this team.' }
        : block('Already in this team as ' + seat.teamRole + '. Change roles on the team page.');
    }
    if (owner?.id === user?.id && owner && 'default' in draft.team)
      return block('The owner already controls the default team.');
    if (pending) {
      if (pending.approvalStatus === 'PENDING') return block('An invitation is awaiting approval.');
      if (pending.expectedUserKey && pending.expectedUserKey !== identity(email))
        return block(
          'A pending invitation was created under a different identity scope. Revoke it on the organisation Invitations tab and invite again.',
        );
      const pendingOrgRole = pending.orgRole ?? 'member';
      if (pending.teamRole !== role || pendingOrgRole !== orgRole)
        return block('A pending invitation has a different role.');
      return {
        ...row,
        action: 'resend' as const,
        inviteId: pending.id,
        reason: 'Replace the current invitation. The previous link will stop working.',
      };
    }

    if (user)
      return {
        ...row,
        action: 'add' as const,
        reason: member
          ? 'Add to this team.'
          : orgRole === 'admin'
            ? 'Add as Organisation admin and join the default team.'
            : 'Add to the organisation and its default team as well.',
      };
    return {
      ...row,
      action: 'invite' as const,
      reason:
        orgRole === 'admin'
          ? 'Send an email to set up an account and join as Organisation admin.'
          : 'Send an email to set up an account and join.',
    };
  });
  const review = { domain, ownerEmail: owner?.email ?? null, rows };
  // Bind the review to the actual identities, user_scope, destination, roles and proposed side effects.
  const identityKeys = draft.people.map((p) => ({ email: p.email, userKey: identity(p.email) }));
  const revision = createHash('sha256')
    .update(JSON.stringify({ draft, userScope: config.user_scope, identityKeys, org, team, review }))
    .digest('hex');
  return { ...review, revision };
}
