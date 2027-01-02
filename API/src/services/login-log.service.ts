import { requireIdentityEmail } from './entity-lifecycle.service.js';
import type { PrismaClient } from '@prisma/client';

import { getEnv } from '../config/env.js';
import { getPrisma } from '../db/prisma.js';
import { recordAuthFunnelStep, type AuthFunnelWritePrisma } from './auth-funnel.service.js';
import {
  mapAuthMethodToProvider,
  recordAuthIdentity,
  type AuthIdentityPrisma,
} from './auth-identity.service.js';

type LoginLogPrisma = {
  loginLog: Pick<PrismaClient['loginLog'], 'create' | 'deleteMany' | 'findMany'>;
  user: Pick<PrismaClient['user'], 'findUnique'>;
};

type LoginLogDeps = {
  env?: ReturnType<typeof getEnv>;
  prisma?: LoginLogPrisma;
  now?: () => Date;
};

type RecordLoginLogDeps = Omit<LoginLogDeps, 'prisma'> & {
  // The BYPASSRLS admin client, or a transaction on it: the auth identity and the sign-up funnel
  // counter are written through it too.
  prisma?: LoginLogPrisma & AuthIdentityPrisma & AuthFunnelWritePrisma;
};

export type LoginLogRecord = {
  id: string;
  userId: string | null;
  email: string;
  domain: string;
  authMethod: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
};

const LOGIN_LOG_PRUNE_INTERVAL_MS = 15 * 60 * 1000;
let lastOpportunisticPruneAt = 0;

function computeRetentionCutoff(now: Date, retentionDays: number): Date {
  const ms = retentionDays * 24 * 60 * 60 * 1000;
  return new Date(now.getTime() - ms);
}

export async function pruneLoginLogs(deps?: LoginLogDeps): Promise<{ deletedCount: number }> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return { deletedCount: 0 };

  const prisma = deps?.prisma ?? (getPrisma() as unknown as LoginLogPrisma);
  const now = deps?.now ? deps.now() : new Date();

  const cutoff = computeRetentionCutoff(now, env.LOG_RETENTION_DAYS);
  const result = await prisma.loginLog.deleteMany({
    where: { createdAt: { lt: cutoff } },
  });

  return { deletedCount: result.count };
}

export async function recordLoginLog(
  params: {
    userId: string;
    email?: string;
    domain: string;
    authMethod: string;
    providerSubject?: string;
    ip?: string | null;
    userAgent?: string | null;
  },
  deps?: RecordLoginLogDeps,
): Promise<void> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return;

  const prisma = deps?.prisma ?? (getPrisma() as unknown as LoginLogPrisma);
  const now = deps?.now ? deps.now() : new Date();

  let email = (params.email ?? '').trim().toLowerCase();
  if (!email) {
    const user = await prisma.user.findUnique({
      where: { lifecycleStatus: 'ACTIVE', id: params.userId },
      select: { email: true },
    });
    if (!user) return;
    email = requireIdentityEmail(user.email).trim().toLowerCase();
  }

  const outsideTransaction =
    !deps?.prisma || typeof (deps.prisma as { $transaction?: unknown }).$transaction === 'function';

  const createLoginLog = () =>
    prisma.loginLog.create({
      data: {
        userId: params.userId,
        email,
        domain: params.domain,
        authMethod: params.authMethod,
        ip: params.ip ?? null,
        userAgent: params.userAgent ?? null,
        createdAt: now,
      },
      select: { id: true },
    });

  const writeFunnel = () =>
    recordAuthFunnelStep(
      { domain: params.domain, step: 'sign_in_completed', outcome: params.authMethod },
      { env, now: () => now, ...(deps?.prisma ? { prisma: deps.prisma } : {}) },
    );

  const writeIdentity = async () => {
    try {
      await recordAuthIdentity(
        {
          userId: params.userId,
          provider: mapAuthMethodToProvider(params.authMethod),
          providerSubject: params.providerSubject ?? email,
          email,
        },
        { env, now: () => now, ...(deps?.prisma ? { prisma: deps.prisma } : {}) },
      );
    } catch {
      // Identity recording is non-critical; the login has already succeeded and been logged.
    }
  };

  if (outsideTransaction) {
    await Promise.all([createLoginLog(), writeFunnel(), writeIdentity()]);
  } else {
    await createLoginLog();
    await writeIdentity();
  }

  // Brief 22.8: log retention must be finite. Tests injecting a deterministic clock or running
  // under NODE_ENV=test prune immediately; production throttles opportunistic pruning to at most
  // once every 15 minutes (in addition to the 6-hour scheduled job) so logins never block on
  // full-table retention deletes.
  const forceSyncPrune = Boolean(deps?.now) || env.NODE_ENV === 'test';
  if (forceSyncPrune) {
    await pruneLoginLogs({ env, prisma, now: () => now });
  } else {
    const nowMs = now.getTime();
    if (nowMs - lastOpportunisticPruneAt >= LOGIN_LOG_PRUNE_INTERVAL_MS) {
      lastOpportunisticPruneAt = nowMs;
      void pruneLoginLogs({ env, prisma, now: () => now }).catch(() => {});
    }
  }
}

export async function listLoginLogsForDomain(
  params: { domain: string; limit?: number },
  deps?: LoginLogDeps,
): Promise<LoginLogRecord[]> {
  const env = deps?.env ?? getEnv();
  if (!env.DATABASE_URL) return [];

  const prisma = deps?.prisma ?? (getPrisma() as unknown as LoginLogPrisma);
  const now = deps?.now ? deps.now() : new Date();
  const cutoff = computeRetentionCutoff(now, env.LOG_RETENTION_DAYS);

  const limit = Math.max(1, Math.min(500, params.limit ?? 100));

  return await prisma.loginLog.findMany({
    where: {
      domain: params.domain,
      createdAt: { gte: cutoff },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true,
      userId: true,
      email: true,
      domain: true,
      authMethod: true,
      ip: true,
      userAgent: true,
      createdAt: true,
    },
  });
}
