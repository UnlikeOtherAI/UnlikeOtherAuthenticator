import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import { getEnv } from '../config/env.js';
import type { PublicRsaJwk } from '../services/client-jwk.service.js';

type ConfigJwksMod = typeof import('../services/config-jwks.service.js');
type ClientJwkMod = typeof import('../services/client-jwk.service.js');

let cachedConfigJwksMod: ConfigJwksMod | undefined;
let cachedClientJwkMod: ClientJwkMod | undefined;

async function readLegacyEnvJwks(): Promise<PublicRsaJwk[]> {
  if (!getEnv().CONFIG_JWKS_JSON) return [];
  cachedConfigJwksMod ??= await import('../services/config-jwks.service.js');
  return cachedConfigJwksMod.readPublicConfigJwks().keys as unknown as PublicRsaJwk[];
}

async function readDbJwks(): Promise<PublicRsaJwk[]> {
  if (!getEnv().DATABASE_URL) return [];
  cachedClientJwkMod ??= await import('../services/client-jwk.service.js');
  const rows = await cachedClientJwkMod.listActiveJwks();
  return rows.map((row) => cachedClientJwkMod!.jwkToPublic(row.jwk));
}

export function registerConfigJwksRoute(app: FastifyInstance): void {
  let cachedSignature = '';
  let cachedBody: Buffer | undefined;
  let cachedEtag = '';
  app.get('/.well-known/jwks.json', async (request, reply) => {
    const [envKeys, dbKeys] = await Promise.all([readLegacyEnvJwks(), readDbJwks()]);

    const seen = new Set<string>();
    const keys: PublicRsaJwk[] = [];
    for (const key of [...envKeys, ...dbKeys]) {
      if (seen.has(key.kid)) continue;
      seen.add(key.kid);
      keys.push(key);
    }

    const sig = keys.map((k) => `${k.kid}:${k.n}`).join('|');
    if (sig !== cachedSignature || !cachedBody) {
      cachedSignature = sig;
      cachedBody = Buffer.from(JSON.stringify({ keys }), 'utf8');
      cachedEtag = `"${createHash('sha256').update(cachedBody).digest('base64url').slice(0, 22)}"`;
    }

    reply.header('Cache-Control', 'public, max-age=300');
    reply.header('ETag', cachedEtag);
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(cachedEtag)) {
      reply.status(304).send();
      return;
    }
    reply.type('application/json; charset=utf-8').send(cachedBody);
  });
}
