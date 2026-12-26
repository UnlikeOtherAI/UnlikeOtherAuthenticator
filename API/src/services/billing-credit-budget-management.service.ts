import { BillingAssignmentScope, Prisma, type BillingCreditBudgetPolicy, type PrismaClient } from '@prisma/client';
import type { BillingCreditBudgetWriteV1 } from '@unlikeotherai/billing-statement-protocol';

import { getBillingActorAudienceMode } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { getAppLogger } from '../utils/app-logger.js';
import { AppError } from '../utils/errors.js';
import { type BillingActor, verifyBillingActor } from './billing-actor.service.js';
import type { VerifiedBillingAppKey } from './billing-app-key.service.js';
import { budgetScopeTotals, lockBudgetOrganisation } from './billing-credit-budget-dispatch.service.js';
import { memoizedBudgetProof } from './billing-credit-budget-baseline.service.js';
import { resolveBillingFundingViewer } from './billing-funding-viewer.service.js';
import { isBillingManager } from './billing-stripe-manager.service.js';
import { billingActorAudience, type BillingActorEndpoint } from './billing-actor-audience.service.js';
import {
  authorizeBillingCustomerAction,
  BILLING_CUSTOMER_ACTION,
} from './billing-customer-action-intent.service.js';
import { runBillingSerializableTransaction } from './billing-serializable-transaction.service.js';

const CREDITS = /^(?:0|[1-9]\d*)(?:\.(\d{1,6}))?$/;
const MAX_INT64 = 9_223_372_036_854_775_807n;

function parseCredits(value: string | null): bigint | null {
  if (value === null) return null;
  const match = CREDITS.exec(value);
  if (!match) throw new AppError('BAD_REQUEST', 400, 'BUDGET_CREDITS_INVALID');
  const [whole, part = ''] = value.split('.');
  const amount = BigInt(whole) * 1_000_000n + BigInt(part.padEnd(6, '0'));
  if (amount > MAX_INT64) throw new AppError('BAD_REQUEST', 400, 'BUDGET_CREDITS_TOO_LARGE');
  return amount;
}

function credits(value: bigint): string {
  const whole = value / 1_000_000n;
  const part = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return part ? `${whole}.${part}` : whole.toString();
}

type Subject = { product: string; organisationId: string; teamId: string; userId: string };
type Auth = { credential: VerifiedBillingAppKey; actorToken: string; request: Subject };

async function authorize(auth: Auth, prisma: PrismaClient,
  endpoint: BillingActorEndpoint = '/billing/v1/credit-budgets') {
  if (auth.credential.service.identifier !== auth.request.product) {
    throw new AppError('FORBIDDEN', 403, 'BUDGET_PRODUCT_MISMATCH');
  }
  const actor = await verifyBillingActor({ token: auth.actorToken,
    credential: auth.credential, endpoint,
    request: auth.request }, { prisma });
  const viewer = await resolveBillingFundingViewer({
    userId: auth.request.userId, organisationId: auth.request.organisationId,
    teamId: auth.request.teamId,
  }, { prisma });
  return { actor, viewer };
}

function assertSignedBudgetRequest(
  actor: BillingActor,
  auth: Auth,
  expected: Record<string, unknown>,
): void {
  const signed = actor.budget_request;
  if (signed === undefined) {
    if (getBillingActorAudienceMode() === 'enforce') {
      throw new AppError('FORBIDDEN', 403, 'BUDGET_REQUEST_CLAIM_REQUIRED');
    }
    try {
      getAppLogger().warn(
        {
          endpoint: '/billing/v1/credit-budgets',
          method: expected.method,
          product: auth.request.product,
          app_key_id: auth.credential.id,
        },
        'billing credit-budget mutation actor assertion omitted budget_request claim',
      );
    } catch {
      // Logger is absent in unit tests; warning must not break warn-mode acceptance.
    }
    return;
  }
  if (
    !signed ||
    typeof signed !== 'object' ||
    Array.isArray(signed) ||
    Object.keys(signed).length !== Object.keys(expected).length ||
    Object.entries(expected).some(
      ([key, value]) => (signed as Record<string, unknown>)[key] !== value,
    )
  ) {
    throw new AppError('FORBIDDEN', 403, 'BUDGET_REQUEST_MISMATCH');
  }
}

