/**
 * Shared interactive-transaction timeout budgets for Prisma clients, tenant transactions,
 * and pre-leased admin authority connections.
 *
 * Prisma's built-in defaults (`maxWait: 2000`, `timeout: 5000`) are too tight for multi-query
 * authority and lifecycle transactions under the bounded production pools (`connection_limit=3`
 * app, `connection_limit=2` admin), causing spurious P2028 failures under brief contention.
 *
 * Kept in a dependency-free module so unit tests that partially mock `prisma.ts` or
 * `tenant-context.ts` still evaluate real numeric budgets.
 */
export const DEFAULT_TX_MAX_WAIT_MS = 5_000;
export const DEFAULT_TX_TIMEOUT_MS = 15_000;

export const TENANT_TX_MAX_WAIT_MS = DEFAULT_TX_MAX_WAIT_MS;
export const TENANT_TX_TIMEOUT_MS = DEFAULT_TX_TIMEOUT_MS;

/** Bound waiting for an admin connection before opening the tenant transaction (§10.16). */
export const LEASE_MAX_WAIT_MS = 5_000;

/**
 * The admin lease opens before `runWithTenantContext` checks out its app connection and holds no
 * locks of its own. Its timeout must strictly exceed the tenant transaction's full checkout +
 * execution envelope (`TENANT_TX_MAX_WAIT_MS + TENANT_TX_TIMEOUT_MS`) so the leased admin
 * transaction can never silently expire while the tenant transaction is still waiting on app
 * checkout or advisory locks and turn `authority.db` into a closed transaction ID (`P2028`).
 *
 * Worst-case total (`LEASE_MAX_WAIT_MS + LEASE_TIMEOUT_MS` = 27 s) remains strictly below
 * Fastify's 30 s `requestTimeout`.
 */
export const LEASE_TIMEOUT_MS = TENANT_TX_MAX_WAIT_MS + TENANT_TX_TIMEOUT_MS + 2_000;
