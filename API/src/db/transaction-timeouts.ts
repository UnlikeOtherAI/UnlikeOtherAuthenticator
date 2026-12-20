/**
 * Shared HTTP socket and interactive-transaction timeout budgets for Fastify, Prisma clients,
 * tenant transactions, and pre-leased admin authority connections.
 *
 * Fastify's `connectionTimeout` configures Node's `server.setTimeout` socket inactivity timeout
 * (whereas `requestTimeout` governs receiving the request). Keeping `HTTP_CONNECTION_TIMEOUT_MS`
 * aligned with `HTTP_REQUEST_TIMEOUT_MS` (30 s) and strictly above the full worst-case product
 * bulkhead wait + admin checkout + lease execution envelope ensures a slow mutation never loses
 * its caller socket while still committing in PostgreSQL.
 *
 * Kept in a dependency-free module so unit tests that partially mock `prisma.ts` or
 * `tenant-context.ts` still evaluate real numeric budgets.
 */
export const HTTP_REQUEST_TIMEOUT_MS = 30_000;
export const HTTP_CONNECTION_TIMEOUT_MS = 30_000;

export const DEFAULT_TX_MAX_WAIT_MS = 4_000;
export const DEFAULT_TX_TIMEOUT_MS = 12_000;

export const TENANT_TX_MAX_WAIT_MS = DEFAULT_TX_MAX_WAIT_MS;
export const TENANT_TX_TIMEOUT_MS = DEFAULT_TX_TIMEOUT_MS;

/** Bound waiting for an admin connection before opening the tenant transaction (§10.16). */
export const LEASE_MAX_WAIT_MS = 4_000;

/**
 * The admin lease opens before `runWithTenantContext` checks out its app connection and holds no
 * locks of its own. Its timeout must strictly exceed the tenant transaction's full checkout +
 * execution envelope (`TENANT_TX_MAX_WAIT_MS + TENANT_TX_TIMEOUT_MS` = 16 s) so the leased admin
 * transaction can never silently expire while the tenant transaction is waiting on app checkout
 * or advisory locks and turn `authority.db` into a closed transaction ID (`P2028`).
 *
 * Worst-case product-API envelope (`PRODUCT_API_QUEUE_WAIT_MS` default 3 s + `LEASE_MAX_WAIT_MS`
 * 4 s + `LEASE_TIMEOUT_MS` 18 s = 25 s) remains strictly below `HTTP_CONNECTION_TIMEOUT_MS` (30 s).
 */
export const LEASE_TIMEOUT_MS = TENANT_TX_MAX_WAIT_MS + TENANT_TX_TIMEOUT_MS + 2_000;
