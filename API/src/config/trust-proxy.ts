import type { Env } from './env.js';

const DEFAULT_TRUST_PROXY = ['loopback', 'linklocal'];

export function resolveTrustProxy(env: Pick<Env, 'TRUST_PROXY'>): string[] {
  const configured = env.TRUST_PROXY?.trim();
  if (!configured) return [...DEFAULT_TRUST_PROXY];

  const entries = configured.split(',').map((entry) => entry.trim());
  if (entries.some((entry) => !entry)) {
    throw new Error('TRUST_PROXY must be a comma-separated list of proxy IPs, CIDRs, or named ranges');
  }
  return entries;
}
