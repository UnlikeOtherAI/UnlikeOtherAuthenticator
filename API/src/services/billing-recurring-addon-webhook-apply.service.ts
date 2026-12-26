import { BillingRecurringAddonCheckoutStatus, Prisma } from '@prisma/client';
import type Stripe from 'stripe';

import { AppError } from '../utils/errors.js';
import type { StripeAccountContext } from './billing-stripe-client.service.js';
import { recurringAddonPeriod } from './billing-recurring-addon-stripe-binding.service.js';
import type { PreparedRecurringAddonWebhook } from './billing-recurring-addon-webhook.service.js';

function subscriptionMutable(remote: Stripe.Subscription) {
  const period = recurringAddonPeriod(remote);
  return {
    status: remote.status,
    cancelAtPeriodEnd: remote.cancel_at_period_end,
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
  };
}

type LocalAddonSubscription = Extract<
  PreparedRecurringAddonWebhook,
  { kind: 'subscription_sync' }
>['local'];

function deactivation(
  local: LocalAddonSubscription,
  status: string,
  eventAt: Date,
): Date | null {
  if (local.entitlementDeactivatedAt) {
    return local.entitlementDeactivatedAt;
  }
  if (!['canceled', 'incomplete_expired'].includes(status) || !local.entitlementActivatedAt) {
    return null;
  }
  // Keep deactivation chronologically >= activation when Stripe webhooks arrive slightly out of order.
  return eventAt.getTime() < local.entitlementActivatedAt.getTime()
    ? local.entitlementActivatedAt
    : eventAt;
}

async function lockLiveSubscription(
  tx: Prisma.TransactionClient,
  fallback: LocalAddonSubscription,
): Promise<LocalAddonSubscription> {
  if (typeof tx.$queryRaw !== 'function') {
    return fallback;
  }
  const rows = await tx.$queryRaw<
    Array<{
      status: string;
      initial_invoice_paid_at: Date | null;
      initial_invoice_id: string | null;
      entitlement_activated_at: Date | null;
      entitlement_deactivated_at: Date | null;
    }>
  >(Prisma.sql`
    SELECT status, initial_invoice_paid_at, initial_invoice_id,
           entitlement_activated_at, entitlement_deactivated_at
    FROM billing_recurring_addon_subscriptions
    WHERE id = ${fallback.id}
    FOR UPDATE`);
  const live = rows[0];
  if (!live) return fallback;
  return {
    ...fallback,
    status: live.status,
    initialInvoicePaidAt: live.initial_invoice_paid_at,
    initialInvoiceId: live.initial_invoice_id,
    entitlementActivatedAt: live.entitlement_activated_at,
    entitlementDeactivatedAt: live.entitlement_deactivated_at,
  };
}

