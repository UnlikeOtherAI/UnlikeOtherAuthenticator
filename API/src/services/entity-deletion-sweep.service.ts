import { type Prisma, type PrismaClient, type IdentityDeletionMode } from '@prisma/client';
import { AppError } from '../utils/errors.js';
import type { DeletionPreview } from './entity-deletion-preview.service.js';
import { assertTeamDeletionScope,orphanEligibility, retainedEvidence } from './entity-deletion-preview.service.js';
import { lockRefreshSessionUser } from './refresh-session-lock.service.js';

export { scrubIdentityJson } from './identity-audit-sweep.service.js';
import { scrubOperationalAudits } from './identity-audit-sweep.service.js';
import { scrubOperatorAttribution } from './identity-operational-sweep.service.js';
import { eraseEnterprisePerson, retainEnterprisePerson } from './enterprise-identity-retention.service.js';

async function deleteTeamInvitesLeafFirst(
  tx: PrismaClient,
  where: Prisma.TeamInviteWhereInput,
): Promise<void> {
  // `resend_of_id` and `billing_seat_source_invite_id` are self-referencing ON DELETE RESTRICT FKs
  // checked eagerly per row in PostgreSQL, and `billing_automatic_seat_changes.invite_id` is an
  // immutable ON DELETE RESTRICT reference. Scrub PII on billing/externally retained chains and
  // delete all remaining invites leaves-first.
  if (typeof tx.teamInvite.findMany !== 'function') {
    await tx.teamInvite.deleteMany({ where });
    return;
  }
  const rows = await tx.teamInvite.findMany({
    where,
    select: {
      id: true,
      resendOfId: true,
      billingSeatSourceInviteId: true,
      acceptedAt: true,
      declinedAt: true,
      revokedAt: true,
    },
  });
  if (rows.length === 0) return;

  const byId = new Map(rows.map((row) => [row.id, row]));
  const rowIds = [...byId.keys()];
  const protectedIds = new Set<string>();
  if (typeof tx.billingAutomaticSeatChange?.findMany === 'function') {
    const refs = await tx.billingAutomaticSeatChange.findMany({
      where: { inviteId: { in: rowIds } },
      select: { inviteId: true },
    });
    for (const ref of refs) {
      if (ref.inviteId && byId.has(ref.inviteId)) protectedIds.add(ref.inviteId);
    }
  }
  // Protect any invite still referenced by another invite outside `where` (e.g. a replacement with
  // a different email during single-user erasure).
  const externalRefs = await tx.teamInvite.findMany({
    where: {
      id: { notIn: rowIds },
      OR: [
        { resendOfId: { in: rowIds } },
        { billingSeatSourceInviteId: { in: rowIds } },
      ],
    },
    select: { resendOfId: true, billingSeatSourceInviteId: true },
  });
  for (const ref of externalRefs) {
    if (ref.resendOfId && byId.has(ref.resendOfId)) protectedIds.add(ref.resendOfId);
    if (ref.billingSeatSourceInviteId && byId.has(ref.billingSeatSourceInviteId)) {
      protectedIds.add(ref.billingSeatSourceInviteId);
    }
  }
  // Transitive closure: any ancestor referenced by a protected invite must also be retained.
  const queue = [...protectedIds];
  while (queue.length > 0) {
    const nextId = queue.pop();
    if (!nextId) continue;
    const row = byId.get(nextId);
    if (!row) continue;
    for (const parentId of [row.resendOfId, row.billingSeatSourceInviteId]) {
      if (parentId && byId.has(parentId) && !protectedIds.has(parentId)) {
        protectedIds.add(parentId);
        queue.push(parentId);
      }
    }
  }
  if (protectedIds.size > 0 && typeof tx.teamInvite.update === 'function') {
    const now = new Date();
    for (const id of protectedIds) {
      const row = byId.get(id);
      if (!row) continue;
      const unresolved = !row.acceptedAt && !row.declinedAt && !row.revokedAt;
      // Preserve payment-bound `email` (trigger `billing_anniversary_admission`, SQLSTATE 23514)
      // and keep `acceptedUserId` paired when `acceptedAt` is set (`team_invites_acceptance_pair_check`).
      // Stamp `identityErasedAt` so operational invitation endpoints hide the retained tombstone.
      await tx.teamInvite.update({
        where: { id },
        data: {
          identityErasedAt: now,
          inviteName: null,
          redirectUrl: null,
          invitedByUserId: null,
          invitedByName: null,
          invitedByEmail: null,
          requestedByUserId: null,
          ...(row.acceptedAt ? {} : { acceptedUserId: null }),
          ...(unresolved ? { revokedAt: now, revokedReason: 'REVOKED' as const } : {}),
        },
      });
    }
  }

  const remaining = new Map(rows.filter((row) => !protectedIds.has(row.id)).map((row) => [row.id, row]));
  while (remaining.size > 0) {
    const referenced = new Set<string>();
    for (const row of remaining.values()) {
      if (row.resendOfId && remaining.has(row.resendOfId)) referenced.add(row.resendOfId);
      if (row.billingSeatSourceInviteId && remaining.has(row.billingSeatSourceInviteId)) {
        referenced.add(row.billingSeatSourceInviteId);
      }
    }
    const leaves = [...remaining.keys()].filter((id) => !referenced.has(id));
    if (leaves.length === 0) {
      await tx.teamInvite.deleteMany({ where: { id: { in: [...remaining.keys()] } } });
      return;
    }
    await tx.teamInvite.deleteMany({ where: { id: { in: leaves } } });
    for (const id of leaves) remaining.delete(id);
  }
}

