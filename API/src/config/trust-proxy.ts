import { isIP } from 'node:net';

import type { Env } from './env.js';

const DEFAULT_TRUST_PROXY = ['loopback', 'linklocal'];
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidProxyEntry(entry: string): boolean {
  if (NAMED_RANGES.has(entry)) return true;
  if (!entry || entry === '0.0.0.0/0' || entry === '::/0') return false;

  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const version = isIP(parts[0]);
  if (!version) return false;
  if (parts.length === 1) return true;
  if (!/^(0|[1-9]\d*)$/.test(parts[1])) return false;
  const prefix = Number(parts[1]);
  return prefix >= 1 && prefix <= (version === 4 ? 32 : 128);
}

export function resolveTrustProxy(env: Pick<Env, 'TRUST_PROXY'>): string[] {
  const configured = env.TRUST_PROXY?.trim();
  if (!configured) return [...DEFAULT_TRUST_PROXY];

  const entries = configured.split(',').map((entry) => entry.trim());
  if (entries.some((entry) => !isValidProxyEntry(entry))) {
    throw new Error('TRUST_PROXY must contain only proxy IPs, CIDRs, or named ranges; wildcards and hop counts are not allowed');
  }
  return entries;
}