export async function applyRecurringAddonWebhook(
  tx: Prisma.TransactionClient,
  prepared: PreparedRecurringAddonWebhook,
  webhookEventId: string,
  account: StripeAccountContext,
): Promise<void> {
  if (prepared.kind === 'checkout_expired') {
    await tx.billingRecurringAddonCheckout.updateMany({
      where: {
        id: prepared.checkout.id,
        accountId: account.id,
        status: { in: ['CREATING', 'OPEN', 'NEEDS_REVIEW'] },
      },
      data: {
        stripeCheckoutSessionId: prepared.session.id,
        status: BillingRecurringAddonCheckoutStatus.EXPIRED,
        expiresAt: new Date(prepared.session.expires_at * 1000),
      },
    });
    return;
  }
  if (prepared.kind === 'checkout_completed') {
    if (prepared.checkout.status === BillingRecurringAddonCheckoutStatus.COMPLETE) {
      if (
        prepared.checkout.stripeCheckoutSessionId !== prepared.session.id ||
        prepared.checkout.stripeSubscriptionId !== prepared.subscription.id
      ) {
        throw new AppError('INTERNAL', 503, 'STRIPE_RECURRING_ADDON_CHECKOUT_REBIND_FORBIDDEN');
      }
      return;
    }
    await tx.billingRecurringAddonCheckout.update({
      where: { id: prepared.checkout.id },
      data: {
        stripeCheckoutSessionId: prepared.session.id,
        stripeSubscriptionId: prepared.subscription.id,
        completionWebhookEventId: webhookEventId,
        status: BillingRecurringAddonCheckoutStatus.COMPLETE,
        expiresAt: new Date(prepared.session.expires_at * 1000),
        completedAt: prepared.eventAt,
      },
    });
    const period = recurringAddonPeriod(prepared.subscription);
    await tx.billingRecurringAddonSubscription.create({
      data: {
        accountId: prepared.checkout.accountId,
        checkoutId: prepared.checkout.id,
        customerId: prepared.checkout.customerId,
        catalogId: prepared.checkout.catalogId,
        serviceId: prepared.checkout.serviceId,
        offerId: prepared.checkout.offerId,
        offerKey: prepared.checkout.offerKey,
        orgId: prepared.checkout.orgId,
        teamId: prepared.checkout.teamId,
        subscribingUserId: prepared.checkout.subscribingUserId,
        scope: prepared.checkout.scope,
        scopeKey: prepared.checkout.scopeKey,
        stripeSubscriptionId: prepared.subscription.id,
        stripeItemId: prepared.item.id,
        status: prepared.subscription.status,
        cancelAtPeriodEnd: prepared.subscription.cancel_at_period_end,
        currentPeriodStart: period.start,
        currentPeriodEnd: period.end,
        livemode: account.livemode,
      },
    });
    return;
  }
  const live = await lockLiveSubscription(tx, prepared.local);
  const status = prepared.remote?.status ?? 'canceled';
  const mutable = prepared.remote
    ? subscriptionMutable(prepared.remote)
    : { status, cancelAtPeriodEnd: true };
  if (prepared.kind === 'invoice_paid') {
    if (live.initialInvoicePaidAt) {
      if (live.initialInvoiceId !== prepared.invoice.id) {
        throw new AppError('INTERNAL', 503, 'STRIPE_RECURRING_ADDON_ACTIVATION_REBIND_FORBIDDEN');
      }
      return;
    }
    if (['canceled', 'incomplete_expired'].includes(live.status) || live.entitlementDeactivatedAt) {
      return;
    }
    // Pass the newly activated timestamp into `deactivation` so an already-canceled remote
    // subscription also records `entitlementDeactivatedAt`, and guard against concurrent
    // cancellation committed between prepare and apply.
    const activatedLocal = { ...live, entitlementActivatedAt: prepared.eventAt };
    await tx.billingRecurringAddonSubscription.updateMany({
      where: {
        id: live.id,
        initialInvoicePaidAt: null,
        status: { notIn: ['canceled', 'incomplete_expired'] },
        entitlementDeactivatedAt: null,
      },
      data: {
        ...subscriptionMutable(prepared.remote),
        initialInvoicePaidAt: prepared.eventAt,
        initialInvoiceId: prepared.invoice.id,
        activationWebhookEventId: webhookEventId,
        entitlementActivatedAt: prepared.eventAt,
        entitlementDeactivatedAt: deactivation(
          activatedLocal,
          prepared.remote.status,
          prepared.eventAt,
        ),
      },
    });
    return;
  }
  if (prepared.kind === 'invoice_renewal') {
    if (
      ['canceled', 'incomplete_expired'].includes(live.status) ||
      live.entitlementDeactivatedAt
    ) {
      return;
    }
    // Preparation happens before the transaction. A cancellation committed in
    // between must remain terminal instead of failing against the DB guard.
    await tx.billingRecurringAddonSubscription.updateMany({
      where: {
        id: live.id,
        status: { notIn: ['canceled', 'incomplete_expired'] },
        entitlementDeactivatedAt: null,
      },
      data: {
        ...subscriptionMutable(prepared.remote),
        entitlementDeactivatedAt: deactivation(
          live,
          prepared.remote.status,
          prepared.eventAt,
        ),
      },
    });
    return;
  }
  if (
    ['canceled', 'incomplete_expired'].includes(live.status) ||
    live.entitlementDeactivatedAt
  ) {
    return;
  }
  await tx.billingRecurringAddonSubscription.updateMany({
    where: {
      id: live.id,
      status: { notIn: ['canceled', 'incomplete_expired'] },
      entitlementDeactivatedAt: null,
    },
    data: {
      ...mutable,
      entitlementDeactivatedAt: deactivation(live, status, prepared.eventAt),
    },
  });
}
