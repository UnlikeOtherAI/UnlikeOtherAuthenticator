import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

import { type JWK, type KeyLike, SignJWT, importJWK } from 'jose';

import { getEnv } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import {
  parsePrivateRs256Jwk,
  parsePublicRs256Jwks,
  privateRs256JwkMatchesPublicJwks,
} from '../utils/rs256-jwk.js';

const ALGORITHM = 'RS256';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * The RS256 signer for the user access token relying parties receive.
 *
 * This exists because the default HS256 token is signed with `SHARED_SECRET`,
 * which is also the domain-hash secret, the refresh-token HMAC pepper, and the
 * signing key for the login_token / 2FA / social bridge tokens. Handing a
 * relying party the key to verify that token would hand it the key to mint one
 * for any user of any domain. The token is therefore unverifiable by design, not
 * by omission — the only fix is a signature the public half of which is safe to
 * publish.
 *
 * A dedicated key pair, not a reuse of the confidential resource-token signer:
 * the estate already keeps tariff snapshots and Ledger assertions on separate
 * trust surfaces, and a user session token is a third audience.
 */
type LoadedKey = {
  privateKey: KeyLike;
  kid: string;
  publicJwks: { keys: JWK[] };
  publicKeyByKid: Map<string, KeyObject>;
  singlePublicKey: KeyObject | undefined;
};

let cachedKey: LoadedKey | undefined;

async function loadKey(): Promise<LoadedKey> {
  if (cachedKey) return cachedKey;
  const env = getEnv();
  const privateRaw = env.USER_ACCESS_TOKEN_PRIVATE_JWK;
  const publicRaw = env.USER_ACCESS_TOKEN_PUBLIC_JWKS_JSON;
  if (!privateRaw || !publicRaw) {
    throw new AppError('INTERNAL', 500, 'USER_ACCESS_TOKEN_SIGNING_DISABLED');
  }
  const parsedPrivate = parsePrivateRs256Jwk(privateRaw);
  const parsedPublic = parsePublicRs256Jwks(publicRaw);
  if (!parsedPrivate || !parsedPublic || !privateRs256JwkMatchesPublicJwks(privateRaw, publicRaw)) {
    throw new AppError('INTERNAL', 500, 'USER_ACCESS_TOKEN_KEY_INVALID');
  }
  try {
    const privateKey = (await importJWK(parsedPrivate.jwk, ALGORITHM)) as KeyLike;
    const publicKeyByKid = new Map<string, KeyObject>();
    let singlePublicKey: KeyObject | undefined;
    for (const key of parsedPublic.keys) {
      const keyObj = createPublicKey({ key: key as unknown as JsonWebKey, format: 'jwk' });
      if (keyObj.asymmetricKeyType !== 'rsa') {
        throw new Error('non-rsa public key');
      }
      if (typeof key.kid === 'string') {
        publicKeyByKid.set(key.kid, keyObj);
      }
      singlePublicKey = keyObj;
    }
    if (parsedPublic.keys.length !== 1) {
      singlePublicKey = undefined;
    }
    const publicJwks = { keys: parsedPublic.keys };
    cachedKey = {
      privateKey,
      kid: parsedPrivate.kid,
      publicJwks,
      publicKeyByKid,
      singlePublicKey,
    };
    return cachedKey;
  } catch {
    throw new AppError('INTERNAL', 500, 'USER_ACCESS_TOKEN_KEY_INVALID');
  }
}

export function resetUserAccessTokenKeyCache(): void {
  cachedKey = undefined;
}

export async function preloadUserAccessTokenSigningKey(): Promise<void> {
  await loadKey();
}

/** Current and retired verification keys, published so relying parties can check
 *  a signature instead of decoding and trusting. */
export async function getUserAccessTokenPublicJwks(): Promise<{ keys: JWK[] }> {
  const { keys } = (await loadKey()).publicJwks;
  return { keys: keys.map((key) => ({ ...key })) };
}

/**
 * Sign an access token RS256. Claims, `iss`, `aud`, `sub` and TTL are supplied by
 * the caller and are deliberately identical to the HS256 form — only the
 * signature and the `kid` header differ, so a relying party that already decodes
 * the token keeps working unchanged and one that starts verifying needs no other
 * change.
 */
export async function signUserAccessTokenRs256(params: {
  payload: Record<string, unknown>;
  issuer: string;
  audience: string;
  subject: string;
  ttl: string | number;
}): Promise<string> {
  const { privateKey, kid } = await loadKey();
  return new SignJWT(params.payload)
    .setProtectedHeader({ alg: ALGORITHM, kid, typ: 'JWT' })
    .setIssuer(params.issuer)
    .setAudience(params.audience)
    .setSubject(params.subject)
    .setIssuedAt()
    .setExpirationTime(params.ttl)
    .sign(privateKey);
}

function parseJsonObjectBase64Url(segment: string): Record<string, unknown> {
  if (!BASE64URL_RE.test(segment)) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }
  const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Verify an RS256 access token against the published set.
 *
 * The key material comes only from the JWKS and the algorithm list is pinned to
 * RS256, so a token whose header claims HS256 can never be verified here with a
 * public key, and the shared secret is never reachable from this path. That
 * separation is what keeps accepting two algorithms from becoming an
 * algorithm-confusion downgrade.
 */
export async function verifyUserAccessTokenRs256(
  token: string,
  options: { issuer: string; audience: string; clockTolerance: number },
): Promise<Record<string, unknown>> {
  const loaded = await loadKey();

  const firstDot = token.indexOf('.');
  if (firstDot <= 0) throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  const secondDot = token.indexOf('.', firstDot + 1);
  if (secondDot <= firstDot + 1 || token.indexOf('.', secondDot + 1) !== -1) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const headerB64 = token.slice(0, firstDot);
  const payloadB64 = token.slice(firstDot + 1, secondDot);
  const sigB64 = token.slice(secondDot + 1);
  if (!sigB64 || !BASE64URL_RE.test(sigB64)) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const header = parseJsonObjectBase64Url(headerB64);
  if (header.alg !== ALGORITHM || header.crit !== undefined) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const publicKey =
    typeof header.kid === 'string'
      ? loaded.publicKeyByKid.get(header.kid)
      : header.kid === undefined
        ? loaded.singlePublicKey
        : undefined;
  if (!publicKey) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const signatureValid = verify(
    'RSA-SHA256',
    Buffer.from(token.slice(0, secondDot), 'ascii'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!signatureValid) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const payload = parseJsonObjectBase64Url(payloadB64);
  if (payload.iss !== options.issuer) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }
  const aud = payload.aud;
  const audMatch =
    aud === options.audience ||
    (Array.isArray(aud) && aud.some((entry) => entry === options.audience));
  if (!audMatch) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }
    if (payload.exp + options.clockTolerance <= nowSec) {
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }
    if (payload.nbf - options.clockTolerance > nowSec) {
      throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
    }
  }

  return payload;
}
