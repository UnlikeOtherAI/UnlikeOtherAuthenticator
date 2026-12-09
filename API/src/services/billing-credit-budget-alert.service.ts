import type { Prisma, PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import {
  type DirectoryWebhookTarget, parseDirectoryWebhookTargets, signDirectoryWebhook,
} from './directory-webhook.service.js';

export type BudgetAlertLevel = 'threshold' | 'limit';

/** A warn policy whose usage crossed a level during one admitted dispatch. */
export type BudgetAlertCrossing = {
  level: BudgetAlertLevel;
  policy: { id: string; version: number; product: string; scopeType: string; scopeId: string;
    period: string; limitMicrocredits: bigint; warnThresholdPercent: number;
    ownerUserId: string | null; updatedByUserId: string | null };
  windowStart: Date; windowEnd: Date | null; usedMicrocredits: bigint;
};

type AlertRow = Prisma.BillingCreditBudgetAlertGetPayload<object>;

/** Which levels a warn policy has crossed. Crossing is judged on a lower bound
 * of usage, so an alert is never raised on a guess. */
export function crossedBudgetLevels(used: bigint, limit: bigint,
  thresholdPercent: number): BudgetAlertLevel[] {
  if (used <= 0n) return [];
  const levels: BudgetAlertLevel[] = [];
  if (thresholdPercent > 0 && thresholdPercent < 100
    && used * 100n >= limit * BigInt(thresholdPercent)) levels.push('threshold');
  if (used >= limit) levels.push('limit');
  return levels;
}

/** Records each crossing once per policy version, window and level, in the same
 * transaction as the dispatch that caused it. A later dispatch in the same
 * window never repeats an alert; an edited policy or a new window can. */
export async function enqueueBudgetAlerts(tx: Prisma.TransactionClient, input: {
  orgId: string; teamId: string; dispatchId: string; crossings: BudgetAlertCrossing[];
}) {
  if (!input.crossings.length) return;
  const org = await tx.organisation.findUnique({ where: { id: input.orgId },
    select: { domain: true } });
  if (!org) return;
  await tx.billingCreditBudgetAlert.createMany({ skipDuplicates: true,
    data: input.crossings.map((crossing) => ({
      policyId: crossing.policy.id, policyVersion: crossing.policy.version,
      windowStart: crossing.windowStart, windowEnd: crossing.windowEnd,
      level: crossing.level, domain: org.domain, product: crossing.policy.product,
      orgId: input.orgId, teamId: input.teamId, dispatchId: input.dispatchId,
      scopeType: crossing.policy.scopeType, scopeId: crossing.policy.scopeId,
      period: crossing.policy.period,
      limitMicrocredits: crossing.policy.limitMicrocredits,
      warnThresholdPercent: crossing.policy.warnThresholdPercent,
      usedMicrocredits: crossing.usedMicrocredits,
      ownerUserId: crossing.policy.ownerUserId,
      setByUserId: crossing.policy.updatedByUserId,
    })) });
}

function credits(value: bigint): string {
  const whole = value / 1_000_000n;
  const part = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return part ? `${whole}.${part}` : whole.toString();
}

export function budgetAlertBody(row: AlertRow): string {
  const percent = row.limitMicrocredits === 0n ? 100
    : Number(row.usedMicrocredits * 10_000n / row.limitMicrocredits) / 100;
  return JSON.stringify({
    id: row.id, type: 'billing.budget_alert', version: 1,
    occurredAt: row.createdAt.toISOString(), domain: row.domain,
    organizationId: row.orgId, teamId: row.teamId,
    alert: {
      level: row.level, policyId: row.policyId, policyVersion: row.policyVersion,
      product: row.product, scopeType: row.scopeType, scopeId: row.scopeId,
      period: row.period, windowStart: row.windowStart.toISOString(),
      windowEnd: row.windowEnd?.toISOString() ?? null,
      limitCredits: credits(row.limitMicrocredits),
      warnThresholdPercent: row.warnThresholdPercent,
      usedCredits: credits(row.usedMicrocredits), percentUsed: percent,
      ownerSub: row.ownerUserId, setBySub: row.setByUserId, dispatchId: row.dispatchId,
    },
  });
}

/** Budget alerts go to the product's existing signed receiver host, at the
 * sibling `/budget-alerts` path, with the directory secret and signature. */
export function budgetAlertEndpoint(target: DirectoryWebhookTarget): URL | null {
  const endpoint = new URL(target.url);
  if (!endpoint.pathname.endsWith('/directory-webhook')) return null;
  endpoint.pathname = endpoint.pathname.replace(/\/directory-webhook$/, '/budget-alerts');
  endpoint.search = '';
  return endpoint;
}

export async function deliverBudgetAlerts(input: {
  targets: DirectoryWebhookTarget[]; prisma?: PrismaClient; fetch?: typeof fetch;
}): Promise<number> {
  const targets = input.targets.filter((target) => budgetAlertEndpoint(target));
  if (!targets.length) return 0;
  const prisma = input.prisma ?? getAdminPrisma();
  const leased = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE billing_credit_budget_alerts
      SET lease_until = now() + interval '2 minutes', attempts = attempts + 1
    WHERE id IN (SELECT id FROM billing_credit_budget_alerts
      WHERE delivered_at IS NULL AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
        AND domain = ANY(${targets.map((target) => target.domain)})
      ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 20)
    RETURNING id`;
  const rows = leased.length ? await prisma.billingCreditBudgetAlert.findMany({
    where: { id: { in: leased.map((row) => row.id) } }, orderBy: { createdAt: 'asc' },
  }) : [];
  let delivered = 0;
  for (const row of rows) {
    const target = targets.find((candidate) => candidate.domain === row.domain);
    const endpoint = target && budgetAlertEndpoint(target);
    if (!target || !endpoint) continue;
    const body = budgetAlertBody(row);
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const response = await (input.fetch ?? fetch)(endpoint, { method: 'POST', body,
        redirect: 'error', signal: AbortSignal.timeout(5_000), headers: {
          'content-type': 'application/json', 'x-uoa-timestamp': timestamp,
          'x-uoa-signature': signDirectoryWebhook(body, timestamp, target.secret),
        } });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Budget alert endpoint refused delivery');
      await prisma.billingCreditBudgetAlert.update({ where: { id: row.id },
        data: { deliveredAt: new Date(), leaseUntil: null } });
      delivered += 1;
    } catch {
      // Keep the same alert id until acknowledged so the product can deduplicate.
      await prisma.$executeRaw`UPDATE billing_credit_budget_alerts SET lease_until = NULL,
        next_attempt_at = now() + least(300, power(2, least(attempts, 8))) * interval '1 second'
        WHERE id = ${row.id}::uuid AND delivered_at IS NULL`;
    }
  }
  return delivered;
}

export function startBudgetAlertDelivery(input: {
  log: { error: (details: object, message: string) => void };
}): { stop: () => Promise<void> } {
  const targets = parseDirectoryWebhookTargets(getEnv().DIRECTORY_WEBHOOK_TARGETS_JSON);
  let running: Promise<void> | undefined;
  const run = () => {
    if (running || !targets.length) return;
    running = deliverBudgetAlerts({ targets }).then(() => undefined).catch((error: unknown) => {
      input.log.error({ error }, 'Budget alert delivery failed');
    }).finally(() => { running = undefined; });
  };
  run();
  const timer = setInterval(run, 2_000);
  timer.unref();
  return { stop: async () => { clearInterval(timer); await running; } };
}
