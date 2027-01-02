/**
 * Domain hash auth — middleware contract
 *
 * This module exposes two guards. They are NOT interchangeable; pick the one
 * that matches the trust source the route actually has.
 *
 * 1) `requireDomainHashAuthForDomainQuery` (default export)
 *    - Intended for routes that take `?domain=<host>` as a query parameter and
 *      have NOT yet verified a signed config (i.e. `configVerifier` has not
 *      run, or runs AFTER this guard).
 *    - Domain resolution order: `request.query.domain` first; falls back to
 *      `request.config?.domain` only if the query did not supply one. In
 *      practice every current caller supplies the query param up-front and the
 *      fallback never fires, but the fallback is preserved as a safety net for
 *      future post-config callers.
 *    - The domain is NOT read from URL path params anywhere — claims of a
 *      `:domain` path-param source are incorrect.
 *
 * 2) `requireDomainHashAuth`
 *    - Intended for routes where `configVerifier` has already run and the
 *      verified config carries the trusted domain. The bearer token in
 *      `Authorization` is checked against that verified domain.
 *    - If the request also passes `?domain=`, it must match the verified
 *      config domain exactly, otherwise the request is rejected with 401.
 *      This prevents an attacker from confusing the two trust sources.
 *
 * Both helpers share `verifyDomainHashAuth`, which performs the actual
 * digest comparison via `verifyDomainAuthToken` in
 * `services/domain-secret.service.ts`. The security-relevant comparison logic
 * (constant-time hex equality) lives there, NOT in this file.
 */
import type { FastifyRequest } from 'fastify';

import { getEnv } from '../config/env.js';
import * as domainSecretService from '../services/domain-secret.service.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';

type RequestWithConfig = FastifyRequest & {
  config?: {
    domain?: string;
  };
};

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * **This is the caller's live domain-hash bearer token, not an identifier.**
     * `verifyDomainAuthToken` returns `clientId: clientHash` — the 64-hex credential exactly as it
     * arrived in `Authorization`. It is full system trust for that domain (brief §24.10), so it
     * must never be persisted, logged, put in an audit row, or returned in a response. The database
     * itself only ever stores its digest plus a 12-char prefix, and every operator-facing surface
     * masks it as `sha256:<12 chars>…`. Use `domainAuthClientDomainId` whenever you want to *name*
     * the calling backend.
     */
    domainAuthClientId?: string;
    /** `ClientDomain.id` — a plain row cuid, stable across secret rotation and safe to record. */
    domainAuthClientDomainId?: string;
  }
}

function normalizeDomainInput(rawDomain: unknown): string | undefined {
  if (typeof rawDomain !== 'string') {
    return undefined;
  }

  const value = normalizeDomain(rawDomain);
  return value || undefined;
}

function resolveDomain(request: FastifyRequest): string | undefined {
  const queryDomain = (request.query as { domain?: unknown } | undefined)?.domain;
  return normalizeDomainInput(queryDomain) || normalizeDomainInput(request.config?.domain);
}

function resolveVerifiedConfigDomain(request: RequestWithConfig): string | undefined {
  const configDomain = normalizeDomainInput(request.config?.domain);
  const queryDomain = (request.query as { domain?: unknown } | undefined)?.domain;
  const normalizedQueryDomain = normalizeDomainInput(queryDomain);

  if (configDomain && normalizedQueryDomain && normalizedQueryDomain !== configDomain) {
    throw new AppError('UNAUTHORIZED', 401);
  }

  return configDomain;
}

function getAuthorizationToken(request: FastifyRequest) {
  const token = request.headers.authorization;
  if (token !== undefined) return token;

  const fallback = request.headers.Authorization;
  return typeof fallback === 'string' ? fallback : undefined;
}

function parseAuthHeader(value: unknown) {
  if (!value) {
    return undefined;
  }

  const asString = Array.isArray(value) ? value[0] : value;
  const token = asString?.trim();
  if (!token) {
    return undefined;
  }

  return token.toLowerCase().startsWith('bearer ') ? token.slice('bearer '.length).trim() : token;
}

