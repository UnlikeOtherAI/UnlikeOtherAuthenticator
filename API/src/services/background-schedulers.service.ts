import type { FastifyInstance } from 'fastify';

import type { getEnv } from '../config/env.js';
import { startAddonInvoiceRecoveryScheduler } from './billing-addon-invoice-recovery-scheduler.service.js';
import { startBillingCycleCloseScheduler } from './billing-cycle-close-scheduler.service.js';
import { startManualCycleReconciliationScheduler } from './billing-cycle-manual-reconciliation-scheduler.service.js';
import { startCreditSettlementScheduler } from './billing-credit-settlement-scheduler.service.js';
import { startSeatTransitionScheduler } from './billing-seat-transition-scheduler.service.js';
import { startDirectoryWebhookDelivery } from './directory-webhook.service.js';
import { startEnterpriseMaintenance } from './enterprise-maintenance.service.js';
import { sweepExpiredClaims } from './integration-claim.service.js';
import { startMachineEventDelivery } from './machine-delivery.service.js';
import { pruneMachineBrowsers } from './machine-retention.service.js';
import { startEnterpriseRevocationDelivery } from './org-sso-delivery.service.js';
import { pruneEnterpriseRevocations } from './org-sso-revocation.service.js';
import { startProductDeletionNotices } from './product-erasure-notification.service.js';
import { pruneExpiredSecurityData } from './retention-pruning.service.js';
import { startTeamArchiveReconciliation } from './team-archive-reconciliation.service.js';

type StopFn = () => void | Promise<void>;

/**
 * Starts all production background workers with staggered initial delays so cold
 * boot never saturates the 2-connection admin PostgreSQL pool, and registers a
 * single `onClose` hook to stop every worker cleanly.
 *
 * Loaded dynamically from `app.ts` only when `DATABASE_URL` is configured and
 * `NODE_ENV !== 'test'` so stateless/test boots do not import scheduler graphs.
 */
export async function startBackgroundSchedulers(
  app: FastifyInstance,
  env: ReturnType<typeof getEnv>,
): Promise<void> {
  let closed = false;
  const stops: StopFn[] = [];
  const pendingTimers = new Set<NodeJS.Timeout>();

  const scheduleStart = (delayMs: number, start: () => Promise<StopFn> | StopFn): void => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (closed) return;
      void Promise.resolve(start()).then(
        (stop) => {
          if (closed) {
            void stop();
          } else {
            stops.push(stop);
          }
        },
        (err: unknown) => {
          app.log.error({ err }, 'failed to start background scheduler');
        },
      );
    }, delayMs);
    timer.unref();
    pendingTimers.add(timer);
  };

  // Run periodic retention/claim/revocation pruning sequentially (never saturating
  // the 2-connection admin pool) on a staggered boot + 6-hour cadence.
  const runMaintenanceSweep = async (): Promise<void> => {
    try {
      await pruneExpiredSecurityData();
      await pruneMachineBrowsers();
    } catch (err) {
      app.log.error({ err }, 'failed to prune expired security data');
    }
    if (closed) return;
    try {
      await sweepExpiredClaims();
    } catch (err) {
      app.log.error({ err }, 'failed to sweep expired integration claim tokens');
    }
    if (closed) return;
    await pruneEnterpriseRevocations().catch(() =>
      app.log.error({ code: 'ENTERPRISE_RETENTION_UNAVAILABLE' }, 'enterprise retention unavailable'),
    );
  };

  let pruneRunning: Promise<void> | undefined;
  const triggerPrune = (): void => {
    if (closed || pruneRunning) return;
    pruneRunning = runMaintenanceSweep().finally(() => {
      pruneRunning = undefined;
    });
  };
  const initialPruneTimer = setTimeout(triggerPrune, 15_000);
  initialPruneTimer.unref();
  pendingTimers.add(initialPruneTimer);

  const pruneInterval = setInterval(triggerPrune, 6 * 60 * 60 * 1000);
  pruneInterval.unref();
  stops.push(async () => {
    clearInterval(pruneInterval);
    await pruneRunning;
  });

  // High-priority event & revocation deliveries (staggered over 1–5s).
  const directoryWebhooks = startDirectoryWebhookDelivery({ log: app.log, initialDelayMs: 1_000 });
  stops.push(() => directoryWebhooks.stop());

  const machineDelivery = startMachineEventDelivery(app.log, { initialDelayMs: 2_500 });
  stops.push(() => machineDelivery.stop());

  const enterpriseDelivery = startEnterpriseRevocationDelivery(app.log, { initialDelayMs: 4_000 });
  stops.push(() => enterpriseDelivery.stop());

  // Medium-cadence reconciliation & notices (staggered over 7–13s).
  const teamArchives = startTeamArchiveReconciliation({ log: app.log, initialDelayMs: 7_000 });
  stops.push(() => teamArchives.stop());

  const manualCycleScheduler = startManualCycleReconciliationScheduler({
    log: app.log,
    initialDelayMs: 9_500,
  });
  stops.push(() => manualCycleScheduler.stop());

  const deletionNotices = startProductDeletionNotices(app.log, { initialDelayMs: 12_000 });
  stops.push(() => deletionNotices.stop());

  // Low-frequency maintenance & billing catch-up workers (staggered over 18–40s).
  const enterpriseMaintenance = startEnterpriseMaintenance(app.log, { initialDelayMs: 18_000 });
  stops.push(() => enterpriseMaintenance.stop());

  scheduleStart(22_000, () => {
    const addonInvoices = startAddonInvoiceRecoveryScheduler({ log: app.log });
    return () => addonInvoices.stop();
  });

  scheduleStart(26_000, () => {
    const creditSettlementScheduler = startCreditSettlementScheduler({ log: app.log });
    return () => creditSettlementScheduler.stop();
  });

  scheduleStart(30_000, () => {
    const seatTransitionScheduler = startSeatTransitionScheduler({ log: app.log });
    return () => seatTransitionScheduler.stop();
  });

  scheduleStart(34_000, () => {
    const closedCycleScheduler = startBillingCycleCloseScheduler({ log: app.log });
    return () => closedCycleScheduler.stop();
  });

  if (env.STRIPE_BILLING_ENABLED) {
    scheduleStart(20_000, async () => {
      const { startStripeBillingScheduler } = await import('./billing-stripe-scheduler.service.js');
      const stripeBillingScheduler = startStripeBillingScheduler({ log: app.log });
      return () => stripeBillingScheduler.stop();
    });
  }

  if (env.BILLING_SMS_POLICY_AUTORENEW_ENABLED) {
    scheduleStart(38_000, async () => {
      const { startSmsPolicyRenewalScheduler } = await import(
        './billing-sms-policy-renewal-scheduler.service.js'
      );
      const smsPolicyRenewalScheduler = startSmsPolicyRenewalScheduler({ log: app.log });
      return () => smsPolicyRenewalScheduler.stop();
    });
  }

  app.addHook('onClose', async () => {
    closed = true;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    await Promise.all(stops.map((stop) => Promise.resolve(stop())));
  });
}