async function lockLiveManager(tx: Prisma.TransactionClient,
  auth: Auth, actor: BillingActor) {
  const rows = await tx.$queryRaw<Array<{ token_version: number;
    org_role: string; team_role: string }>>(Prisma.sql`
    SELECT u.token_version, om.role AS org_role, tm.team_role
    FROM users AS u JOIN org_members AS om ON om.user_id = u.id
      JOIN teams AS t ON t.org_id = om.org_id
      JOIN team_members AS tm ON tm.team_id = t.id AND tm.user_id = u.id
    WHERE u.id = ${auth.request.userId} AND om.org_id = ${auth.request.organisationId}
      AND t.id = ${auth.request.teamId} AND u.lifecycle_status = 'ACTIVE'
      AND om.status = 'ACTIVE' AND tm.status = 'ACTIVE'
    FOR SHARE OF u, om, t, tm`);
  const row = rows[0];
  if (!row || row.token_version !== actor.tv) {
    throw new AppError('FORBIDDEN', 403, 'BUDGET_ACTOR_REVOKED');
  }
  return row;
}

export type NativeBudgetScopeInput = {
  product: string; organization_id: string; team_id: string;
  scope_type: 'project' | 'run'; scope_id: string;
  created_at: string; owner_sub: string | null;
};

export async function registerNativeBudgetScope(auth: Auth, input: NativeBudgetScopeInput,
  deps?: { prisma?: PrismaClient; now?: Date }) {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const endpoint = '/billing/v1/credit-budgets/scopes';
  const { actor } = await authorize(auth, prisma, endpoint);
  // This first-write endpoint never accepts the transitional generic audience.
  if (actor.aud !== billingActorAudience(endpoint)) {
    throw new AppError('UNAUTHORIZED', 401, 'BUDGET_SCOPE_AUDIENCE_MISMATCH');
  }
  const signed = actor.native_scope;
  const expected = { product: input.product, organization_id: input.organization_id,
    team_id: input.team_id, scope_type: input.scope_type, scope_id: input.scope_id,
    created_at: input.created_at, owner_sub: input.owner_sub };
  if (!signed || typeof signed !== 'object' || Array.isArray(signed)
    || Object.keys(signed).length !== Object.keys(expected).length
    || Object.entries(expected).some(([key, value]) =>
      (signed as Record<string, unknown>)[key] !== value)
    || input.product !== auth.request.product
    || input.organization_id !== auth.request.organisationId
    || input.team_id !== auth.request.teamId
    || (input.scope_type === 'project' && input.owner_sub !== null)) {
    throw new AppError('FORBIDDEN', 403, 'BUDGET_NATIVE_SCOPE_MISMATCH');
  }
  const born = new Date(input.created_at);
  if (!Number.isFinite(born.getTime()) || born.toISOString() !== input.created_at
    || born.getTime() > (deps?.now ?? new Date()).getTime() + 5_000) {
    throw new AppError('BAD_REQUEST', 400, 'BUDGET_NATIVE_SCOPE_BIRTH_INVALID');
  }
  return runBillingSerializableTransaction(prisma, async (tx) => {
    await lockBudgetOrganisation(tx, input.organization_id);
    const role = await lockLiveManager(tx, auth, actor);
    if (input.scope_type === 'run' && input.owner_sub !== actor.sub
      && !isBillingManager({ scope: BillingAssignmentScope.TEAM,
        orgRole: role.org_role, teamRole: role.team_role })) {
      throw new AppError('FORBIDDEN', 403, 'BUDGET_RUN_OWNER_REQUIRED');
    }
    if (input.scope_type === 'project' && !isBillingManager({
      scope: BillingAssignmentScope.TEAM,
      orgRole: role.org_role, teamRole: role.team_role,
    })) throw new AppError('FORBIDDEN', 403, 'BUDGET_MANAGER_REQUIRED');
    const where = { product_orgId_scopeType_scopeId: {
      product: input.product, orgId: input.organization_id,
      scopeType: input.scope_type, scopeId: input.scope_id,
    } };
    const existing = await tx.billingCreditBudgetNativeScope.findUnique({ where });
    if (existing) {
      if (existing.teamId !== input.team_id
        || existing.sourceCreatedAt.getTime() !== born.getTime()
        || existing.ownerUserId !== input.owner_sub) {
        throw new AppError('BAD_REQUEST', 409, 'BUDGET_NATIVE_SCOPE_CONFLICT');
      }
      return { status: 'registered' as const, scope_type: input.scope_type,
        scope_id: input.scope_id, created_at: input.created_at };
    }
    await tx.billingCreditBudgetNativeScope.create({ data: {
      product: input.product, orgId: input.organization_id,
      teamId: input.team_id, scopeType: input.scope_type,
      scopeId: input.scope_id, sourceCreatedAt: born,
      ownerUserId: input.owner_sub, sourceActorJti: actor.jti,
    } });
    return { status: 'registered' as const, scope_type: input.scope_type,
      scope_id: input.scope_id, created_at: input.created_at };
  }, 'BILLING_CREDIT_ACCOUNT_RETRY_EXHAUSTED');
}

