import { Resolver } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

import type { Env } from './env.js';

type Deployment = Pick<Env, 'PUBLIC_BASE_URL' | 'AUTH_SERVICE_IDENTIFIER' | 'ADMIN_AUTH_DOMAIN' | 'TRUST_PROXY' | 'NODE_ENV'>;
type DockerDns = { resolve4(name: string): Promise<string[]>; reverse(address: string): Promise<string[]> };

function dockerResolver(): DockerDns {
  const resolver = new Resolver({ timeout: 500, tries: 1 });
  resolver.setServers(['127.0.0.11']);
  return resolver;
}

async function edgePeer(dns: DockerDns): Promise<string | null> {
  // The deploy receiver uses the container name. Require Docker's network-
  // qualified reverse record too, since other services can have aliases.
  const addresses = await dns.resolve4('caddy');
  if (addresses.length !== 1) return null;
  const [ip] = addresses;
  if (!ip || !isIPv4(ip) || !/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)) return null;
  const names = await dns.reverse(ip);
  return names.length === 1 && names[0]?.replace(/\.$/, '') === 'caddy.edge' ? ip : null;
}

// The trusted renderer supplies the local-ingress default when there is no
// environment override. These three deployments share the managed caddy.edge peer.
export function devCaddyProxy(env: Deployment, resolver = dockerResolver) {
  const host = env.AUTH_SERVICE_IDENTIFIER;
  if (!host || !['dev-auth.cadeom.com', 'staging-auth.cadeom.com', 'auth.cadeom.com'].includes(host)) return null;
  if (env.NODE_ENV !== 'production' || env.PUBLIC_BASE_URL !== 'https://' + host ||
      env.ADMIN_AUTH_DOMAIN !== host ||
      env.TRUST_PROXY !== 'loopback,linklocal') return null;

  const dns = resolver();
  let current: string | null | undefined;
  let expiresAt = 0;
  let pending: Promise<void> | undefined;
  async function refresh(log: FastifyBaseLogger) {
    const next = await edgePeer(dns).catch(() => null);
    if (next !== current) {
      if (next) log.info('Caddy peer verified on edge');
      else log.warn('Caddy peer unavailable or ambiguous. Ignoring forwarded addresses');
    }
    current = next;
    expiresAt = Date.now() + 5000;
  }
  async function ensureCurrent(log: FastifyBaseLogger) {
    if (Date.now() >= expiresAt) {
      pending ??= refresh(log).finally(() => { pending = undefined; });
      await pending;
    }
  }
  return {
    ensureCurrent,
    async onRequest(request: FastifyRequest) {
      await ensureCurrent(request.log);
      // Fastify reads ip through a getter. Keep its decision for this request
      // even if a slow login finishes after the next DNS refresh.
      Object.defineProperty(request, 'ip', { value: request.ip });
    },
    trustProxy(address: string, hop: number) {
      return hop === 0 && !!current && Date.now() < expiresAt &&
        (address === current || address === '::ffff:' + current);
    },
  };
}
