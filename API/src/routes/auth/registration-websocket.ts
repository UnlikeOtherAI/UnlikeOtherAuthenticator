import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { getPublicBaseUrl } from '../../config/env.js';
import { configVerifier } from '../../middleware/config-verifier.js';
import { pendingRegistrationState } from '../../services/pending-registration.service.js';
import { registrationCookieName, REGISTRATION_TTL_MS } from '../../services/registration-credentials.js';
import { subscribeRegistrationChanges } from '../../services/registration-events.service.js';
import { AppError } from '../../utils/errors.js';
import { registrationStatusRateLimiter } from './rate-limit-keys.js';
import { registrationContext } from './registration-context.js';

export function registerRegistrationWebSocket(app: FastifyInstance): void {
  const subscriptions = new Map<string, number>();
  const reservedSlots = new WeakMap<FastifyRequest, { id: string; release: () => void }>();
  const releasedRequests = new WeakSet<FastifyRequest>();
  let total = 0;

  function reserveSlot(id: string): () => void {
    if (total >= 256 || (subscriptions.get(id) ?? 0) >= 2) {
      throw new AppError('RATE_LIMITED', 429, 'REGISTRATION_UNAVAILABLE');
    }
    total += 1;
    subscriptions.set(id, (subscriptions.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      total -= 1;
      const count = (subscriptions.get(id) ?? 1) - 1;
      if (count) subscriptions.set(id, count);
      else subscriptions.delete(id);
    };
  }

  const releasePendingReservation = (request: FastifyRequest): void => {
    const pending = reservedSlots.get(request);
    if (!pending) return;
    reservedSlots.delete(request);
    releasedRequests.add(request);
    pending.release();
  };

  app.get('/auth/registration/events', {
    websocket: true,
    preHandler: [async request => {
      if (request.headers.origin !== new URL(getPublicBaseUrl()).origin) throw new AppError('FORBIDDEN', 403, 'REGISTRATION_UNAVAILABLE');
    }, registrationStatusRateLimiter, configVerifier, async request => {
      if (request.raw?.socket?.destroyed) {
        throw new AppError('BAD_REQUEST', 400, 'REGISTRATION_UNAVAILABLE');
      }
      const { id } = z.object({ id: z.string().uuid() }).parse(request.query);
      await pendingRegistrationState({ ...registrationContext(request), id,
        credential: request.cookies[registrationCookieName(id)] ?? '' }, request.adminDb);
      // Reserve slot atomically in preHandler so concurrent upgrades cannot race past 256 / 2-per-id.
      const release = reserveSlot(id);
      reservedSlots.set(request, { id, release });
    }],
    onResponse: (request, _reply, done) => {
      releasePendingReservation(request);
      done();
    },
    onError: (request, _reply, _error, done) => {
      releasePendingReservation(request);
      done();
    },
    onRequestAbort: (request, done) => {
      releasePendingReservation(request);
      done();
    },
  }, (socket, request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.query);
    const params = { ...registrationContext(request), id, credential: request.cookies[registrationCookieName(id)] ?? '' };
    if (releasedRequests.has(request)) {
      socket.close(1011);
      return;
    }
    const reserved = reservedSlots.get(request);
    reservedSlots.delete(request);
    const releaseSlot = reserved?.release ?? reserveSlot(id);
    let checking = false;
    let recheck = false;
    let closed = false;
    let lastStatus = '';
    const check = async () => {
      if (closed) return;
      if (checking) { recheck = true; return; }
      checking = true;
      try {
        const state = await pendingRegistrationState(params, request.adminDb);
        if (closed) return;
        if (state.status === 'expired' || state.status === 'complete') { socket.close(1000); return; }
        if (state.status !== lastStatus) {
          lastStatus = state.status;
          if (state.status === 'verified' || state.status === 'authorized') {
            socket.send(JSON.stringify({ type: 'registration.email_verified', status: 'verified' }));
          }
        }
      } catch { socket.close(1011); }
      finally {
        checking = false;
        if (recheck && !closed) { recheck = false; void check(); }
      }
    };
    const unsubscribe = subscribeRegistrationChanges(id, () => { void check(); });
    // Local notifications are immediate. A bounded database recheck delivers
    // changes made on another Cloud Run replica without requiring affinity.
    const timer = setInterval(() => { void check(); }, 5000);
    const deadline = setTimeout(() => socket.close(1000), REGISTRATION_TTL_MS);
    timer.unref(); deadline.unref();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer); clearTimeout(deadline); unsubscribe();
      releaseSlot();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('message', () => socket.close(1008)); // Notifications are server-to-client only.
    void check(); // Verification before subscription is never lost.
  });
}
