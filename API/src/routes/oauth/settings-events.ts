import type { Prisma } from '@prisma/client';
import { authorizeEmbeddedKelpieAccount, verifyEmbeddedKelpieToken } from '../../services/oauth/embedded-kelpie.service.js';
import { kelpieConnectResource } from '../../services/oauth/kelpie-connect-policy.js';
import type { FastifyInstance, FastifyRequest, FastifyReply, preHandlerHookHandler } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { verifyPublicAccountToken, authorizePublicAccount } from '../../services/oauth/account.service.js';
import { settingVersion } from '../../services/setting-version.js';
import { settingsDelta } from '../../services/settings-delta.js';
import { SettingsNotifications, type SettingsTopic } from '../../services/settings-notifications.js';
import { SettingsStreamQueue } from '../../services/settings-stream-queue.js';
import { USER_SETTINGS_NAMESPACE_PATTERN, USER_SETTINGS_KEY_PATTERN } from '../../services/user-settings.service.js';
import { AppError } from '../../utils/errors.js';
import { createRateLimiter, normalizeRateLimitIp } from '../../middleware/rate-limiter.js';
import { requireMcpOAuthPublicProfile } from './public-profile-guard.js';
import { requireBrowserSettingsScope, type BrowserSettingsScope } from './browser-account.js';

const paramsSchema = z.object({ namespace: z.string().regex(USER_SETTINGS_NAMESPACE_PATTERN), key: z.string().regex(USER_SETTINGS_KEY_PATTERN) });
const MAX_SOCKETS = 32; // Live Cloud Run request concurrency is 80; leave capacity for sign-in.

type BoundAccount = { userId: string; authorize: (tx: Prisma.TransactionClient) => Promise<unknown> };
type Authority = { path: string; settingsScope: BrowserSettingsScope; preHandler: preHandlerHookHandler[];
  verify: (authorization: string | undefined) => Promise<BoundAccount> };

const authorities: Authority[] = [
  { path: '/oauth/me/settings/:namespace/:key/events', settingsScope: 'all', preHandler: [requireMcpOAuthPublicProfile],
    verify: async authorization => {
      const account = await verifyPublicAccountToken(authorization, 'settings.read');
      return { userId: account.userId, authorize: tx => authorizePublicAccount(account, tx) };
    } },
  { path: '/embedded/kelpie/me/settings/:namespace/:key/events', settingsScope: 'bookmarks', preHandler: [async () => { kelpieConnectResource(); }],
    verify: async authorization => {
      const account = await verifyEmbeddedKelpieToken(authorization, 'settings.read');
      return { userId: account.userId, authorize: tx => authorizeEmbeddedKelpieAccount(account, tx) };
    } },
];

