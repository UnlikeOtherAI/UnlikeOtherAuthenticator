import type { PrismaClient } from '@prisma/client';
import { AppError } from '../utils/errors.js';
import { activeAuthorityUserWhere } from './organisation-team-authority.service.js';
import { assertProductParticipation } from './product-participation.service.js';

/** Current same-team routing candidates; callers must never treat this as authentication. */
export async function resolveTelephoneMatch(
  tx: PrismaClient,
  scope: { organisation_id: string; team_id: string },
  number: string,
  issuerDomain?: string,
) {
  const rows = await tx.userTelephone.findMany({ where: { OR: [{ number }, { pendingNumber: number }],
    user: { ...activeAuthorityUserWhere(), orgMembers: { some: { orgId: scope.organisation_id, status: 'ACTIVE',
      org: { lifecycleStatus: 'ACTIVE' } } }, teamMembers: { some: { teamId: scope.team_id, status: 'ACTIVE',
      team: { orgId: scope.organisation_id, lifecycleStatus: 'ACTIVE' } } } } },
    select: { userId: true, number: true, verifiedAt: true, user: { select: { tokenVersion: true } } }, take: 5 });
  const phones: typeof rows = [];
  for (const row of rows) {
    if (issuerDomain) {
      try {
        await assertProductParticipation(tx, row.userId, issuerDomain);
      } catch (error) {
        if (error instanceof AppError && error.message === 'PRODUCT_ACCOUNT_DELETED') continue;
        throw error;
      }
    }
    phones.push(row);
    if (phones.length > 1) return { state: 'ambiguous' as const };
  }
  const phone = phones[0];
  if (!phone) return { state: 'no_match' as const };
  if (phone.number !== number || !phone.verifiedAt) return { state: 'pending' as const };
  return { state: 'verified' as const, subject: phone.userId, verifiedAt: phone.verifiedAt,
    tokenVersion: phone.user.tokenVersion };
}
