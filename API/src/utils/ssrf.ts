import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent } from 'undici';

import { getEnv } from '../config/env.js';
import { AppError } from './errors.js';

export type PublicDestination = {
  address: string;
  family: 4 | 6;
};

/** A temporary resolver failure establishes neither a safe nor an unsafe destination. */
export class PublicDestinationUnavailableError extends AppError {
  public constructor() {
    super('SERVICE_UNAVAILABLE', 503, 'DESTINATION_DNS_UNAVAILABLE');
  }
}

export function parseHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('BAD_REQUEST', 400);
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new AppError('BAD_REQUEST', 400);
  }

  return url;
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;

  const parsed = parts.map((part) => {
    if (!/^\d{1,3}$/.test(part)) return Number.NaN;
    const num = Number(part);
    return num >= 0 && num <= 255 ? num : Number.NaN;
  });

  return parsed.every((part) => Number.isInteger(part)) ? parsed : null;
}

function isBlockedIpv4(address: string): boolean {
  const parts = parseIpv4(address);
  if (!parts) return true;

  const [a, b, c] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function ipv4PartsToHextets(parts: number[]): [number, number] {
  return [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]];
}

function parseIpv6Part(part: string): number[] | null {
  if (part.includes('.')) {
    const ipv4Parts = parseIpv4(part);
    return ipv4Parts ? ipv4PartsToHextets(ipv4Parts) : null;
  }

  if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
  return [Number.parseInt(part, 16)];
}

function parseIpv6Parts(parts: string[]): number[] | null {
  const hextets: number[] = [];
  for (const part of parts) {
    const parsed = parseIpv6Part(part);
    if (!parsed) return null;
    hextets.push(...parsed);
  }

  return hextets;
}

function expandIpv6(address: string): number[] | null {
  if (isIP(address) !== 6) return null;

  const normalized = address.toLowerCase();
  const compressed = normalized.split('::');
  if (compressed.length > 2) return null;

  const left = compressed[0] ? compressed[0].split(':') : [];
  const right = compressed.length === 2 && compressed[1] ? compressed[1].split(':') : [];
  const leftHextets = parseIpv6Parts(left);
  const rightHextets = parseIpv6Parts(right);
  if (!leftHextets || !rightHextets) return null;

  if (compressed.length === 1) {
    return leftHextets.length === 8 ? leftHextets : null;
  }

  const omittedCount = 8 - leftHextets.length - rightHextets.length;
  if (omittedCount < 1) return null;

  return [...leftHextets, ...Array<number>(omittedCount).fill(0), ...rightHextets];
}