export async function eraseOperationalIdentity(tx: PrismaClient, userId: string, mode: IdentityDeletionMode, auditsAlreadyScrubbed = false): Promise<void> {
  await lockRefreshSessionUser(userId, { prisma: tx });
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.lifecycleStatus === 'DELETED') return;
  if (await tx.organisation.count({ where: { ownerId: userId, lifecycleStatus: { not: 'DELETED' } } })) {
    throw new AppError('BAD_REQUEST', 409, 'OWNERSHIP_TRANSFER_REQUIRED');
  }
  if (await tx.productErasureJob.count({ where: { subject: userId, completedAt: null } })) {
    throw new AppError('BAD_REQUEST', 409, 'PRODUCT_ERASURE_PENDING');
  }
  await tx.productErasureJob.deleteMany({ where: { OR: [{ subject: userId }, { rejoinedSubject: userId }] } });
  const email = user.email;
  if (mode === 'RETAIN_REFERENCE') {
    const domains = new Set([
      ...(await tx.domainRole.findMany({ where: { userId }, select: { domain: true } })).map(r => r.domain),
      ...(await tx.loginLog.findMany({ where: { userId }, distinct: ['domain'], select: { domain: true } })).map(r => r.domain),
      ...(await tx.refreshToken.findMany({ where: { userId }, distinct: ['domain'], select: { domain: true } })).map(r => r.domain),
      ...(await tx.orgMember.findMany({ where: { userId }, select: { org: { select: { domain: true } } } })).map(r => r.org.domain),
      ...(await tx.agreementSignature.findMany({ where: { userId }, distinct: ['domain'], select: { domain: true } })).map(r => r.domain),
      ...(user.domain ? [user.domain] : []),
    ]);
    for (const access of await tx.billingServiceAccess.findMany({ where: { userId }, select: { appKey: { select: { actorIssuer: true } } } })) {
      const issuer = new URL(access.appKey.actorIssuer);
      if (issuer.protocol === 'https:' && issuer.pathname === '/' && !issuer.port && !issuer.username && !issuer.password) domains.add(issuer.hostname.toLowerCase());
    }
    await tx.historicalIdentityReference.createMany({ data: [...domains].map(domain => ({ userId, domain })), skipDuplicates: true });
  } else await tx.historicalIdentityReference.deleteMany({ where: { userId } });
  const now = new Date();
  await tx.authorizationCode.deleteMany({ where: { userId } });
  await tx.machineBrowserSession.deleteMany({ where: { subject: userId } });
  await tx.verificationToken.deleteMany({ where: { OR: [{ userId }, ...(user.userKey ? [{ userKey: user.userKey }] : [])] } });
  await tx.refreshToken.deleteMany({ where: { userId } });
  await tx.nativeOAuthFlow.deleteMany({ where: { userId } });
  await tx.debugLoginGrant.deleteMany({ where: { userId } });
  if (mode === 'ERASE_REFERENCE') {
    await tx.agentConnectionGrant.deleteMany({ where: { subjectId: userId } });
  } else {
    await tx.agentConnectionGrant.updateMany({ where: { subjectId: userId, revokedAt: null }, data: { revokedAt: now } });
  }
  await tx.salesResearchJobGrant.updateMany({ where: { subjectId: userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.billingJobComputeRenewal.updateMany({ where: { subjectId: userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.billingSmsDispatchGrant.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.billingVoiceGrant.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.authIdentity.deleteMany({ where: { userId } });
  await tx.telephoneSmsAdmission.deleteMany({ where: { subjectId: userId } });
  await tx.telephoneLookup.deleteMany({ where: { admittedSubjectId: userId } });
  await tx.userTelephone.deleteMany({ where: { userId } });
  await tx.telephoneCallChallenge.deleteMany({ where: { userId } });
  await tx.telephoneChallenge.deleteMany({ where: { userId } });
  await tx.userAvatar.deleteMany({ where: { userId } });
  await tx.userSetting.deleteMany({ where: { userId } });
  await tx.billingServiceAccess.deleteMany({ where: { userId } });
  await tx.signingContinuation.deleteMany({ where: { userId, claimIntents: { none: {} }, signatures: { none: {} } } });
  await tx.featureFlagUserOverride.deleteMany({ where: { userId } });
  await tx.groupMember.deleteMany({ where: { userId } });
  await tx.teamMember.deleteMany({ where: { userId } });
  await tx.orgMember.deleteMany({ where: { userId } });
  await tx.domainRole.deleteMany({ where: { userId } });
  await tx.loginLog.deleteMany({ where: { OR: [{ userId }, ...(email ? [{ userId: null, email: { equals: email, mode: 'insensitive' as const }, ...(user.domain ? { domain: user.domain } : {}) }] : [])] } });
  await deleteTeamInvitesLeafFirst(tx, { OR: [{ acceptedUserId: userId }, ...(email ? [{ email: { equals: email, mode: 'insensitive' as const }, team: { org: { ...(user.domain ? { domain: user.domain } : {}) } } }] : [])] });
  await tx.teamInvite.updateMany({ where: { invitedByUserId: userId }, data: { invitedByUserId: null, invitedByName: null, invitedByEmail: null } });
  await tx.teamInvite.updateMany({ where: { requestedByUserId: userId }, data: { requestedByUserId: null } });
  await tx.teamInviteLink.updateMany({ where: { createdByUserId: userId }, data: { createdByUserId: null, revokedAt: new Date() } });
  await tx.accessRequest.deleteMany({ where: { OR: [{ userId }, ...(email ? [{ email: { equals: email, mode: 'insensitive' as const }, team: { org: { ...(user.domain ? { domain: user.domain } : {}) } } }] : [])] } });
  await tx.accessRequest.updateMany({ where: { reviewedByUserId: userId }, data: { reviewedByUserId: null, reviewReason: null } });
  await tx.ban.deleteMany({ where: { OR: [{ type: 'USER', value: userId }, ...(email ? [{ type: 'EMAIL' as const, value: { equals: email, mode: 'insensitive' as const } }] : [])] } });
  if (email) {
    await tx.ban.updateMany({ where: { createdByEmail: { equals: email, mode: 'insensitive' } }, data: { createdByEmail: null } });
  }
  await scrubOperatorAttribution(tx, user, mode === 'ERASE_REFERENCE');
  if (!auditsAlreadyScrubbed) await scrubOperationalAudits(tx, user, mode === 'ERASE_REFERENCE');
  const protectedRows = await retainedEvidence(tx, 'USER', userId);
  await tx.user.update({ where: { id: userId }, data: {
    lifecycleStatus: 'DELETED', lifecycleChangedAt: new Date(), email: null, userKey: null, name: null,
    accountDeletionRequestedAt: null,
    passwordHash: null, twoFaEnabled: false, twoFaSecret: null, twoFaLastAcceptedCounter: null,
    avatarUrl: null, deeptestNessieInferenceAllowed: false,
    tokenVersion: { increment: 1 }, lifecycleReason: null, lifecycleInternalNote: null,
    lifecycleTemplateId: null, lifecycleTemplateRevision: null,
  } });
  if (mode === 'ERASE_REFERENCE') await eraseEnterprisePerson(userId, tx);
  else await retainEnterprisePerson(userId, tx);
  if (mode === 'ERASE_REFERENCE' && protectedRows.length === 0) await tx.user.delete({ where: { id: userId } });
}

export async function sweepDeletion(tx: PrismaClient, preview: DeletionPreview, eraseAccounts = true): Promise<void> {
  assertTeamDeletionScope(preview);
  if (preview.scope === 'USER') { if (eraseAccounts) await eraseOperationalIdentity(tx, preview.targetId, preview.mode); return; }
  const orgId = preview.organisationId;
  if (!orgId) throw new AppError('INTERNAL', 500, 'DELETION_SCOPE_MISSING');
  const deleteOrg = preview.effectiveScope === 'ORGANISATION';
  const teamIds = preview.teamIds;
  const teamWhere = { teamId: { in: teamIds } };
  await deleteTeamInvitesLeafFirst(tx, teamWhere);
  await tx.teamInviteLink.deleteMany({ where: teamWhere });
  await tx.accessRequest.deleteMany({ where: teamWhere });
  await tx.teamAvatar.deleteMany({ where: teamWhere });
  await tx.ban.deleteMany({ where: teamWhere });
  await tx.billingServiceAccess.deleteMany({ where: teamWhere });
  // Eligibility is frozen by the exclusive product lock plus canonical user locks at execution.
  const eligibility = await Promise.all(preview.candidates.filter(c => c.eligible).map(c => c.id).sort()
    .map(userId => orphanEligibility(tx, userId, orgId, teamIds, deleteOrg, true)));
  if (eligibility.some(c => !c.eligible)) throw new AppError('BAD_REQUEST', 409, 'DELETION_CANDIDATE_DEPENDENCY_CHANGED');
  await tx.teamMember.deleteMany({ where: teamWhere });
  await tx.debugLoginGrant.deleteMany({ where: teamWhere });
  await tx.authorizationCode.deleteMany({ where: teamWhere });
  await tx.refreshToken.deleteMany({ where: teamWhere });
  if (!deleteOrg) {
    // The default workspace remains unique even when its old row is retained as evidence.
    await tx.team.updateMany({ where: { id: { in: teamIds }, lifecycleStatus: { not: 'DELETED' } }, data: { isDefault: false } });
    const replacement = await tx.team.findFirst({ where: { orgId, id: { notIn: teamIds }, lifecycleStatus: { in: ['ACTIVE', 'DISABLED'] } }, orderBy: { id: 'asc' } });
    if (replacement && !await tx.team.count({ where: { orgId, isDefault: true, id: { notIn: teamIds } } })) await tx.team.update({ where: { id: replacement.id }, data: { isDefault: true } });
    for (const candidate of eligibility.filter(c => c.eligible)) await tx.orgMember.deleteMany({ where: { orgId, userId: candidate.id } });
  }
  if (deleteOrg) {
    await tx.orgMember.deleteMany({ where: { orgId } });
    await tx.group.deleteMany({ where: { orgId } });
    await tx.ban.deleteMany({ where: { orgId } });
    await tx.app.deleteMany({ where: { orgId } });
    await tx.orgAuditLog.deleteMany({ where: { orgId } });
    await tx.organisation.update({ where: { id: orgId }, data: { ownerId: null } });
  }
  for (const teamId of teamIds) {
    if ((await tx.team.findUnique({ where: { id: teamId }, select: { lifecycleStatus: true } }))?.lifecycleStatus === 'DELETED') continue;
    const retained = await retainedEvidence(tx, 'TEAM', teamId);
    if (!retained.length) await tx.team.delete({ where: { id: teamId } });
    else await tx.team.update({ where: { id: teamId }, data: { lifecycleStatus: 'DELETED', name: `Deleted team ${teamId}`, slug: `deleted-${teamId}`, groupId: null, description: null, iconUrl: null, allowedEmails: [], allowedEmailDomains: [], lifecycleReason: null, lifecycleInternalNote: null, lifecycleTemplateId: null, lifecycleTemplateRevision: null } });
  }
  if (deleteOrg) {
    const retained = await retainedEvidence(tx, 'ORGANISATION', orgId);
    if (!retained.length && !await tx.team.count({ where: { orgId } })) await tx.organisation.delete({ where: { id: orgId } });
    else await tx.organisation.update({ where: { id: orgId }, data: { lifecycleStatus: 'DELETED', name: 'Deleted organisation', slug: `deleted-${orgId}`, iconUrl: null, allowedEmails: [], allowedEmailDomains: [], lifecycleReason: null, lifecycleInternalNote: null, lifecycleTemplateId: null, lifecycleTemplateRevision: null } });
  }
  for (const candidate of eligibility) {
    if (eraseAccounts && candidate.eligible) await eraseOperationalIdentity(tx, candidate.id, preview.mode);
  }
}
