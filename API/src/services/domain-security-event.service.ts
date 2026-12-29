import type { PrismaClient } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import { getEnv } from '../config/env.js';
import { AppError, RateLimitError } from '../utils/errors.js';

type EventAction = 'login_failed' | 'two_factor_failed' | 'password_reset' | 'two_factor_reset'
  | 'two_factor_enrolled' | 'two_factor_disabled';

export async function enqueueSecurityEvent(
  tx: PrismaClient, request: FastifyRequest, action: EventAction,
  identity: { userId?: string; userKey?: string; orgId?: string }, error?: unknown,
) {
  if (!getEnv().DOMAIN_SECURITY_EVENTS_ENABLED || !request.config) return;
  const domain = request.config.domain;
  const service = await tx.clientDomain.findUnique({ where: { domain }, select: { id: true } });
  if (!service) return;
  const where = identity.userId ? { id: identity.userId }
    : identity.userKey ? { userKey: identity.userKey } : null;
  const person = where ? await tx.user.findUnique({
    where,
    select: { id: true, orgMembers: {
      where: { status: 'ACTIVE', org: { domain, lifecycleStatus: 'ACTIVE' },
        ...(identity.orgId ? { orgId: identity.orgId } : {}) },
      select: { orgId: true }, take: 2,
    } },
  }) : null;
  // A failed login can precede workspace selection. Never fan out a person's IP
  // across unrelated tenants or send a guessed address as an account identifier.
  const orgId = person?.orgMembers.length === 1 ? person.orgMembers[0].orgId : null;
  const failed = action === 'login_failed' || action === 'two_factor_failed';
  const category = !failed ? null : error instanceof RateLimitError ? 'limit_' + error.scope
    : error instanceof AppError && error.statusCode < 500 ? 'refused' : 'service_error';
  await tx.domainSecurityEvent.create({ data: {
    domainId: service.id, orgId, subjectId: orgId && person ? person.id : null, action,
    result: failed ? 'failure' : 'success', category, ip: isIP(request.ip) ? request.ip : null,
  } });
}

type Attempt = { userId?: string; userKey?: string; orgId?: string };
const attempts = new WeakMap<FastifyRequest, Attempt>();

export function identifySecurityAttempt(request: FastifyRequest, identity: Attempt) {
  attempts.set(request, identity);
}

// The failed authentication transaction has already rolled back. Keep early
// challenge failures unattributed until both its domain and config URL match.
export function auditFailure(action: 'login_failed' | 'two_factor_failed') {
  return async (request: FastifyRequest, _reply: unknown, error: Error) => {
    if (!request.config) return;
    try {
      await enqueueSecurityEvent(request.adminDb, request, action, attempts.get(request) ?? {}, error);
    } catch {
      request.log.error({ action }, 'Could not persist UOA authentication failure');
    }
  };
}
