import type { FastifyInstance } from 'fastify';

import { getEnv } from '../config/env.js';
import type { PublicRsaJwk } from '../services/client-jwk.service.js';

const configJwksResponseSchema = {
  type: 'object',
  required: ['keys'],
  properties: {
    keys: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
} as const;

async function readLegacyEnvJwks(): Promise<PublicRsaJwk[]> {
  if (!getEnv().CONFIG_JWKS_JSON) return [];
  const { readPublicConfigJwks } = await import('../services/config-jwks.service.js');
  return readPublicConfigJwks().keys as unknown as PublicRsaJwk[];
}

async function readDbJwks(): Promise<PublicRsaJwk[]> {
  if (!getEnv().DATABASE_URL) return [];
  const { listActiveJwks, jwkToPublic } = await import('../services/client-jwk.service.js');
  const rows = await listActiveJwks();
  return rows.map((row) => jwkToPublic(row.jwk));
}

export function registerConfigJwksRoute(app: FastifyInstance): void {
  app.get(
    '/.well-known/jwks.json',
    { schema: { response: { 200: configJwksResponseSchema } } },
    async (_request, reply) => {
      const [envKeys, dbKeys] = await Promise.all([readLegacyEnvJwks(), readDbJwks()]);

      const seen = new Set<string>();
      const keys: PublicRsaJwk[] = [];
      for (const key of [...envKeys, ...dbKeys]) {
        if (seen.has(key.kid)) continue;
        seen.add(key.kid);
        keys.push(key);
      }

      reply.header('Cache-Control', 'public, max-age=300');
      reply.type('application/json; charset=utf-8').send({ keys });
    },
  );
}