function validatePolicy(input: BillingCreditBudgetWriteV1) {
  const limit = parseCredits(input.limit_credits);
  if ((input.mode === 'enforce' || input.mode === 'degrade') && limit === null) {
    throw new AppError('BAD_REQUEST', 400, 'BUDGET_LIMIT_REQUIRED');
  }
  if ((input.scope_type === 'run') !== (input.period === 'per_run')
    || (input.scope_type === 'organization' && input.scope_id !== input.organization_id)
    || (input.scope_type === 'team' && input.scope_id !== input.team_id)
    || !Number.isInteger(input.warn_threshold_percent)
    || input.warn_threshold_percent < 0 || input.warn_threshold_percent > 100) {
    throw new AppError('BAD_REQUEST', 400, 'BUDGET_POLICY_INVALID');
  }
  return limit;
}

async function present(tx: Prisma.TransactionClient, row: BillingCreditBudgetPolicy, at: Date,
  proofDeps?: Parameters<typeof budgetScopeTotals>[4]) {
  const scope = { product: row.product, orgId: row.orgId, teamId: row.teamId ?? '',
    scopeType: row.scopeType as 'organization' | 'team' | 'project' | 'run',
    scopeId: row.scopeId };
  const totals = await budgetScopeTotals(tx, scope, row.period, at, proofDeps);
  const evidenceComplete = totals.historicalComplete && totals.unknown === 0n;
  const used = totals.spent + totals.held;
  const remaining = row.limitMicrocredits === null || !evidenceComplete ? null
    : row.limitMicrocredits > used ? row.limitMicrocredits - used : 0n;
  const percent = row.limitMicrocredits === null || !evidenceComplete ? null
    : row.limitMicrocredits === 0n ? (used === 0n ? 0 : 100)
      : Number((used * 10_000n / row.limitMicrocredits)) / 100;
  return {
    policy_id: row.id, version: row.version,
    scope_type: scope.scopeType, scope_id: row.scopeId,
    period: row.period as 'weekly' | 'monthly' | 'yearly' | 'per_run',
    mode: row.mode as 'off' | 'warn' | 'enforce' | 'degrade' | 'unlimited',
    limit_credits: row.limitMicrocredits === null ? null : credits(row.limitMicrocredits),
    warn_threshold_percent: row.warnThresholdPercent,
    block_humans_when_over: row.blockHumansWhenOver,
    degrade_model: row.degradeModel, degrade_provider: row.degradeProvider,
    spent_credits: credits(totals.spent), held_credits: credits(totals.held),
    remaining_credits: remaining === null ? null : credits(remaining),
    percent_used: percent, evidence_complete: evidenceComplete,
    effective_window_start: totals.start.toISOString(),
    effective_window_end: totals.end?.toISOString() ?? null,
  };
}

