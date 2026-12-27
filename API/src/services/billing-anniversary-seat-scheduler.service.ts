import type { PrismaClient } from '@prisma/client';
import type Stripe from 'stripe';

import { getAdminPrisma } from '../db/prisma.js';
import { createAdaptiveScheduler } from '../utils/adaptive-scheduler.js';
import type { StripeInvoiceCashClient } from './billing-stripe-payment-evidence.service.js';
import { collectAnniversarySeat } from './billing-anniversary-seat-collection.service.js';
import {
  requireStripeBillingEnabled,
  resolveStripeAccountContext,
  type StripeAccountContext,
} from './billing-stripe-client.service.js';

type Provider = StripeInvoiceCashClient & Pick<Stripe, 'accounts' | 'subscriptions' | 'events' | 'customers'>;

async function processAnniversarySeatAccount(params: {
  prisma: PrismaClient;
  client: Provider;
  account: StripeAccountContext;
  now: Date;
  inviteId?: string;
}): Promise<number> {
  const { prisma, client, account, now, inviteId } = params;
  let processed = 0;
  for (; processed < 25; processed++) {
    // Commit the attempt start and lease before contacting Stripe. A restarted process uses the
    // same operation key. The first unfinished transition blocks later ones for that subscription.
    const [claim] = await prisma.$queryRaw<Array<{ id: bigint }>>`
      WITH candidate AS (
        SELECT c.id FROM billing_automatic_seat_changes c
        JOIN billing_seat_subscriptions s ON s.id=c.seat_subscription_id
        JOIN billing_stripe_subscriptions b ON b.id=s.stripe_subscription_id
        WHERE b.account_id=${account.id} AND b.livemode=${account.livemode}
          AND b.initial_seat_invoice_id IS NOT NULL
          AND c.completed_at IS NULL AND c.next_attempt_at <= ${now}
          AND (${inviteId ?? null}::text IS NULL OR c.invite_id=${inviteId ?? null})
          AND NOT EXISTS (SELECT 1 FROM billing_automatic_seat_changes prior
            WHERE prior.seat_subscription_id=c.seat_subscription_id AND prior.id<c.id AND prior.completed_at IS NULL)
        ORDER BY c.next_attempt_at,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED
      ) UPDATE billing_automatic_seat_changes c SET
        first_attempt_at=COALESCE(c.first_attempt_at,${now}),next_attempt_at=${new Date(now.getTime() + 300_000)}
        FROM candidate WHERE candidate.id=c.id
          AND set_config('uoa.invite_restore_aware','yes',true)='yes' RETURNING c.id`;
    if (!claim) break;
    const row = await prisma.billingAutomaticSeatChange.findUniqueOrThrow({ where: { id: claim.id },
      include: { seatSubscription: { include: { stripeSubscription: { include: { customer: true } } } } } });
    const sub = row.seatSubscription.stripeSubscription;
    const price = await prisma.billingStripeTariffPrice.findUnique({ where: {
      accountId_tariffId: { accountId: account.id, tariffId: row.seatSubscription.tariffId },
    }, select: { stripeMonthlyPriceId: true } });
    if (!row.firstAttemptAt || !sub?.stripeMonthlyItemId || !sub.customer.stripeCustomerId || !price?.stripeMonthlyPriceId) {
      throw new Error('STRIPE_SEAT_SOURCE_UNBOUND');
    }
    const where = { id: row.id, attemptVersion: row.attemptVersion, nextAttemptAt: row.nextAttemptAt, completedAt: null };
    try {
      const result = await collectAnniversarySeat({ ...row, firstAttemptAt: row.firstAttemptAt,
        account: account.stripeAccountId, livemode: account.livemode, checkoutId: sub.checkoutId,
        subscriptionId: sub.stripeSubscriptionId, customerId: sub.customer.stripeCustomerId,
        itemId: sub.stripeMonthlyItemId, priceId: price.stripeMonthlyPriceId, unitAmount: row.seatSubscription.unitAmountMinor,
        currency: row.seatSubscription.currency }, client, now);
      switch (result.status) {
        case 'complete':
          await prisma.billingAutomaticSeatChange.updateMany({ where, data: {
            completedAt: now, stripeInvoiceId: result.invoice, failureCode: null } });
          break;
        case 'retry-void':
          await prisma.billingAutomaticSeatChange.updateMany({ where, data: {
            firstAttemptAt: null, attemptVersion: { increment: 1 }, stripeInvoiceId: null,
            failureCode: 'PREVIOUS_INVOICE_VOID', nextAttemptAt: new Date(now.getTime() + 60_000) } });
          break;
        default:
          await prisma.billingAutomaticSeatChange.updateMany({ where, data: {
            ...(result.status === 'pending' ? { stripeInvoiceId: result.invoice } : {}),
            failureCode: result.reason, nextAttemptAt: new Date(now.getTime() + 60_000) } });
      }
    } catch {
      await prisma.billingAutomaticSeatChange.updateMany({ where, data: {
        failureCode: 'PROVIDER_RETRY', nextAttemptAt: new Date(now.getTime() + 30_000) } });
    }
  }
  return processed;
}

