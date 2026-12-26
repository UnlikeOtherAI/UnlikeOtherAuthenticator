import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

import { RateLimitError, type LimitScope } from '../utils/errors.js';

function stripBearerPrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '').trim() : trimmed;
}

function expandIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0] ?? raw;
  let value = withoutZone.toLowerCase();
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Part = value.slice(lastColon + 1);
    const octets = ipv4Part.split('.');
    if (octets.length !== 4) return null;
    const nums = octets.map((o) => Number(o));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const [n0 = 0, n1 = 0, n2 = 0, n3 = 0] = nums;
    const hi = ((n0 << 8) | n1).toString(16);
    const lo = ((n2 << 8) | n3).toString(16);
    value = `${value.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const parts = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

/**
 * Normalize client IPs for rate-limit bucketing: unwrap IPv4-mapped IPv6 (`::ffff:a.b.c.d`)
 * to IPv4 and bucket IPv6 clients by their `/64` prefix so a single IPv6 `/64` allocation
 * cannot rotate interface IDs to defeat per-IP rate limits.
 */
export function normalizeRateLimitIp(rawIp: string | undefined | null): string {
  const trimmed = (rawIp ?? '').trim().toLowerCase();
  if (!trimmed) return 'unknown';
  const unwrapped = trimmed.split('%')[0] ?? trimmed;
  const version = isIP(unwrapped);
  if (version === 4) return unwrapped;
  if (version === 6) {
    const groups = expandIpv6Groups(unwrapped);
    if (!groups) return unwrapped;
    // ::ffff:0:0/96 IPv4-mapped IPv6 -> canonical IPv4
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const g6 = groups[6] ?? 0;
      const g7 = groups[7] ?? 0;
      const a = (g6 >> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >> 8) & 0xff;
      const d = g7 & 0xff;
      return `${a}.${b}.${c}.${d}`;
    }
    return `${groups
      .slice(0, 4)
      .map((g) => g.toString(16).padStart(4, '0'))
      .join(':')}::/64`;
  }
  return unwrapped;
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
  windows: Map<string, WindowState> | null;
  maxEntries: number;
  lastSweepAt: number;
  /** When true, refuse new keys at capacity rather than evicting unexpired entries. */
  failClosedAtCapacity?: boolean;
};

// Per-limiter store isolation prevents spraying distinct keys on one route from
// evicting active account lockout buckets or global circuit breakers on another.
const DEFAULT_MAX_ENTRIES = 20_000;
const ATTEMPT_MAX_ENTRIES = 50_000;
const SWEEP_INTERVAL_MS = 60_000;
const INLINE_SWEEP_COOLDOWN_MS = 5_000;

const activeStores = new Set<RateLimitStore>();

function createStore(maxEntries: number, failClosedAtCapacity = false): RateLimitStore {
  return {
    windows: null,
    maxEntries,
    lastSweepAt: 0,
    failClosedAtCapacity,
  };
}

function getStoreWindows(store: RateLimitStore): Map<string, WindowState> {
  if (!store.windows) {
    store.windows = new Map<string, WindowState>();
    activeStores.add(store);
  }
  return store.windows;
}

// Separate IP and identity attempt stores so distinct-IP floods can never evict
// active per-identity credential lockout buckets; identity store fails closed at capacity.
const attemptIpStore = createStore(ATTEMPT_MAX_ENTRIES, false);
const attemptIdentityStore = createStore(ATTEMPT_MAX_ENTRIES, true);
// Global circuit breakers use a tiny fixed key set (only `scope: 'global'` limiters),
// never routable by caller-controlled key suffixes.
const globalStore = createStore(DEFAULT_MAX_ENTRIES, true);

function sweepStoreExpired(store: RateLimitStore, now: number): void {
  store.lastSweepAt = now;
  const windows = store.windows;
  if (!windows || windows.size === 0) return;
  for (const [key, window] of windows.entries()) {
    if (window.resetAt <= now) {
      windows.delete(key);
    }
  }
  if (windows.size === 0) {
    activeStores.delete(store);
    store.windows = null;
  }
}

function sweepAllExpired(): void {
  if (activeStores.size === 0) return;
  const now = Date.now();
  for (const store of activeStores) {
    sweepStoreExpired(store, now);
  }
}

// Periodic background sweep instead of an O(n) scan on every request.
// unref() so the timer never keeps the process alive (tests/process exit).
const sweepTimer = setInterval(sweepAllExpired, SWEEP_INTERVAL_MS);
sweepTimer.unref();

// Make room for a new key while respecting maxEntries. Expired sweeps are throttled
// to avoid O(N) CPU amplification under high-cardinality floods; LRU eviction otherwise,
// or fail-closed for lockout/global stores so unexpired lockouts are never evicted.
function ensureCapacity(store: RateLimitStore, windows: Map<string, WindowState>, now: number, scope: LimitScope): void {
  if (windows.size < store.maxEntries) {
    return;
  }
  if (now - store.lastSweepAt >= INLINE_SWEEP_COOLDOWN_MS) {
    store.lastSweepAt = now;
    for (const [key, window] of windows.entries()) {
      if (window.resetAt <= now) {
        windows.delete(key);
      }
    }
  }
  if (windows.size < store.maxEntries) {
    return;
  }
  if (store.failClosedAtCapacity) {
    throw new RateLimitError(60, scope);
  }
  while (windows.size >= store.maxEntries) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    windows.delete(oldest);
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
  const windows = getStoreWindows(store);
  const existing = windows.get(key);

  if (!existing || existing.resetAt <= now) {
    if (existing) windows.delete(key);
    ensureCapacity(store, windows, now, scope);
    const created: WindowState = { count: 1, resetAt: now + windowMs };
    windows.set(key, created);
    return created;
  }

  // Refresh LRU order while keeping the exact WindowState object identity intact.
  windows.delete(key);
  windows.set(key, existing);

  if (existing.count >= limit) {
    throw new RateLimitError(Math.ceil((existing.resetAt - now) / 1000), scope);
  }
  existing.count += 1;
  return existing;
}

// Used only after committed credential replacement. Pending checks are still
// counted, and a late settlement cannot clear any newer failure.
export function clearSettledFailures(key: string): void {
  const windows = attemptIdentityStore.windows;
  if (!windows) return;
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
  const store = scope === 'identity' ? attemptIdentityStore : attemptIpStore;
  const bucket = consume(store, key, limit, windowMs, scope);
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
    if (!bucket.count && store.windows?.get(key) === bucket) store.windows.delete(key);
  };
}

export function createKeyedRateLimiter({ limit, windowMs, maxEntries }: KeyedRateLimitOptions) {
  const store = createStore(maxEntries ?? DEFAULT_MAX_ENTRIES);
  return function keyedRateLimiter(key: string) {
    consume(store, key, limit, windowMs);
  };
}

function normalizeIpv6InKey(key: string, request: FastifyRequest): string {
  if (!key) return key;
  let rawIp: string;
  try {
    rawIp = typeof request?.ip === 'string' ? request.ip.trim() : '';
  } catch {
    return key;
  }
  if (!rawIp || !rawIp.includes(':')) return key;
  const unwrapped = rawIp.split('%')[0] ?? rawIp;
  if (isIP(unwrapped) !== 6) return key;
  const normalized = normalizeRateLimitIp(rawIp);
  if (normalized === rawIp) return key;
  if (key === rawIp) return normalized;
  let updated = key;
  if (updated.endsWith(`:${rawIp}`)) {
    updated = `${updated.slice(0, -rawIp.length)}${normalized}`;
  }
  if (updated.includes(`:${rawIp}:`)) {
    updated = updated.replaceAll(`:${rawIp}:`, `:${normalized}:`);
  }
  return updated;
}

export function createRateLimiter({ keyBuilder, limit, windowMs, scope, maxEntries }: RateLimitOptions) {
  const store =
    scope === 'global'
      ? globalStore
      : createStore(maxEntries ?? DEFAULT_MAX_ENTRIES);
  return async function rateLimiter(request: FastifyRequest) {
    const key = scope === 'global' ? keyBuilder(request) : normalizeIpv6InKey(keyBuilder(request), request);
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
