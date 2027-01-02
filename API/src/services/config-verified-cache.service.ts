import { createHash } from 'node:crypto';
import type { JWTPayload } from 'jose';

import { getAdminAuthDomain } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { containsSecretValue } from './config-secret-scan.service.js';
import { validateConfigFields, type ClientConfig } from './config.service.js';

const MAX_ENTRIES = 64;
const parsedConfigCache = new Map<string, ClientConfig>();

function cacheKey(configJwt: string, sharedSecret: string, adminDomain: string): string {
  return createHash('sha256')
    .update(configJwt)
    .update('\0')
    .update(sharedSecret)
    .update('\0')
    .update(adminDomain)
    .digest('base64url');
}

/**
 * Pure deterministic memoization of secret-scan + Zod schema parsing for an
 * already-fetched and signature-verified config JWT.
 *
 * Security invariant (brief §22.2/§22.4): callers MUST still fetch the config
 * JWT and verify its live signature, key status, and expiry on every request
 * before invoking this helper.
 */
function cloneClientConfig(config: ClientConfig): ClientConfig {
  return Array.isArray(config.redirect_urls)
    ? { ...config, redirect_urls: [...config.redirect_urls] }
    : { ...config };
}

export function parseVerifiedConfigJwtPayload(params: {
  configJwt: string;
  payload: JWTPayload;
  sharedSecret: string;
}): ClientConfig {
  const useCache = process.env.NODE_ENV !== 'test';
  const key = useCache
    ? cacheKey(params.configJwt, params.sharedSecret, getAdminAuthDomain())
    : '';
  if (useCache) {
    const cached = parsedConfigCache.get(key);
    if (cached) {
      // Refresh LRU order and return a fresh top-level copy so callers cannot mutate cache state.
      parsedConfigCache.delete(key);
      parsedConfigCache.set(key, cached);
      return cloneClientConfig(cached);
    }
  }

  if (containsSecretValue(params.payload, params.sharedSecret)) {
    throw new AppError('BAD_REQUEST', 400, 'CONFIG_PAYLOAD_SECRET_REJECTED');
  }

  const validated = validateConfigFields(params.payload);
  if (useCache) {
    if (parsedConfigCache.size >= MAX_ENTRIES) {
      const oldest = parsedConfigCache.keys().next().value;
      if (oldest !== undefined) parsedConfigCache.delete(oldest);
    }
    parsedConfigCache.set(key, validated);
  }
  return cloneClientConfig(validated);
}
