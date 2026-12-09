import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { SignJWT } from 'jose';
import { expect, it } from 'vitest';

import { releaseBudgetDispatch, reserveBudgetDispatch } from '../../src/services/billing-credit-budget-dispatch.service.js';
import { listCreditBudgets, putCreditBudget } from
  '../../src/services/billing-credit-budget-management.service.js';
import { budgetAlertBody, deliverBudgetAlerts } from
  '../../src/services/billing-credit-budget-alert.service.js';
import { reservePrepaidDispatch } from '../../src/services/billing-prepaid-reservation.service.js';
import { signDirectoryWebhook } from '../../src/services/directory-webhook.service.js';

import { actorCredential, admissionInput, delegation, ids, issuer, prisma, secret,
  signedCurrentBudgetProof, signingKey } from './billing-prepaid-reservation.suite-fixture.js';

const member = 'usr_prepaid_warn_member';

async function auth(subject: string) {
  return { credential: actorCredential,
    actorToken: await new SignJWT({ product: 'deepwater', organisation_id: ids.org,
      team_id: ids.team, tv: 0 })
      .setProtectedHeader({ alg: 'RS256', kid: 'prepaid-test-key', typ: 'uoa-actor+jwt' })
      .setIssuer(issuer).setAudience(`${issuer}/billing/v1/credit-budgets`).setSubject(subject)
      .setJti(`budget-${crypto.randomUUID()}`).setIssuedAt()
      .setExpirationTime('45s').sign(signingKey),
    request: { product: 'deepwater', organisationId: ids.org, teamId: ids.team, userId: subject } };
}

async function withMember(run: () => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`INSERT INTO users (id, email, user_key, name)
      VALUES (${member}, 'warn-member@example.com', 'warn-member@example.com', 'Warn Member')`);
    await tx.$executeRaw(Prisma.sql`INSERT INTO org_members (id, org_id, user_id, domain, role, updated_at)
      VALUES ('org-member-warn', ${ids.org}, ${member}, 'prepaid.example.com', 'member', CURRENT_TIMESTAMP)`);
    await tx.$executeRaw(Prisma.sql`INSERT INTO team_members (id, team_id, user_id, team_role, updated_at)
      VALUES ('team-member-warn', ${ids.team}, ${member}, 'member', CURRENT_TIMESTAMP)`);
  });
  try { await run(); } finally {
    await prisma.$executeRaw(Prisma.sql`DELETE FROM team_members WHERE user_id = ${member}`);
    await prisma.$executeRaw(Prisma.sql`DELETE FROM org_members WHERE user_id = ${member}`);
    await prisma.$executeRaw(Prisma.sql`DELETE FROM users WHERE id = ${member}`);
  }
}

const base = { product: 'deepwater', organization_id: ids.org, team_id: ids.team,
  warn_threshold_percent: 80, block_humans_when_over: false,
  degrade_model: null, degrade_provider: null };

