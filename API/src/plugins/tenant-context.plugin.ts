import { runEnterpriseAuthorityTransaction } from '../services/enterprise-authority-transaction.service.js';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Prisma, PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { leaseAdminConnection } from '../db/admin-connection-lease.js';
import { getAdminPrisma, getPrisma } from '../db/prisma.js';
import { assertTenantEffectAuthority } from '../services/tenant-effect-authority.service.js';
import {
  runInTransaction,
  runWithTenantContext as runWithContext,
  type TenantContext,
} from '../db/tenant-context.js';

export type TenantTxOptions = {
  authority?: 'domain';
  userEpochLock?: 'exclusive' | 'shared';
  /**
   * Keep the pre-leased BYPASSRLS admin connection open through `handler` instead of returning it
   * right after `assertTenantEffectAuthority`. Required when a tenant handler must read a
   * `deny_app` table (such as `user_telephones`) while holding the user epoch lock; reaching for
   * the global `getAdminPrisma()` pool after releasing the lease reintroduces the cross-pool
   * lock/pool cycle (§10.16).
   */
  retainAdminLease?: boolean;
};

declare module 'fastify' {
  interface FastifyRequest {
    tenantContext?: TenantContext;
    adminDb: PrismaClient;
    /** Domain-only is an explicit route policy for access requests/revocation;
     * it never enables domainBackend RLS visibility or replaces a user credential. */
    withTenantTx: <T>(
      handler: (tx: Prisma.TransactionClient, leasedAdminDb?: PrismaClient) => Promise<T>,
      options?: TenantTxOptions,
    ) => Promise<T>;
  }
}

// Register `request.adminDb` (BYPASSRLS client) and `request.withTenantTx` (opens an interactive
// transaction on the tenant-scoped Prisma client and sets app.domain/app.org_id/app.user_id GUCs).
//
// `request.tenantContext` is populated on-demand by callers — the plugin does not auto-extract
// it from `request.config` because different routes resolve `orgId`/`userId` from different
// sources (access-token claims, URL params, body). Routes that wrap their handler in
// `request.withTenantTx` must set `request.tenantContext` first (or pass context explicitly
// via `runWithTenantContext`).
// Decorate with plain-value defaults (not getters): Fastify's `decorateRequest(name, { getter })`
// installs a getter-only property on the Request prototype, which cannot be reassigned per-request
// in strict mode. We install inert defaults and then overwrite them in the onRequest hook below.
const uninitializedAdminDb = (() => {
  throw new Error('request.adminDb accessed before onRequest hook ran');
}) as unknown as PrismaClient;

const uninitializedWithTenantTx: FastifyRequest['withTenantTx'] = () => {
  throw new Error('request.withTenantTx accessed before onRequest hook ran');
};

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.decorateRequest('tenantContext', undefined);
  app.decorateRequest('adminDb', uninitializedAdminDb);
  app.decorateRequest('withTenantTx', uninitializedWithTenantTx);

  app.addHook('onRequest', async (request) => {
    if (getEnv().DATABASE_URL) {
      request.adminDb = getAdminPrisma();
    }
    request.withTenantTx = async (handler, options) => {
      const context = request.tenantContext;
      if (!context) {
        throw new Error(
          'request.withTenantTx called before request.tenantContext was set. ' +
            'Routes must populate tenantContext from request.config + access-token claims first.',
        );
      }
      // Without a database, there is nothing to open a transaction on. Services called
      // inside the handler check DATABASE_URL themselves and no-op; we invoke the handler
      // with a stand-in tx so route code stays uniform across real-DB and DB-less paths
      // (the latter only exists in specific unit tests that mock the service layer).
      if (!getEnv().DATABASE_URL) {
        return handler({} as Prisma.TransactionClient);
      }
      // Check out the admin connection for the authority reads before the tenant transaction
      // holds the user epoch lock, and return it before the handler runs: a lock holder that
      // waits for the admin pool can cycle with admin writers waiting for that lock (§10.16).
      const authority = await leaseAdminConnection(request.adminDb);
      try {
        return await runWithContext({ context, prisma: getPrisma() }, async (tx) => {
          await assertTenantEffectAuthority(request, context, tx, authority.db, options);
          if (options?.retainAdminLease) {
            return handler(tx, authority.db);
          }
          await authority.release();
          return handler(tx);
        });
      } finally {
        await authority.release();
      }
    };
  });
};

// Wrap with fastify-plugin so request decorators + onRequest hook attach to the parent scope,
// not just the plugin's own encapsulated scope. Without this, routes outside the plugin file
// see `request.withTenantTx` as undefined.
export default fp(plugin, { name: 'tenant-context' });

/**
 * Populate `request.tenantContext` from the verified config JWT domain and any
 * resolved access-token claims. Call this from a route after `configVerifier`
 * (and optionally `requireOrgRole`) has run, before invoking `request.withTenantTx`.
 */
export function setTenantContextFromRequest(
  request: FastifyRequest,
  extras?: {
    orgId?: string | null;
    userId?: string | null;
  },
): void {
  const domain = request.config?.domain;
  if (!domain) {
    throw new Error('setTenantContextFromRequest: request.config.domain is not set');
  }
  const claims = request.accessTokenClaims;
  request.tenantContext = {
    domain,
    orgId: extras?.orgId ?? claims?.org?.org_id ?? null,
    userId: extras?.userId ?? claims?.userId ?? null,
    // ALWAYS derived, never asserted by a route. `requireOrgRole` and
    // `requireOrgBackendOnly` are the only writers of `orgBackendCaller`, and
    // both set it only after `acceptDomainBackendCaller` passed — so a user-mode
    // call can never reach `app.domain_backend = 'on'`, and no route can hand
    // itself domain-wide visibility by passing a flag. Removing that override is
    // what closed the `GET /org/organisations` blank-token hole for good.
    domainBackend: Boolean(request.orgBackendCaller),
  };
}

/**
 * Run a bootstrap decision on the BYPASSRLS client, including `/org/me`'s
 * narrowly documented cross-scope authority read (RLS §10.15). DB-less unit
 * tests deliberately receive an inert stand-in, matching `withTenantTx`.
 */
export function runWithRequestAdminTransaction<T>(
  request: Pick<FastifyRequest, 'adminDb'>,
  handler: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  if (!getEnv().DATABASE_URL) return handler({} as PrismaClient);
  return runInTransaction(request.adminDb, handler);
}

/** Membership removal must revoke cross-product sessions on BYPASSRLS, while
 * sharing the exact effect-authority and canonical locks used by tenant writes. */
export function runWithOrgAdminEffectTransaction<T>(
  request: FastifyRequest,
  handler: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  const context = request.tenantContext;
  if (!context) throw new Error('Organisation effect transaction requires tenantContext');
  if (!getEnv().DATABASE_URL) return handler(request.adminDb);
  return runEnterpriseAuthorityTransaction(request.adminDb, async tx => {
    await assertTenantEffectAuthority(request, context, tx as unknown as Prisma.TransactionClient, tx);
    return handler(tx);
  });
}
