import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

import { RateLimitError, type LimitScope } from '../utils/errors.js';

function stripBearerPrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '').trim() : trimmed;
}

type KeyBuilder = (request: FastifyRequest) => string;

type RateLimitOptions = {
  keyBuilder: KeyBuilder;
  scope?: LimitScope;
  /**
   * A fixed ceiling, or one resolved per request when a route's callers are not
   * all the same kind of principal — e.g. an end user versus the tenant's own
   * backend, whose budgets have nothing to do with each other.
   */
  limit: number | ((request: FastifyRequest) => number);
  windowMs: number;
  maxEntries?: number;
};

// Keyed limiters are consumed with an explicit key by their caller, which has no
// request to resolve a per-request ceiling from — so their limit stays fixed.
type KeyedRateLimitOptions = { limit: number; windowMs: number; maxEntries?: number };

type WindowState = {
  count: number;
  resetAt: number;
  failed?: Set<symbol>;
};

type RateLimitStore = {
  windows: Map<string, WindowState>;
  maxEntries: number;
  lastSweepAt: number;
};

// Per-limiter store isolation prevents spraying distinct keys on one route from
// evicting active account lockout buckets or global circuit breakers on another.
const DEFAULT_MAX_ENTRIES = 20_000;
const ATTEMPT_MAX_ENTRIES = 50_000;
const SWEEP_INTERVAL_MS = 60_000;
const INLINE_SWEEP_COOLDOWN_MS = 5_000;

const allStores = new Set<RateLimitStore>();

function createStore(maxEntries: number): RateLimitStore {
  const store: RateLimitStore = {
    windows: new Map<string, WindowState>(),
    maxEntries,
    lastSweepAt: 0,
  };
  allStores.add(store);
  return store;
}

const attemptStore = createStore(ATTEMPT_MAX_ENTRIES);
// Global circuit breakers use a tiny fixed key set (one per route, never attacker-controlled)
// so keeping them in a dedicated store protects them from IP/body spray eviction while preserving
// cross-limiter key lookup for global bucket probes.
const globalStore = createStore(DEFAULT_MAX_ENTRIES);

function sweepStoreExpired(store: RateLimitStore, now: number): void {
  store.lastSweepAt = now;
  for (const [key, window] of store.windows.entries()) {
    if (window.resetAt <= now) {
      store.windows.delete(key);
    }
  }
}

function sweepAllExpired(): void {
  const now = Date.now();
  for (const store of allStores) {
    sweepStoreExpired(store, now);
  }
}

// Periodic background sweep instead of an O(n) scan on every request.
// unref() so the timer never keeps the process alive (tests/process exit).
const sweepTimer = setInterval(sweepAllExpired, SWEEP_INTERVAL_MS);
sweepTimer.unref();

// Make room for a new key while respecting maxEntries. Expired sweeps are throttled
// to avoid O(N) CPU amplification under high-cardinality floods; otherwise O(1) FIFO eviction.
function ensureCapacity(store: RateLimitStore, now: number): void {
  if (store.windows.size < store.maxEntries) {
    return;
  }
  if (now - store.lastSweepAt >= INLINE_SWEEP_COOLDOWN_MS) {
    sweepStoreExpired(store, now);
  }
  while (store.windows.size >= store.maxEntries) {
    const oldest = store.windows.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    store.windows.delete(oldest);
  }
}

function consume(
  store: RateLimitStore,
  key: string,
  limit: number,
  windowMs: number,
  scope: LimitScope = 'other',
) {
  if (!key) {
    return;
  }

  const now = Date.now();
  const existing = store.windows.get(key);

  if (!existing || existing.resetAt <= now) {
    if (existing) store.windows.delete(key);
    ensureCapacity(store, now);
    const created: WindowState = { count: 1, resetAt: now + windowMs };
    store.windows.set(key, created);
    return created;
  }

  if (existing.count >= limit) {
    throw new RateLimitError(Math.ceil((existing.resetAt - now) / 1000), scope);
  }
  existing.count += 1;
  return existing;
}

// Used only after committed credential replacement. Pending checks are still
// counted, and a late settlement cannot clear any newer failure.
export function clearSettledFailures(key: string): void {
  const bucket = attemptStore.windows.get(key);
  if (!bucket?.failed) return;
  bucket.count -= bucket.failed.size;
  bucket.failed.clear();
  if (!bucket.count) attemptStore.windows.delete(key);
}

// Reserve before the async check so parallel requests cannot all use the last slot.
// Only clear failures already settled at admission. A concurrent failure or an
// entirely new window must survive a late success.
export function reserveAttempt(key: string, limit: number, windowMs: number, scope: 'identity' | 'ip') {
  const bucket = consume(attemptStore, key, limit, windowMs, scope);
  if (!bucket) throw new Error('Missing attempt key');
  const previous = scope === 'identity' ? [...(bucket.failed ?? [])] : [];
  let settled = false;
  return (result: 'success' | 'failure' | 'cancel') => {
    if (settled) return;
    settled = true;
    if (result === 'failure') {
      if (scope === 'identity') (bucket.failed ??= new Set()).add(Symbol());
      return;
    }
    bucket.count -= 1;
    if (result === 'success') {
      for (const id of previous) if (bucket.failed?.delete(id)) bucket.count -= 1;
    }
    if (!bucket.count && attemptStore.windows.get(key) === bucket) attemptStore.windows.delete(key);
  };
}

export function createKeyedRateLimiter({ limit, windowMs, maxEntries }: KeyedRateLimitOptions) {
  const store = createStore(maxEntries ?? DEFAULT_MAX_ENTRIES);
  return function keyedRateLimiter(key: string) {
    consume(store, key, limit, windowMs);
  };
}

export function createRateLimiter({ keyBuilder, limit, windowMs, scope, maxEntries }: RateLimitOptions) {
  const localStore =
    scope === 'global'
      ? globalStore
      : createStore(maxEntries ?? DEFAULT_MAX_ENTRIES);
  return async function rateLimiter(request: FastifyRequest) {
    const key = keyBuilder(request);
    const store = key.endsWith(':global') ? globalStore : localStore;
    consume(store, key, typeof limit === 'function' ? limit(request) : limit, windowMs, scope);
  };
}

export function createUserDomainRateLimitKey(prefix: string, domain?: string, request?: FastifyRequest) {
  if (!domain || !request) {
    return `${prefix}:anonymous`;
  }

  const token = stripBearerPrefix(
    request.headers['x-uoa-access-token'] ||
      request.headers['X-UOA-Access-Token'],
  );
  const hashedToken = token
    ? createHash('sha256').update(token).digest('hex')
    : 'anonymous';

  return `${prefix}:${domain}:${hashedToken}`;
}