async function domainHashAuth(request: RequestWithConfig) {
  const domain = resolveDomain(request);
  if (!domain) {
    throw new AppError('BAD_REQUEST', 400);
  }

  await verifyDomainHashAuth(request, domain);
}

const DOMAIN_HASH_TOKEN_PATTERN = /^[a-f0-9]{64}$/i;
const PRE_VERIFIED_DOMAIN_AUTH = Symbol('uoa.preVerifiedDomainAuth');

type PreVerifiedDomainAuth = {
  domain: string;
  token: string;
  result: domainSecretService.DomainAuthResult;
};

type RequestWithPreVerified = RequestWithConfig & {
  [PRE_VERIFIED_DOMAIN_AUTH]?: PreVerifiedDomainAuth;
};

async function domainHashAuthForVerifiedConfig(request: RequestWithPreVerified) {
  if (!request.config) {
    // Pre-config fast-fail path: reject missing, malformed, or unknown domain-hash bearers
    // before `configVerifier` spends bulkhead slots or performs outbound HTTPS fetches.
    // Never populate `domainAuthClientId` / `domainAuthClientDomainId` here — only the
    // post-config pass binds caller identity to the verified config domain.
    const token = parseAuthHeader(getAuthorizationToken(request));
    if (!token || !DOMAIN_HASH_TOKEN_PATTERN.test(token)) {
      throw new AppError('UNAUTHORIZED', 401);
    }
    const queryDomain = normalizeDomainInput(
      (request.query as { domain?: unknown } | undefined)?.domain,
    );
    if (queryDomain) {
      const result = await domainSecretService.verifyDomainAuthToken({ domain: queryDomain, token });
      request[PRE_VERIFIED_DOMAIN_AUTH] = { domain: queryDomain, token, result };
      return;
    }
    if (getEnv().DATABASE_URL) {
      if (typeof domainSecretService.findActiveDomainAuthToken === 'function') {
        const result = await domainSecretService.findActiveDomainAuthToken(token);
        if (!result) {
          throw new AppError('UNAUTHORIZED', 401);
        }
        request[PRE_VERIFIED_DOMAIN_AUTH] = { domain: result.domain, token, result };
      } else if (typeof domainSecretService.hasActiveDomainAuthToken === 'function') {
        const active = await domainSecretService.hasActiveDomainAuthToken(token);
        if (!active) {
          throw new AppError('UNAUTHORIZED', 401);
        }
      }
    }
    return;
  }

  const domain = resolveVerifiedConfigDomain(request);
  if (!domain) {
    throw new AppError('BAD_REQUEST', 400);
  }

  await verifyDomainHashAuth(request, domain);
}

async function verifyDomainHashAuth(request: RequestWithPreVerified, domain: string) {
  const token = parseAuthHeader(getAuthorizationToken(request));

  if (!token) {
    throw new AppError('UNAUTHORIZED', 401);
  }

  const preVerified = request[PRE_VERIFIED_DOMAIN_AUTH];
  if (preVerified && preVerified.token === token && preVerified.domain === domain) {
    request.domainAuthClientId = preVerified.result.clientId;
    request.domainAuthClientDomainId = preVerified.result.clientDomainId;
    return;
  }

  const result = await domainSecretService.verifyDomainAuthToken({ domain, token });
  request.domainAuthClientId = result.clientId;
  request.domainAuthClientDomainId = result.clientDomainId;
}

export function requireDomainHashAuthForDomainQuery(): typeof domainHashAuth;
export function requireDomainHashAuthForDomainQuery(request: RequestWithConfig): Promise<void>;
export function requireDomainHashAuthForDomainQuery(
  request?: RequestWithConfig,
): Promise<void> | typeof domainHashAuth {
  if (request) {
    return domainHashAuth(request);
  }

  return domainHashAuth;
}

export const requireDomainHashAuth = (request: RequestWithConfig): Promise<void> => {
  return domainHashAuthForVerifiedConfig(request);
};

export default requireDomainHashAuthForDomainQuery;
