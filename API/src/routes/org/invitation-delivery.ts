import type { Prisma } from '@prisma/client';
import type { FastifyRequest } from 'fastify';

import { asPrismaClient } from '../../db/tenant-context.js';
import { collectInvitationPayment, invitationFundingRequest } from '../../services/billing-invitation-seat.service.js';
import { resolveInviterName, type InviterLabelRow } from '../../services/invite-inviter-label.service.js';
import type {
  InviteDeliveryContext,
  InviteDeliveryQueue,
  InvitePrisma,
} from '../../services/team-invite.service.base.js';

/** Retain the invitation and collection intent even when collection refuses or times out. */
export async function withInvitationDelivery<T>(request: FastifyRequest,
  prepare: (tx: Prisma.TransactionClient, afterCommit: InviteDeliveryQueue) => Promise<T>,
  authorize: (tx: Prisma.TransactionClient, inviteId: string) => Promise<void>): Promise<T> {
  const deliveries: Array<{
    inviteId: string;
    deliver: (prisma: InvitePrisma, context?: InviteDeliveryContext) => Promise<void>;
    inviter?: InviterLabelRow;
  }> = [];
  const result = await request.withTenantTx(tx => prepare(tx, (inviteId, deliver, inviter) => {
    deliveries.push({ inviteId, deliver, inviter });
  }));
  const resolvedInviters = new Map<string, string | null>();
  for (const { inviteId, deliver, inviter } of deliveries) {
    const funding = await request.withTenantTx(async tx => {
      await authorize(tx, inviteId);
      return invitationFundingRequest(asPrismaClient(tx), inviteId);
    });
    await collectInvitationPayment(funding);
    // Resolve the inviter display label outside `withTenantTx` (zero locks held, §10.16) so
    // `deliver(tx)` never touches the admin pool while holding the user epoch lock.
    let context: InviteDeliveryContext | undefined;
    if (inviter) {
      const cacheKey = `${inviter.invitedByName ?? ''}\0${inviter.invitedByUserId ?? ''}`;
      let inviterName = resolvedInviters.get(cacheKey);
      if (inviterName === undefined && !resolvedInviters.has(cacheKey)) {
        inviterName = await resolveInviterName(inviter, { prisma: request.adminDb });
        resolvedInviters.set(cacheKey, inviterName);
      }
      context = { inviterName: inviterName ?? null };
    }
    await request.withTenantTx(async tx => {
      await authorize(tx, inviteId);
      await deliver(asPrismaClient(tx), context);
    });
  }
  return result;
}
