import { EntityLifecycleStatus, MembershipStatus, Prisma } from '@prisma/client';

import { AppError } from '../utils/errors.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import { isAuthenticationEpochMismatchError, lockAndAssertAuthenticationEpochShared } from
  './authentication-epoch.service.js';

export async function lockAndAssertPrepaidEpoch(input: {
  userId: string; identityDomain: string; tokenVersion: number;
}, tx: Prisma.TransactionClient): Promise<void> {
  try {
    await lockAndAssertAuthenticationEpochShared({ userId: input.userId,
      domain: input.identityDomain, credentialEpoch: input.tokenVersion }, { prisma: tx });
  } catch (error) {
    if (isAuthenticationEpochMismatchError(error)) {
      throw new AppError('FORBIDDEN', 403, 'PREPAID_SUBJECT_NOT_ENTITLED');
    }
    throw error;
  }
}

export async function assertActivePrepaidSubject(
  tx: Prisma.TransactionClient,
  input: { userId: string; organisationId: string; teamId: string },
  tokenVersion: number,
): Promise<void> {
  // Admission serializes against token-epoch and membership revocation writers.
  // Every reserve, including an idempotent replay, reacquires these row locks in
  // canonical order (users -> organisations -> org_members -> teams -> team_members)
  // while reading the exact columns needed for authority evaluation in one pass.
  const [user] = await tx.$queryRaw<Array<{
    id: string;
    lifecycleStatus: EntityLifecycleStatus;
    accountExpiresAt: Date | null;
    tokenVersion: number;
  }>>(Prisma.sql`SELECT id, lifecycle_status AS "lifecycleStatus",
    account_expires_at AS "accountExpiresAt", token_version AS "tokenVersion"
    FROM users WHERE id = ${input.userId} FOR SHARE`);
  const [org] = await tx.$queryRaw<Array<{
    id: string;
    lifecycleStatus: EntityLifecycleStatus;
    ownerId: string | null;
  }>>(Prisma.sql`SELECT id, lifecycle_status AS "lifecycleStatus", owner_id AS "ownerId"
    FROM organisations WHERE id = ${input.organisationId} FOR SHARE`);
  const [orgMember] = await tx.$queryRaw<Array<{
    id: string;
    status: MembershipStatus;
    role: string;
  }>>(Prisma.sql`SELECT id, status, role FROM org_members
    WHERE org_id = ${input.organisationId} AND user_id = ${input.userId} FOR SHARE`);
  const [team] = await tx.$queryRaw<Array<{
    id: string;
    orgId: string;
    lifecycleStatus: EntityLifecycleStatus;
  }>>(Prisma.sql`SELECT id, org_id AS "orgId", lifecycle_status AS "lifecycleStatus"
    FROM teams WHERE id = ${input.teamId} FOR SHARE`);
  const [teamMember] = await tx.$queryRaw<Array<{
    id: string;
    status: MembershipStatus;
  }>>(Prisma.sql`SELECT id, status FROM team_members
    WHERE team_id = ${input.teamId} AND user_id = ${input.userId} FOR SHARE`);

  const hasTeamAuthority =
    team?.orgId === input.organisationId &&
    team.lifecycleStatus === EntityLifecycleStatus.ACTIVE &&
    org?.lifecycleStatus === EntityLifecycleStatus.ACTIVE &&
    (teamMember?.status === MembershipStatus.ACTIVE ||
      org.ownerId === input.userId ||
      orgMember?.role === 'owner' ||
      orgMember?.role === 'admin');

  if (!user || !isActiveUser(user) || user.tokenVersion !== tokenVersion ||
    orgMember?.status !== MembershipStatus.ACTIVE || !hasTeamAuthority) {
    throw new AppError('FORBIDDEN', 403, 'PREPAID_SUBJECT_NOT_ENTITLED');
  }
}
