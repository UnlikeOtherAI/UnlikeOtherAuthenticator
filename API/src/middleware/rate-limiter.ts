import type { FastifyRequest } from 'fastify';

import { parseBearerOrRawToken } from './org-role-guard.js';
import { RateLimitError, type LimitScope } from '../utils/errors.js';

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
};

// Keyed limiters are consumed with an explicit key by their caller, which has no
// request to resolve a per-request ceiling from — so their limit stays fixed.
type KeyedRateLimitOptions = { limit: number; windowMs: number };

type WindowState = {
  count: number;
  resetAt: number;
  failed?: Set<symbol>;
};

const windows = new Map<string, WindowState>();

// Hard upper bound on tracked keys to prevent unbounded memory growth from
// body-keyed limiters (one entry per distinct email/token hash).
const MAX_ENTRIES = 100_000;
// How often the background sweep removes expired windows.
const SWEEP_INTERVAL_MS = 60_000;

function sweepExpired() {
  const now = Date.now();
  for (const [key, window] of windows.entries()) {
    if (window.resetAt <= now) {
      windows.delete(key);
    }
  }
}

// Periodic background sweep instead of an O(n) scan on every request.
// unref() so the timer never keeps the process alive (tests/process exit).
const sweepTimer = setInterval(sweepExpired, SWEEP_INTERVAL_MS);
sweepTimer.unref();

// Make room for a new key while respecting MAX_ENTRIES. Evicts expired
// entries first; if still at the cap, evicts the oldest inserted entry
// (Map preserves insertion order, so the front is the oldest).
function ensureCapacity(now: number) {
  if (windows.size < MAX_ENTRIES) {
    return;
  }
  for (const [key, window] of windows.entries()) {
    if (window.resetAt <= now) {
      windows.delete(key);
    }
  }
  while (windows.size >= MAX_ENTRIES) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    windows.delete(oldest);
  }
}

function consume(key: string, limit: number, windowMs: number, scope: LimitScope = 'other') {
  if (!key) {
    return;
  }

  const now = Date.now();
  const existing = windows.get(key);

  if (!existing || existing.resetAt <= now) {
    ensureCapacity(now);
    const created: WindowState = { count: 1, resetAt: now + windowMs };
    windows.set(key, created);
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
  const bucket = windows.get(key);
  if (!bucket?.failed) return;
  bucket.count -= bucket.failed.size;
  bucket.failed.clear();
  if (!bucket.count) windows.delete(key);
}

// Reserve before the async check so parallel requests cannot all use the last slot.
// Only clear failures already settled at admission. A concurrent failure or an
// entirely new window must survive a late success.
export function reserveAttempt(key: string, limit: number, windowMs: number, scope: 'identity' | 'ip') {
  const bucket = consume(key, limit, windowMs, scope);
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
    if (!bucket.count && windows.get(key) === bucket) windows.delete(key);
  };
}

export function createKeyedRateLimiter({ limit, windowMs }: KeyedRateLimitOptions) {
  return function keyedRateLimiter(key: string) {
    consume(key, limit, windowMs);
  };
}

export function createRateLimiter({ keyBuilder, limit, windowMs, scope }: RateLimitOptions) {
  return async function rateLimiter(request: FastifyRequest) {
    consume(keyBuilder(request), typeof limit === 'function' ? limit(request) : limit, windowMs, scope);
  };
}

export function createUserDomainRateLimitKey(prefix: string, domain?: string, request?: FastifyRequest) {
  if (!domain || !request) {
    return `${prefix}:anonymous`;
  }

  const token = parseBearerOrRawToken(
    request.headers['x-uoa-access-token'] ||
      request.headers['X-UOA-Access-Token'] ||
      request.headers['x-uoa-access-token'],
  );

  return `${prefix}:${domain}:${token ?? 'anonymous'}`;
}