export async function listCreditBudgets(auth: Auth, deps?: { prisma?: PrismaClient; now?: Date;
  proofDeps?: Parameters<typeof budgetScopeTotals>[4] }) {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const { actor } = await authorize(auth, prisma);
  const proofDeps = { fetchProof: memoizedBudgetProof(deps?.proofDeps?.fetchProof) };
  return prisma.$transaction(async (tx) => {
    const role = await lockLiveManager(tx, auth, actor);
    const orgManager = isBillingManager({ scope: BillingAssignmentScope.ORGANISATION,
      orgRole: role.org_role, teamRole: role.team_role });
    const teamManager = isBillingManager({ scope: BillingAssignmentScope.TEAM,
      orgRole: role.org_role, teamRole: role.team_role });
    const rows = await tx.billingCreditBudgetPolicy.findMany({ where: {
      product: auth.request.product, orgId: auth.request.organisationId,
      disabledAt: null,
      OR: [
        ...(orgManager ? [{ scopeType: 'organization', teamId: null }] : []),
        { scopeType: 'team', teamId: auth.request.teamId },
        ...(teamManager ? [
          { scopeType: 'project', teamId: auth.request.teamId },
          { scopeType: 'run', teamId: auth.request.teamId },
        ] : [{ scopeType: 'run', teamId: auth.request.teamId,
          ownerUserId: auth.request.userId }]),
      ],
    }, orderBy: [{ scopeType: 'asc' }, { scopeId: 'asc' }, { period: 'asc' }] });
    return { schema_version: 1 as const, product: auth.request.product,
      organization_id: auth.request.organisationId, team_id: auth.request.teamId,
      budgets: await Promise.all(rows.map((row) => present(tx, row,
        deps?.now ?? new Date(), proofDeps))) };
  }, { timeout: 30_000 });
}