export async function runAnniversarySeatCycle(deps?: {
  prisma?: PrismaClient; stripe?: Provider; livemode?: boolean; now?: () => Date; inviteId?: string;
  log?: { error: (details: object, message: string) => void };
}) {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const now = deps?.now?.() ?? new Date();
  if (!deps?.inviteId) await prisma.$queryRaw`SELECT billing_expire_invitation_seats(25)`;
  if (deps?.stripe) {
    const due = await prisma.billingAutomaticSeatChange.findFirst({ where: {
      completedAt: null, nextAttemptAt: { lte: now },
      ...(deps.inviteId ? { inviteId: deps.inviteId } : {}),
    }, select: { id: true } });
    if (!due) return 0;
    if (deps.livemode === undefined) throw new Error('STRIPE_SEAT_MODE_REQUIRED');
    const account = await resolveStripeAccountContext(deps.stripe, deps.livemode, prisma);
    return processAnniversarySeatAccount({ prisma, client: deps.stripe, account, now, inviteId: deps.inviteId });
  }
  if (deps?.inviteId) {
    const due = await prisma.billingAutomaticSeatChange.findFirst({
      where: { completedAt: null, nextAttemptAt: { lte: now }, inviteId: deps.inviteId },
      include: { seatSubscription: { include: { stripeSubscription: { include: { account: true } } } } },
    });
    const storedSub = due?.seatSubscription.stripeSubscription;
    const storedAccount = storedSub?.account;
    if (!due || !storedAccount || !storedSub?.initialSeatInvoiceId) return 0;
    const runtime = requireStripeBillingEnabled(storedAccount);
    const verified = await resolveStripeAccountContext(runtime.client, runtime.livemode, prisma);
    if (verified.id !== storedAccount.id) throw new Error('BILLING_STRIPE_ACCOUNT_MISMATCH');
    return processAnniversarySeatAccount({
      prisma, client: runtime.client, account: verified, now, inviteId: deps.inviteId,
    });
  }
  const dueAccounts = await prisma.$queryRaw<Array<{ account_id: string }>>`
    SELECT DISTINCT b.account_id FROM billing_automatic_seat_changes c
    JOIN billing_seat_subscriptions s ON s.id=c.seat_subscription_id
    JOIN billing_stripe_subscriptions b ON b.id=s.stripe_subscription_id
    WHERE b.initial_seat_invoice_id IS NOT NULL
      AND c.completed_at IS NULL AND c.next_attempt_at <= ${now}`;
  if (dueAccounts.length === 0) return 0;
  const accounts = await prisma.billingStripeAccount.findMany({
    where: { id: { in: dueAccounts.map((row) => row.account_id) } },
    orderBy: { id: 'asc' },
  });
  let totalProcessed = 0;
  for (const captured of accounts) {
    try {
      const runtime = requireStripeBillingEnabled(captured);
      const verified = await resolveStripeAccountContext(runtime.client, runtime.livemode, prisma);
      if (verified.id !== captured.id) {
        deps?.log?.error({ accountId: captured.id }, 'Automatic seat collection Stripe account mismatch');
        continue;
      }
      totalProcessed += await processAnniversarySeatAccount({ prisma, client: runtime.client, account: verified, now });
    } catch {
      deps?.log?.error({ accountId: captured.id }, 'Automatic seat collection failed for Stripe account');
    }
  }
  return totalProcessed;
}

export function startAnniversarySeatScheduler(params: {
  log: { error: (details: object, message: string) => void };
  runCycle?: typeof runAnniversarySeatCycle;
  initialDelayMs?: number;
}) {
  const scheduler = createAdaptiveScheduler({
    minIntervalMs: 5_000,
    maxIntervalMs: 60_000,
    initialDelayMs: params.initialDelayMs,
    run: async () => (await (params.runCycle ?? runAnniversarySeatCycle)({ log: params.log })) > 0,
    onError: () => {
      params.log.error({}, 'Automatic seat collection cycle failed');
    },
  });
  return { stop: () => { void scheduler.stop(); } };
}