export function registerSettingsEvents(app: FastifyInstance): void {
  const ipLimiter = createRateLimiter({ limit: 120, windowMs: 60_000, keyBuilder: request => `settings-events:ip:${normalizeRateLimitIp(request.ip)}` });
  const globalLimiter = createRateLimiter({ limit: 30_000, windowMs: 60_000, scope: 'global', keyBuilder: () => 'settings-events:global' });
  const lane = new SettingsStreamQueue();
  const subjects = new Map<string, number>();
  const reservations = new WeakMap<FastifyRequest, SettingsTopic>();
  const sockets = new Set<WebSocket>();
  let admitted = 0;
  let notifications: SettingsNotifications | undefined;
  const release = (userId: string) => {
    admitted -= 1;
    const remaining = (subjects.get(userId) ?? 1) - 1;
    if (remaining > 0) subjects.set(userId, remaining); else subjects.delete(userId);
  };
  const reserve = async (request: FastifyRequest, reply: FastifyReply, authority: Authority) => {
    if (request.headers.upgrade?.toLowerCase() !== 'websocket') throw new AppError('BAD_REQUEST', 400, 'INVALID_REQUEST');
    const params = paramsSchema.parse(request.params);
    requireBrowserSettingsScope(authority.settingsScope, params.namespace, params.key);
    z.object({}).strict().parse(request.query);
    // Authenticate before reserving a stream slot or touching the shared live-stream lane.
    const account = await authority.verify(request.headers.authorization);
    if (admitted >= MAX_SOCKETS) {
      reply.header('Retry-After', '5');
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'SETTINGS_STREAM_BUSY');
    }
    const count = subjects.get(account.userId) ?? 0;
    if (count >= 8) {
      reply.header('Retry-After', '5');
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'SETTINGS_STREAM_BUSY');
    }
    if (request.raw.socket.destroyed) throw new Error('Connection closed');
    admitted += 1;
    subjects.set(account.userId, count + 1);
    reservations.set(request, { userId: account.userId, ...params });
    request.raw.socket.once('close', () => {
      const pending = reservations.get(request);
      if (pending) { reservations.delete(request); release(pending.userId); }
    });
  };
  for (const authority of authorities) app.get(authority.path, {
    websocket: true,
    onRequest: async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); },
    preHandler: [...authority.preHandler, ipLimiter, globalLimiter, (request, reply) => reserve(request, reply, authority)],
  }, (socket, request) => {
    const topic = reservations.get(request);
    if (!topic) { socket.close(1011); return; }
    reservations.delete(request);
    sockets.add(socket);
    let closed = false;
    let pending = false;
    let dirty = false;
    let ready = false;
    let previous: { value: unknown; version: string } | undefined;
    let unsubscribe: (() => void) | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      release(topic.userId);
      clearInterval(repair); clearTimeout(recycle);
      unsubscribe?.();
    };
    const check = () => {
      if (closed || !ready) return;
      if (pending) { dirty = true; return; }
      pending = true;
      void lane.run(async () => {
        if (closed) return;
        // Recheck current client/scopes as well as live subject authority.
        const account = await authority.verify(request.headers.authorization);
        if (account.userId !== topic.userId) throw new Error('Subject changed');
        const value = await request.adminDb.$transaction(async tx => {
          await account.authorize(tx);
          const row = await tx.userSetting.findUnique({ where: { userId_namespace_key: topic }, select: { value: true } });
          return row?.value ?? null;
        });
        if (closed) return;
        const version = settingVersion(value);
        if (version === previous?.version) { socket.ping(); return; }
        if (socket.bufferedAmount > 1024 * 1024) { socket.close(1013); return; }
        const frame = previous
          ? { type: 'settings.delta', protocolVersion: 1, namespace: topic.namespace, key: topic.key,
            baseVersion: previous.version, version, operation: settingsDelta(previous.value, value) }
          : { type: 'settings.snapshot', protocolVersion: 1, namespace: topic.namespace, key: topic.key, version, value };
        socket.send(JSON.stringify(frame), error => { if (error) socket.close(1011); });
        previous = { value, version };
      }).catch((error: unknown) => {
        if (closed) return;
        socket.close(error instanceof AppError && error.statusCode === 503 ? 1013 : 1008);
      }).finally(() => {
        pending = false;
        if (dirty && !closed) { dirty = false; check(); }
      });
    };
    const repair = setInterval(check, 30_000);
    const recycle = setTimeout(() => socket.close(1000), 240_000 + Math.random() * 40_000);
    repair.unref(); recycle.unref();
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('message', () => socket.close(1008));
    void (async () => {
      const env = getEnv();
      const databaseUrl = env.DATABASE_ADMIN_URL ?? env.DATABASE_URL;
      if (!databaseUrl) throw new Error('Database unavailable');
      notifications ??= new SettingsNotifications(databaseUrl);
      unsubscribe = await notifications.subscribe(topic, check);
      if (closed) { unsubscribe(); return; }
      ready = true;
      check();
    })().catch(() => socket.close(1013));
  });
  app.addHook('onClose', async () => {
    sockets.forEach(socket => socket.close(1001));
    await notifications?.stop();
  });
}