export async function putCreditBudget(auth: Auth, input: BillingCreditBudgetWriteV1,
  deps?: { prisma?: PrismaClient; now?: Date;
    proofDeps?: Parameters<typeof budgetScopeTotals>[4] }) {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const { actor, viewer } = await authorize(auth, prisma);
  if (input.product !== auth.request.product || input.organization_id !== auth.request.organisationId
    || input.team_id !== auth.request.teamId) {
    throw new AppError('FORBIDDEN', 403, 'BUDGET_SCOPE_MISMATCH');
  }
  if (input.mode === 'warn' || input.mode === 'degrade') {
    throw new AppError('BAD_REQUEST', 400, 'BUDGET_MODE_UNSUPPORTED');
  }
  const limit = validatePolicy(input);
  assertSignedBudgetRequest(actor, auth, {
    method: 'PUT',
    product: input.product,
    organization_id: input.organization_id,
    team_id: input.team_id,
    scope_type: input.scope_type,
    scope_id: input.scope_id,
    period: input.period,
    mode: input.mode,
    limit_credits: input.limit_credits,
    warn_threshold_percent: input.warn_threshold_percent,
    block_humans_when_over: input.block_humans_when_over,
    degrade_model: input.degrade_model,
    degrade_provider: input.degrade_provider,
    expected_version: input.expected_version ?? null,
  });
  const proofDeps = { fetchProof: memoizedBudgetProof(deps?.proofDeps?.fetchProof) };
  // Record the action intent before the serializable write transaction so the
  // financial-authority trigger's FOR UPDATE locks release immediately (no lock-order
  // inversion with lockLiveManager, and never held across Ledger HTTP calls in present()).
  // z_billing_customer_financial_authority restricts billing_customer_action_intents to
  // org managers; team-only admins and run owners rely on Serializable optimistic concurrency.
  const viewerIsOrgManager = isBillingManager({
    scope: BillingAssignmentScope.ORGANISATION,
    orgRole: viewer.organisationRole,
    teamRole: viewer.teamRole,
  });
  if (viewerIsOrgManager) {
    await authorizeBillingCustomerAction(
      {
        credential: auth.credential,
        organisationId: auth.request.organisationId,
        teamId: input.scope_type === 'organization' ? null : auth.request.teamId,
        userId: auth.request.userId,
        authorityScope:
          input.scope_type === 'organization'
            ? BillingAssignmentScope.ORGANISATION
            : BillingAssignmentScope.TEAM,
        operation: BILLING_CUSTOMER_ACTION.CREDIT_BUDGET_WRITE,
        actor,
        request: {
          product: input.product,
          organization_id: input.organization_id,
          team_id: input.team_id,
          scope_type: input.scope_type,
          scope_id: input.scope_id,
          period: input.period,
          mode: input.mode,
          limit_credits: input.limit_credits,
          warn_threshold_percent: input.warn_threshold_percent,
          block_humans_when_over: input.block_humans_when_over,
          degrade_model: input.degrade_model,
          degrade_provider: input.degrade_provider,
          expected_version: input.expected_version ?? null,
        },
      },
      { prisma },
    );
  }
  const row = await runBillingSerializableTransaction(prisma, async (tx) => {
    await lockBudgetOrganisation(tx, auth.request.organisationId);
    const role = await lockLiveManager(tx, auth, actor);
    const manager = isBillingManager({
      scope: input.scope_type === 'organization'
        ? BillingAssignmentScope.ORGANISATION : BillingAssignmentScope.TEAM,
      orgRole: role.org_role, teamRole: role.team_role,
    });
    const key = { product: input.product, orgId: input.organization_id,
      scopeType: input.scope_type, scopeId: input.scope_id, period: input.period };
    const existing = await tx.billingCreditBudgetPolicy.findUnique({
      where: { product_orgId_scopeType_scopeId_period: key },
    });
    if (existing && existing.teamId !== (input.scope_type === 'organization'
      ? null : input.team_id)) {
      throw new AppError('FORBIDDEN', 403, 'BUDGET_SCOPE_MISMATCH');
    }
    const source = input.scope_type === 'project' || input.scope_type === 'run'
      ? await tx.billingCreditBudgetNativeScope.findUnique({ where: {
        product_orgId_scopeType_scopeId: { product: input.product,
          orgId: input.organization_id, scopeType: input.scope_type,
          scopeId: input.scope_id },
      } }) : null;
    if ((input.scope_type === 'project' || input.scope_type === 'run')
      && (!source || source.teamId !== input.team_id)) {
      throw new AppError('FORBIDDEN', 403, 'BUDGET_SCOPE_EVIDENCE_MISSING');
    }
    if (input.scope_type === 'run' && existing
      && existing.ownerUserId !== source?.ownerUserId) {
      throw new AppError('BAD_REQUEST', 409, 'BUDGET_RUN_OWNER_CONFLICT');
    }
    if (!manager) {
      if (input.scope_type !== 'run' || input.mode !== 'enforce') {
        throw new AppError('FORBIDDEN', 403, 'BUDGET_MANAGER_REQUIRED');
      }
      if (source?.ownerUserId !== auth.request.userId ||
        (existing && (existing.ownerUserId !== auth.request.userId ||
          (existing.limitMicrocredits !== null && (limit === null || limit > existing.limitMicrocredits))))) {
        throw new AppError('FORBIDDEN', 403, 'BUDGET_RUN_OWNER_REQUIRED');
      }
    }
    if (existing && input.expected_version !== existing.version) {
      throw new AppError('BAD_REQUEST', 409, 'BUDGET_VERSION_CONFLICT');
    }
    if (!existing && input.expected_version !== undefined && input.expected_version !== null) {
      throw new AppError('BAD_REQUEST', 409, 'BUDGET_VERSION_CONFLICT');
    }
    const data = { teamId: input.scope_type === 'organization' ? null : input.team_id,
      mode: input.mode, limitMicrocredits: limit,
      warnThresholdPercent: input.warn_threshold_percent,
      blockHumansWhenOver: input.block_humans_when_over,
      degradeModel: input.degrade_model, degradeProvider: input.degrade_provider,
      ownerUserId: input.scope_type === 'run' ? source?.ownerUserId : null,
      disabledAt: null };
    return existing
      ? tx.billingCreditBudgetPolicy.update({ where: { id: existing.id },
        data: { ...data, version: { increment: 1 } } })
      : tx.billingCreditBudgetPolicy.create({ data: { ...key, ...data } });
  }, 'BILLING_CREDIT_ACCOUNT_RETRY_EXHAUSTED');
  return prisma.$transaction((tx) => present(tx, row, deps?.now ?? new Date(), proofDeps),
    { timeout: 30_000 });
}