export function registerCases4() {
  it('stores warn budgets for managers and lets a run owner set advice on their own run', async () => {
    const runs = ['run-warn-owner', 'run-warn-manager-enforce'];
    await prisma.billingCreditBudgetNativeScope.createMany({ data: runs.map((scopeId) => ({
      product: 'deepwater', orgId: ids.org, teamId: ids.team, scopeType: 'run', scopeId,
      sourceCreatedAt: new Date('2026-10-04T17:00:00.000Z'), ownerUserId: member,
      sourceActorJti: `jti-${scopeId}`,
    })) });
    try {
      await withMember(async () => {
        const team = { ...base, scope_type: 'team' as const, scope_id: ids.team,
          period: 'monthly' as const, mode: 'warn' as const, limit_credits: '5' };
        await expect(putCreditBudget(await auth(ids.user), { ...team, limit_credits: null },
          { prisma })).rejects.toThrow('BUDGET_LIMIT_REQUIRED');
        await expect(putCreditBudget(await auth(ids.user), { ...team, mode: 'degrade' },
          { prisma })).rejects.toThrow('BUDGET_MODE_UNSUPPORTED');
        await expect(putCreditBudget(await auth(member), team, { prisma }))
          .rejects.toThrow('BUDGET_MANAGER_REQUIRED');
        const policy = await putCreditBudget(await auth(ids.user), team, { prisma });
        expect(policy).toMatchObject({ mode: 'warn', limit_credits: '5' });
        expect((await prisma.billingCreditBudgetPolicy.findUniqueOrThrow({
          where: { id: policy.policy_id } })).updatedByUserId).toBe(ids.user);
        expect((await listCreditBudgets(await auth(member), { prisma })).budgets)
          .toEqual([expect.objectContaining({ policy_id: policy.policy_id, mode: 'warn' })]);

        const run = { ...base, scope_type: 'run' as const, period: 'per_run' as const,
          mode: 'warn' as const };
        await expect(putCreditBudget(await auth(member), { ...run, scope_id: runs[0],
          period: 'monthly' as never, limit_credits: '1' }, { prisma }))
          .rejects.toThrow('BUDGET_POLICY_INVALID');
        const owned = await putCreditBudget(await auth(member),
          { ...run, scope_id: runs[0], limit_credits: '1' }, { prisma });
        // Advice may be raised by its owner; it never stops anything.
        expect(await putCreditBudget(await auth(member), { ...run, scope_id: runs[0],
          limit_credits: '9', expected_version: owned.version }, { prisma }))
          .toMatchObject({ mode: 'warn', limit_credits: '9' });

        const stop = await putCreditBudget(await auth(ids.user), { ...run,
          scope_id: runs[1], mode: 'enforce', limit_credits: '1' }, { prisma });
        await expect(putCreditBudget(await auth(member), { ...run, scope_id: runs[1],
          limit_credits: '1', expected_version: stop.version }, { prisma }))
          .rejects.toThrow('BUDGET_RUN_OWNER_REQUIRED');
        await expect(putCreditBudget(await auth(ids.user), { ...run, scope_id: runs[1],
          limit_credits: '1', expected_version: stop.version }, { prisma }))
          .resolves.toMatchObject({ mode: 'warn' });
      });
    } finally {
      await prisma.billingCreditBudgetPolicy.deleteMany({ where: { orgId: ids.org,
        OR: [{ scopeId: { in: runs } }, { scopeType: 'team', mode: 'warn' }] } });
      await prisma.billingCreditBudgetNativeScope.deleteMany({ where: { scopeId: { in: runs } } });
    }
  });

  it('never refuses dispatch for a warn cap and alerts once per crossing', async () => {
    const runId = 'run-warn-alerts';
    const cutover = await prisma.billingCreditBudgetCutover.findUniqueOrThrow({ where: { id: 1 } });
    await prisma.billingCreditBudgetCutover.update({ where: { id: 1 },
      data: { occurredAt: new Date('2026-10-04T16:00:00.000Z') } });
    await prisma.billingCreditBudgetNativeScope.create({ data: { product: 'deepwater',
      orgId: ids.org, teamId: ids.team, scopeType: 'run', scopeId: runId,
      sourceCreatedAt: new Date('2026-10-04T17:00:00.000Z'), ownerUserId: ids.user,
      sourceActorJti: 'jti-run-warn-alerts' } });
    const policy = await prisma.billingCreditBudgetPolicy.create({ data: {
      product: 'deepwater', orgId: ids.org, teamId: ids.team, scopeType: 'run',
      scopeId: runId, period: 'per_run', mode: 'warn', limitMicrocredits: 2n,
      warnThresholdPercent: 50, blockHumansWhenOver: true, degradeModel: null,
      degradeProvider: null, ownerUserId: ids.user, updatedByUserId: ids.user } });
    const dispatched: string[] = []; // native run scope stays: dispatch scopes reference it
    try {
      for (let index = 0; index < 4; index += 1) {
        const dispatchId = `dispatch-warn-${index}`;
        // Only run_id is present: a warn cap never demands the full run context.
        await prisma.$transaction((tx) => reserveBudgetDispatch(tx, { dispatchId,
          requestFingerprint: 'a'.repeat(64), startedAt: new Date('2026-10-04T18:00:00.000Z'),
          product: 'deepwater', serviceId: ids.service, providerServiceId: 'openai',
          orgId: ids.org, teamId: ids.team, userId: ids.user, billingMonth: '2026-10',
          currency: 'USD', tariffId: ids.tariff, tariffMode: 'STANDARD', markupBps: 0,
          paymentMode: 'PAY_AS_YOU_GO', rawCostBound: new Prisma.Decimal('0.00000000013'),
          context: { contextId: `ctx-warn-${index}`, originProduct: 'deepwater',
            originSourceDomain: 'deepwater.example.com', projectId: null, runId },
        }, { fetchProof: signedCurrentBudgetProof }), {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        dispatched.push(dispatchId);
      }
      const alerts = await prisma.billingCreditBudgetAlert.findMany({
        where: { policyId: policy.id }, orderBy: { usedMicrocredits: 'asc' } });
      expect(alerts.map((row) => [row.level, row.usedMicrocredits, row.dispatchId])).toEqual([
        ['threshold', 1n, 'dispatch-warn-0'], ['limit', 2n, 'dispatch-warn-1'],
      ]);
      expect(JSON.parse(budgetAlertBody(alerts[1]))).toEqual({
        id: alerts[1].id, type: 'billing.budget_alert', version: 1,
        occurredAt: alerts[1].createdAt.toISOString(), domain: 'prepaid.example.com',
        organizationId: ids.org, teamId: ids.team, alert: {
          level: 'limit', policyId: policy.id, policyVersion: 1, product: 'deepwater',
          scopeType: 'run', scopeId: runId, period: 'per_run',
          windowStart: '2026-10-04T17:00:00.000Z', windowEnd: null,
          limitCredits: '0.000002', warnThresholdPercent: 50, usedCredits: '0.000002',
          percentUsed: 100, ownerSub: ids.user, setBySub: ids.user,
          dispatchId: 'dispatch-warn-1' },
      });

      const target = { domain: 'prepaid.example.com',
        url: 'https://product.example.com/api/auth/uoa/directory-webhook', secret: 's'.repeat(32) };
      const posts: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
      const refuse = (async () => new Response(null, { status: 404 })) as typeof fetch;
      expect(await deliverBudgetAlerts({ targets: [target], prisma, fetch: refuse })).toBe(0);
      await prisma.billingCreditBudgetAlert.updateMany({ where: { policyId: policy.id },
        data: { nextAttemptAt: new Date(0) } });
      const accept = (async (url: URL, init: RequestInit) => {
        posts.push({ url: String(url), body: String(init.body),
          headers: init.headers as Record<string, string> });
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      expect(await deliverBudgetAlerts({ targets: [target], prisma, fetch: accept })).toBe(2);
      expect(posts.map((post) => post.url)).toEqual(Array(2)
        .fill('https://product.example.com/api/auth/uoa/budget-alerts'));
      for (const post of posts) {
        expect(post.headers['x-uoa-signature']).toBe(signDirectoryWebhook(post.body,
          post.headers['x-uoa-timestamp'], target.secret));
      }
      expect(await deliverBudgetAlerts({ targets: [target], prisma, fetch: accept })).toBe(0);
    } finally {
      await prisma.billingCreditBudgetAlert.deleteMany({ where: { policyId: policy.id } });
      await prisma.billingCreditBudgetPolicy.delete({ where: { id: policy.id } });
      // Budget dispatch holds are retained financial history; release them instead.
      await prisma.$transaction(async (tx) => {
        for (const dispatchId of dispatched) await releaseBudgetDispatch(tx, dispatchId);
      });
      await prisma.billingCreditBudgetCutover.update({ where: { id: 1 },
        data: { occurredAt: cutover.occurredAt } });
    }
  });

  it('still refuses an organisation without credits when only a warn cap applies', async () => {
    const policy = await prisma.billingCreditBudgetPolicy.create({ data: {
      product: 'deepwater', orgId: ids.org, teamId: ids.team, scopeType: 'team',
      scopeId: ids.team, period: 'monthly', mode: 'warn', limitMicrocredits: 1n,
      warnThresholdPercent: 50, blockHumansWhenOver: false, degradeModel: null,
      degradeProvider: null } });
    try {
      const input = { ...admissionInput('dispatch-warn-no-credit'), rawCostBound: '1000' };
      await expect(reservePrepaidDispatch({ runtimeSecret: secret,
        delegation: await delegation(), input }, { prisma,
        now: new Date(input.dispatchStartedAt) })).rejects.toThrow('PREPAID_CREDIT_EXHAUSTED');
      expect(await prisma.billingPrepaidReservation.findUnique({
        where: { dispatchId: input.dispatchId } })).toBeNull();
      expect(await prisma.billingCreditBudgetAlert.count({
        where: { policyId: policy.id } })).toBe(0);
    } finally {
      await prisma.billingCreditBudgetPolicy.delete({ where: { id: policy.id } });
    }
  });

  it('converts only Nessie stopping caps to warn, once, and records how to revert', async () => {
    const sql = readFileSync(new URL(
      '../../prisma/migrations/20261209120100_nessie_credit_budgets_warn/migration.sql',
      import.meta.url), 'utf8');
    const statement = sql.slice(sql.indexOf('WITH moved AS'),
      sql.indexOf(';', sql.indexOf('WITH moved AS')));
    const rows = [
      { id: 'policy-nessie-enforce', product: 'nessie', mode: 'enforce' },
      { id: 'policy-nessie-degrade', product: 'nessie', mode: 'degrade' },
      { id: 'policy-nessie-off', product: 'nessie', mode: 'off' },
      { id: 'policy-deepwater-enforce', product: 'deepwater', mode: 'enforce' },
    ];
    await prisma.billingCreditBudgetPolicy.createMany({ data: rows.map((row, index) => ({
      ...row, orgId: ids.org, teamId: ids.team, scopeType: 'project',
      scopeId: `project-migrate-${index}`, period: 'monthly', limitMicrocredits: 10n,
      warnThresholdPercent: 80, blockHumansWhenOver: false, version: 3 })) });
    try {
      await prisma.$executeRawUnsafe(statement);
      await prisma.$executeRawUnsafe(statement);
      const after = await prisma.billingCreditBudgetPolicy.findMany({
        where: { id: { in: rows.map((row) => row.id) } }, orderBy: { id: 'asc' } });
      expect(after.map((row) => [row.id, row.mode, row.version])).toEqual([
        ['policy-deepwater-enforce', 'enforce', 3], ['policy-nessie-degrade', 'warn', 4],
        ['policy-nessie-enforce', 'warn', 4], ['policy-nessie-off', 'off', 3],
      ]);
      expect(await prisma.billingCreditBudgetModeMigration.findMany({
        orderBy: { policyId: 'asc' }, select: { policyId: true, previousMode: true } }))
        .toEqual([{ policyId: 'policy-nessie-degrade', previousMode: 'degrade' },
          { policyId: 'policy-nessie-enforce', previousMode: 'enforce' }]);
      const revert = sql.slice(sql.indexOf('--   UPDATE'), sql.indexOf('WITH moved AS'))
        .split('\n').map((line) => line.replace(/^--\s{3}/, '')).join('\n').trim().replace(/;$/, '');
      await prisma.$executeRawUnsafe(revert);
      expect((await prisma.billingCreditBudgetPolicy.findMany({
        where: { product: 'nessie', id: { in: rows.map((row) => row.id) } },
        orderBy: { id: 'asc' } })).map((row) => row.mode)).toEqual(['degrade', 'enforce', 'off']);
    } finally {
      await prisma.billingCreditBudgetModeMigration.deleteMany({});
      await prisma.billingCreditBudgetPolicy.deleteMany({
        where: { id: { in: rows.map((row) => row.id) } } });
    }
  });
}