function decodeTrailingIpv4(hextets: number[]): string {
  const high = hextets[6];
  const low = hextets[7];
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

function isIpv4MappedIpv6(hextets: number[]): boolean {
  return hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;
}

function isNat64WellKnownPrefix(hextets: number[]): boolean {
  return (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets.slice(2, 6).every((hextet) => hextet === 0)
  );
}

function isNat64LocalUsePrefix(hextets: number[]): boolean {
  return hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001;
}

function isBlockedIpv6(address: string): boolean {
  const hextets = expandIpv6(address);
  if (!hextets) return true;

  if (isIpv4MappedIpv6(hextets)) {
    return isBlockedIpv4(decodeTrailingIpv4(hextets));
  }

  if (isNat64WellKnownPrefix(hextets) || isNat64LocalUsePrefix(hextets)) return true;

  // Deprecated IPv4-compatible ::/96 (covers ::, ::1, and ::a.b.c.d)
  const isIpv4CompatibleOrLow = hextets.slice(0, 6).every((hextet) => hextet === 0);
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  const isIpv4Translated =
    hextets.slice(0, 4).every((hextet) => hextet === 0) &&
    hextets[4] === 0xffff &&
    hextets[5] === 0;
  // Discard-only 100::/64 (RFC 6666)
  const isDiscardOnly =
    hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0;
  // Teredo 2001::/32 (RFC 4380), Benchmarking 2001:2::/48 (RFC 5180), Documentation 2001:db8::/32
  const isSpecial2001 =
    hextets[0] === 0x2001 &&
    (hextets[1] === 0x0000 ||
      hextets[1] === 0x0db8 ||
      (hextets[1] === 0x0002 && hextets[2] === 0x0000));
  // 6to4 2002::/16 (RFC 3056)
  const is6to4 = hextets[0] === 0x2002;
  const firstHextet = hextets[0];

  return (
    isIpv4CompatibleOrLow ||
    isIpv4Translated ||
    isDiscardOnly ||
    isSpecial2001 ||
    is6to4 ||
    (firstHextet & 0xffc0) === 0xfe80 ||
    (firstHextet & 0xffc0) === 0xfec0 ||
    (firstHextet & 0xfe00) === 0xfc00 ||
    firstHextet >= 0xff00
  );
}

export function stripIpv6Brackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

export function isBlockedIpAddress(address: string): boolean {
  const normalizedAddress = stripIpv6Brackets(address);
  const family = isIP(normalizedAddress);
  if (family === 4) return isBlockedIpv4(normalizedAddress);
  if (family === 6) return isBlockedIpv6(normalizedAddress);
  return true;
}

const DNS_CACHE_TTL_MS = 15_000;
const DNS_CACHE_MAX_ENTRIES = 128;
const dnsDestinationCache = new Map<string, { expiresAt: number; addresses: PublicDestination[] }>();

export async function resolvePublicDestinations(url: URL): Promise<PublicDestination[]> {
  const hostname = stripIpv6Brackets(url.hostname);
  const ipFamily = isIP(hostname);
  if (ipFamily === 4 || ipFamily === 6) {
    if (isBlockedIpAddress(hostname)) {
      throw new AppError('BAD_REQUEST', 400);
    }
    return [{ address: hostname, family: ipFamily }];
  }

  const env = getEnv();
  const useCache = env.NODE_ENV !== 'test' && env.CONFIG_FETCH_KEEP_ALIVE_SECONDS > 0;
  const cacheKey = url.hostname.toLowerCase();
  const now = useCache ? Date.now() : 0;
  if (useCache) {
    const cached = dnsDestinationCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      if (cached.addresses.length && !cached.addresses.some((entry) => isBlockedIpAddress(entry.address))) {
        return cached.addresses;
      }
      dnsDestinationCache.delete(cacheKey);
    } else if (cached) {
      dnsDestinationCache.delete(cacheKey);
    }
  }

  let addresses: PublicDestination[];
  try {
    const resolved = await lookup(url.hostname, { all: true, verbatim: true });
    addresses = resolved.map((entry) => {
      if (entry.family !== 4 && entry.family !== 6) {
        throw new AppError('BAD_REQUEST', 400);
      }
      return { address: entry.address, family: entry.family };
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EAI_AGAIN') {
      throw new PublicDestinationUnavailableError();
    }
    throw new AppError('BAD_REQUEST', 400);
  }

  if (!addresses.length || addresses.some((entry) => isBlockedIpAddress(entry.address))) {
    throw new AppError('BAD_REQUEST', 400);
  }

  if (useCache) {
    if (dnsDestinationCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsDestinationCache.keys().next().value;
      if (oldest !== undefined) dnsDestinationCache.delete(oldest);
    }
    dnsDestinationCache.set(cacheKey, { expiresAt: now + DNS_CACHE_TTL_MS, addresses });
  }

  return addresses;
}

export function createPinnedAgent(
  url: URL,
  destination: PublicDestination,
  options: { keepAliveTimeoutMs?: number } = {},
): Agent {
  const servername = isIP(stripIpv6Brackets(url.hostname)) ? undefined : url.hostname;

  return new Agent({
    ...(options.keepAliveTimeoutMs ? { keepAliveTimeout: options.keepAliveTimeoutMs } : {}),
    connect: {
      ...(servername ? { servername } : {}),
      lookup: (_hostname, options, callback) => {
        if (options && (options as { all?: boolean }).all) {
          (callback as (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void)(
            null,
            [{ address: destination.address, family: destination.family }],
          );
          return;
        }
        callback(null, destination.address, destination.family);
      },
    },
  });
}

const MAX_KEPT_AGENTS = 32;
const keptAgents = new Map<string, Agent>();

function keptAgentKey(url: URL, destination: PublicDestination): string {
  return `${url.hostname}\n${destination.family}\n${destination.address}`;
}

/**
 * A pinned agent that outlives one request, so repeated requests to one host at one vetted
 * address reuse its connection instead of paying TCP and TLS setup every time.
 *
 * Keyed by hostname and address: the caller still resolves and vets the destination before
 * every request, and a host that resolves elsewhere gets a different agent, so a kept agent can
 * only ever dial the address that passed the guard for its key. Callers must release every
 * response body and must NOT close what this returns; {@link dropKeptPinnedAgent} discards one
 * whose connection failed.
 */
export function keptPinnedAgent(
  url: URL,
  destination: PublicDestination,
  keepAliveTimeoutMs: number,
): Agent {
  const key = keptAgentKey(url, destination);
  const existing = keptAgents.get(key);
  if (existing) {
    // Refresh recency so the eviction below drops genuinely cold entries.
    keptAgents.delete(key);
    keptAgents.set(key, existing);
    return existing;
  }

  const agent = createPinnedAgent(url, destination, { keepAliveTimeoutMs });
  keptAgents.set(key, agent);
  if (keptAgents.size > MAX_KEPT_AGENTS) {
    const oldest = keptAgents.keys().next();
    if (!oldest.done) {
      const evicted = keptAgents.get(oldest.value);
      keptAgents.delete(oldest.value);
      if (evicted) void closeSsrfAgent(evicted);
    }
  }
  return agent;
}

/** Forget the kept agent for this host and address and tear its sockets down. */
export async function dropKeptPinnedAgent(url: URL, destination: PublicDestination): Promise<void> {
  const key = keptAgentKey(url, destination);
  const agent = keptAgents.get(key);
  if (!agent) return;
  keptAgents.delete(key);
  await closeSsrfAgent(agent, 0);
}

/**
 * Upper bound on the graceful phase of {@link closeSsrfAgent}. Long enough for a healthy agent
 * whose response was fully consumed, short enough that a stalled peer cannot hold a request.
 */
const SSRF_AGENT_CLOSE_GRACE_MS = 250;

/**
 * Close a pinned agent without ever blocking the caller indefinitely.
 *
 * `Agent.close()` is *graceful*: it waits for every in-flight request on that agent to finish. A
 * peer that sends response headers and then never ends the body keeps its request active forever,
 * so an abandoned response body used to make this await — which every SSRF-guarded fetch runs in a
 * `finally` — never settle, stranding the whole HTTP request that triggered it. Callers must still
 * release response bodies; this is the backstop that makes a missed release survivable.
 */
export async function closeSsrfAgent(
  agent: Agent,
  graceMs = SSRF_AGENT_CLOSE_GRACE_MS,
): Promise<void> {
  const graceful = (async () => {
    try {
      await agent.close();
    } catch {
      // Ignore close failures; fetch errors are handled separately.
    }
    return true;
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
  });

  try {
    if (await Promise.race([graceful, grace])) return;
  } finally {
    if (timer) clearTimeout(timer);
  }

  // The graceful close did not settle in time. Force every socket on this agent down; `destroy()`
  // always settles and also unblocks the still-pending `close()` above.
  try {
    await agent.destroy();
  } catch {
    // Ignore destroy failures; fetch errors are handled separately.
  }
}