export async function deleteCreditBudget(auth: Auth, policyId: string,
  expectedVersion: number, deps?: { prisma?: PrismaClient }) {
  const prisma = deps?.prisma ?? getAdminPrisma();
  const { actor, viewer } = await authorize(auth, prisma);
  assertSignedBudgetRequest(actor, auth, {
    method: 'DELETE',
    policy_id: policyId,
    expected_version: expectedVersion,
  });
  const preflightRow = await prisma.billingCreditBudgetPolicy.findUnique({ where: { id: policyId } });
  if (!preflightRow || preflightRow.product !== auth.request.product
    || preflightRow.orgId !== auth.request.organisationId
    || (preflightRow.teamId !== null && preflightRow.teamId !== auth.request.teamId)) {
    throw new AppError('NOT_FOUND', 404, 'BUDGET_POLICY_NOT_FOUND');
  }
  const viewerIsOrgManager = isBillingManager({
    scope: BillingAssignmentScope.ORGANISATION,
    orgRole: viewer.organisationRole,
    teamRole: viewer.teamRole,
  });
  if (viewerIsOrgManager) {
    await authorizeBillingCustomerAction(
      {
        credential: auth.credential,
        organisationId: auth.request.organisationId,
        teamId: preflightRow.scopeType === 'organization' ? null : auth.request.teamId,
        userId: auth.request.userId,
        authorityScope:
          preflightRow.scopeType === 'organization'
            ? BillingAssignmentScope.ORGANISATION
            : BillingAssignmentScope.TEAM,
        operation: BILLING_CUSTOMER_ACTION.CREDIT_BUDGET_DELETE,
        actor,
        request: {
          policy_id: policyId,
          expected_version: expectedVersion,
        },
      },
      { prisma },
    );
  }
  return runBillingSerializableTransaction(prisma, async (tx) => {
    await lockBudgetOrganisation(tx, auth.request.organisationId);
    const role = await lockLiveManager(tx, auth, actor);
    const row = await tx.billingCreditBudgetPolicy.findUnique({ where: { id: policyId } });
    if (!row || row.product !== auth.request.product || row.orgId !== auth.request.organisationId
      || (row.teamId !== null && row.teamId !== auth.request.teamId)) {
      throw new AppError('NOT_FOUND', 404, 'BUDGET_POLICY_NOT_FOUND');
    }
    const manager = isBillingManager({ scope: row.scopeType === 'organization'
      ? BillingAssignmentScope.ORGANISATION : BillingAssignmentScope.TEAM,
    orgRole: role.org_role, teamRole: role.team_role });
    if (!manager) {
      throw new AppError('FORBIDDEN', 403, 'BUDGET_MANAGER_REQUIRED');
    }
    if (row.version !== expectedVersion) throw new AppError('BAD_REQUEST', 409, 'BUDGET_VERSION_CONFLICT');
    const updated = await tx.billingCreditBudgetPolicy.update({ where: { id: row.id },
      data: { disabledAt: new Date(), version: { increment: 1 } },
    });
    return { policy_id: updated.id, version: updated.version, status: 'disabled' as const };
  }, 'BILLING_CREDIT_ACCOUNT_RETRY_EXHAUSTED');
}
