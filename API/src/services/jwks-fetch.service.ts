import { fetch as undiciFetch, type Agent } from 'undici';

import { getEnv } from '../config/env.js';
import { clientServiceContainsUrl } from '../utils/client-service.js';
import { AppError } from '../utils/errors.js';
import {
  closeSsrfAgent,
  createPinnedAgent,
  dropKeptPinnedAgent,
  keptPinnedAgent,
  parseHttpsUrl,
  PublicDestinationUnavailableError,
  resolvePublicDestinations,
  type PublicDestination,
} from '../utils/ssrf.js';
import { parsePublicRsaJwks, type PublicRsaJwks } from './client-jwk.service.js';

const DEFAULT_JWKS_FETCH_TIMEOUT_MS = 5_000;
const MAX_JWKS_RESPONSE_BYTES = 64 * 1024;
const MAX_JWKS_FETCH_REDIRECTS = 3;

/** Verification could not consult its keys; this proves no credential refusal. */
export class PartnerJwksUnavailableError extends AppError {
  public constructor() {
    super('SERVICE_UNAVAILABLE', 503, 'INTEGRATION_JWKS_UNAVAILABLE');
  }
}

async function cancelResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore cancellation failures while rejecting or redirecting.
  }
}

async function readBodyWithLimit(res: Response): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_JWKS_RESPONSE_BYTES) {
        await reader.cancel();
        throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fetch a partner JWKS document over HTTPS with SSRF protection.
 * Reuses the same IP-allowlist, DNS pinning, redirect cap, and size limits as the
 * config-JWT fetch pipeline. Returns a validated public-RSA JWKS (rejects any
 * private member or non-RSA key).
 */
export async function fetchPartnerJwks(
  jwksUrl: string,
  opts?: { timeoutMs?: number; expectedHost?: string },
): Promise<PublicRsaJwks> {
  let url: URL;
  try {
    url = parseHttpsUrl(jwksUrl);
  } catch {
    throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_URL_INVALID');
  }

  const expectedHost = opts?.expectedHost;
  if (expectedHost && !clientServiceContainsUrl(expectedHost, jwksUrl)) {
    throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_HOST_MISMATCH');
  }

  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_JWKS_FETCH_TIMEOUT_MS;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    redirectLoop:
    for (let redirectCount = 0; redirectCount <= MAX_JWKS_FETCH_REDIRECTS; redirectCount++) {
      let destinations;
      try {
        destinations = await resolvePublicDestinations(url);
      } catch (error) {
        if (error instanceof PublicDestinationUnavailableError) throw new PartnerJwksUnavailableError();
        throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_DESTINATION_REJECTED');
      }

      let lastNetworkError: unknown;

      for (const destination of destinations) {
        const keepAliveMs = getEnv().CONFIG_FETCH_KEEP_ALIVE_SECONDS * 1000;
        let connection: { agent: Agent; kept: boolean } =
          keepAliveMs > 0
            ? { agent: keptPinnedAgent(url, destination, keepAliveMs), kept: true }
            : { agent: createPinnedAgent(url, destination), kept: false };
        const doFetch = (agent: Agent) =>
          undiciFetch(url.toString(), {
            method: 'GET',
            headers: { accept: 'application/json, application/jwk-set+json' },
            redirect: 'manual',
            signal: controller.signal,
            dispatcher: agent,
          });
        try {
          let res;
          try {
            res = await doFetch(connection.agent);
          } catch (error) {
            if (!connection.kept || controller.signal.aborted) throw error;
            await dropKeptPinnedAgent(url, destination);
            connection = { agent: keptPinnedAgent(url, destination, keepAliveMs), kept: true };
            res = await doFetch(connection.agent);
          }

          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const location = res.headers.get('location');
            await cancelResponseBody(res);
            if (!location || redirectCount === MAX_JWKS_FETCH_REDIRECTS) {
              throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_TOO_MANY_REDIRECTS');
            }
            let nextUrl: URL;
            try {
              nextUrl = parseHttpsUrl(new URL(location, url).toString());
            } catch {
              throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_REDIRECT_REJECTED');
            }
            // Defence against a partner server with an open-redirect endpoint or
            // attacker-controlled Location header: the fetched JWKS must stay on
            // the host that was bound to the config JWT's `domain` claim. Otherwise
            // an attacker with `evil.com`-controlled keys could substitute them
            // after the caller's host-match check and before signature verification.
            if (expectedHost && !clientServiceContainsUrl(expectedHost, nextUrl.href)) {
              throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_HOST_MISMATCH');
            }
            url = nextUrl;
            continue redirectLoop;
          }

          if (!res.ok) {
            await cancelResponseBody(res);
            if (res.status >= 500 || res.status === 408 || res.status === 429) {
              throw new PartnerJwksUnavailableError();
            }
            throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_HTTP_STATUS_REJECTED');
          }

          const buffer = await readBodyWithLimit(res);
          const text = buffer.toString('utf8').trim();
          if (!text) {
            throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_EMPTY');
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_NOT_JSON');
          }

          return parsePublicRsaJwks(parsed);
        } catch (err) {
          if (err instanceof AppError) throw err;
          lastNetworkError = err;
        } finally {
          if (!connection.kept) await closeSsrfAgent(connection.agent);
        }
      }

      if (lastNetworkError) {
        throw new PartnerJwksUnavailableError();
      }
    }

    throw new AppError('BAD_REQUEST', 400, 'INTEGRATION_JWKS_TOO_MANY_REDIRECTS');
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new PartnerJwksUnavailableError();
  } finally {
    clearTimeout(timeoutId);
  }
}
