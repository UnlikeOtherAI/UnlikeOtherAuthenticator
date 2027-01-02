import type { KeyLike } from 'jose';
import { z } from 'zod';

import { getEnv, getPublicBaseUrl, requireEnv } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { importClientJwkKey, parsePublicRsaJwk } from './client-jwk.service.js';

const privateJwkMembers = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'] as const;

const PublicConfigJwkSchema = z.record(z.string(), z.unknown()).superRefine((key, ctx) => {
  for (const member of privateJwkMembers) {
    if (member in key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `private JWK member ${member} is not allowed`,
        path: [member],
      });
    }
  }

  if (key.kty !== 'RSA') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'config JWK must be an RSA public key',
      path: ['kty'],
    });
  }

  for (const member of ['kid', 'n', 'e'] as const) {
    if (typeof key[member] !== 'string' || !key[member].trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${member} is required`,
        path: [member],
      });
    }
  }

  if (key.alg !== undefined && key.alg !== 'RS256') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'config JWK alg must be RS256',
      path: ['alg'],
    });
  }

  if (key.use !== undefined && key.use !== 'sig') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'config JWK use must be sig',
      path: ['use'],
    });
  }
});

const PublicConfigJwksSchema = z
  .object({
    keys: z.array(PublicConfigJwkSchema).min(1),
  })
  .passthrough();

export type PublicConfigJwks = z.infer<typeof PublicConfigJwksSchema>;

let cachedRawConfigJwks: string | undefined;
let cachedParsedConfigJwks: PublicConfigJwks | undefined;

export function readPublicConfigJwks(): PublicConfigJwks {
  const { CONFIG_JWKS_JSON } = requireEnv('CONFIG_JWKS_JSON');
  if (CONFIG_JWKS_JSON === cachedRawConfigJwks && cachedParsedConfigJwks) {
    return cachedParsedConfigJwks;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(CONFIG_JWKS_JSON);
  } catch {
    throw new AppError('INTERNAL', 500, 'CONFIG_JWKS_JSON_INVALID');
  }

  const result = PublicConfigJwksSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError('INTERNAL', 500, 'CONFIG_JWKS_JSON_INVALID');
  }

  cachedRawConfigJwks = CONFIG_JWKS_JSON;
  cachedParsedConfigJwks = result.data;
  return result.data;
}

/**
 * When `jwksUrl` points to this service's own `/.well-known/jwks.json` and `CONFIG_JWKS_JSON`
 * carries `kid`, resolve the RSA public key in-process without a loopback HTTP fetch.
 */
export async function findLocalEnvConfigJwkForUrl(
  jwksUrl: string,
  kid: string,
): Promise<KeyLike | null> {
  const env = getEnv();
  if (!env.CONFIG_JWKS_JSON || !kid) return null;
  const selfJwksUrl = `${getPublicBaseUrl(env).replace(/\/+$/, '')}/.well-known/jwks.json`;
  if (jwksUrl.trim() !== selfJwksUrl) return null;
  try {
    const jwks = readPublicConfigJwks();
    const match = jwks.keys.find((entry) => entry.kid === kid);
    if (!match) return null;
    return await importClientJwkKey(parsePublicRsaJwk(match));
  } catch {
    return null;
  }
}
