import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

import {
  clearSettledFailures,
  createRateLimiter,
  normalizeRateLimitIp,
  reserveAttempt,
} from '../../middleware/rate-limiter.js';
import { isAppError } from '../../utils/errors.js';

const MINUTE = 60_000;
const shared = new WeakMap<FastifyRequest, ReturnType<typeof reserveAttempt>>();

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Keep malformed requests and unsuccessful guesses charged to the peer.
// A valid credential refunds only its own reservation, never another user's.
export function sharedAttemptLimit(prefix: string, limit: number, windowMs: number) {
  return async (request: FastifyRequest) => {
    shared.set(
      request,
      reserveAttempt(prefix + ':ip:' + normalizeRateLimitIp(request.ip), limit, windowMs, 'ip'),
    );
  };
}

export function releaseSharedAttempt(request: FastifyRequest): void {
  shared.get(request)?.('success');
  shared.delete(request);
}

type Credential = 'password' | 'verify' | 'enroll';

function attemptKey(kind: Credential, identity: string): string {
  return 'auth:' + kind + ':identity:' + digest(identity);
}

export function clearCredentialFailures(kind: Credential, identity: string): void {
  clearSettledFailures(attemptKey(kind, identity));
}

// The password identity is resolved from the verified config, including the
// first-party Admin grant. Factor checks use the signed challenge's user ID,
// so asking for another challenge cannot reset failed guesses.
export async function checkCredential<T>(
  request: FastifyRequest,
  kind: Credential,
  identity: string,
  check: () => Promise<T>,
): Promise<T> {
  const settle = reserveAttempt(attemptKey(kind, identity), 5, 15 * MINUTE, 'identity');
  try {
    const result = await check();
    settle('success');
    releaseSharedAttempt(request);
    return result;
  } catch (error) {
    if (isAppError(error) && error.statusCode === 401) {
      settle('failure');
    } else {
      settle('cancel');
      releaseSharedAttempt(request);
    }
    throw error;
  }
}

// A recovery request proves nothing about ownership. Keep its send quota
// even after successful sign-in, and treat known and unknown mailboxes alike.
export const recoveryMailboxLimit = createRateLimiter({
  limit: 3,
  windowMs: 60 * MINUTE,
  scope: 'identity',
  keyBuilder(request) {
    const email = (request.body as { email?: unknown } | null)?.email;
    if (typeof email !== 'string' || !request.config?.domain) return '';
    return 'auth:reset-request:mailbox:' + digest(JSON.stringify([request.config.domain, email.trim().toLowerCase()]));
  },
});
