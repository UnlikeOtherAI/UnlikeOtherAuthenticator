import { assertProductParticipation } from './product-participation.service.js';
import { Prisma, type DomainRole, type PrismaClient, type UserRole } from '@prisma/client';

import { getAdminAuthDomain, getAdminBootstrapEmails, getEnv } from '../config/env.js';
import { getAdminPrisma } from '../db/prisma.js';
import { runInTransaction } from '../db/tenant-context.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';

type DomainRoleReader = { domainRole: Pick<PrismaClient['domainRole'], 'findUnique'> };

/**
 * A "platform superuser" is any user holding SUPERUSER on ADMIN_AUTH_DOMAIN —
 * i.e. anyone granted access via the Admin > Super-users page. Such users are
 * treated as superuser in `claims.role` for tokens issued on ANY domain, so an
 * admin-panel grant is reflected by every client website, not just the admin UI.
 * The per-domain SUPERUSER (first-login bootstrap) still applies on top of this.
 *
 * This reads the admin-domain row, so callers must pass a BYPASSRLS admin client
 * (`request.adminDb` / `getAdminPrisma()`): a tenant-scoped connection is
 * RLS-scoped to its own `app.domain` and cannot see the admin-domain row.
 */
export async function isPlatformSuperuser(params: {
  userId: string;
  prisma: DomainRoleReader;
  env?: ReturnType<typeof getEnv>;
}): Promise<boolean> {
  if (!params.userId) return false;
  const adminDomain = normalizeDomain(getAdminAuthDomain(params.env ?? getEnv()));
  if (!adminDomain) return false;
  const row = await params.prisma.domainRole.findUnique({
    where: { domain_userId: { domain: adminDomain, userId: params.userId } },
    select: { role: true },
  });
  return row?.role === 'SUPERUSER';
}
export const nativeIsPlatformSuperuser = isPlatformSuperuser;

export async function isAdminSuperuserBootstrap(params: {
  env: ReturnType<typeof getEnv>;
  prisma: { domainRole: Pick<PrismaClient['domainRole'], 'findFirst'> };
  domain: string;
  email: string;
}): Promise<boolean> {
  const domain = normalizeDomain(params.domain);
  if (domain !== normalizeDomain(getAdminAuthDomain(params.env))) return false;

  const allowlist = getAdminBootstrapEmails(params.env);
  if (allowlist.length > 0 && !allowlist.includes(params.email.trim().toLowerCase())) return false;

  const existingSuperuser = await params.prisma.domainRole.findFirst({
    where: { domain, role: 'SUPERUSER' },
    select: { userId: true },
  });
  return !existingSuperuser;
}

async function lockDomainBootstrap(domain: string, prisma: Prisma.TransactionClient): Promise<void> {
  if (typeof prisma.$queryRaw !== 'function') return;
  await prisma.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`uoa:domain-role-bootstrap:v1:${domain}`}, 0))::text AS "lockResult"`,
  );
}

/** Ensure one automatic first-login winner while permitting later explicit Admin grants. */
export async function ensureDomainRoleForUser(params: {
  domain: string;
  userId: string;
  prisma?: PrismaClient | Prisma.TransactionClient;
  /** Enterprise/provisioning authentication never participates in domain bootstrap. */
  allowBootstrap?: boolean;
  env?: ReturnType<typeof getEnv>;
}): Promise<DomainRole> {
  const prisma = params.prisma ?? getAdminPrisma();
  const domain = normalizeDomain(params.domain);
  if (!domain) throw new AppError('BAD_REQUEST', 400);
  if (!params.userId) throw new AppError('BAD_REQUEST', 400);
  const env = params.env ?? getEnv();

  return runInTransaction(prisma as PrismaClient, async (tx) => {
    // Returning users still need the live participation check, but do not
    // contend on the first-login lock while their token exchange completes.
    const roleKey = { domain_userId: { domain, userId: params.userId } };
    const current = await tx.domainRole.findUnique({ where: roleKey });
    if (current) {
      await assertProductParticipation(tx, params.userId, domain);
      return current;
    }

    await lockDomainBootstrap(domain, tx);
    const bootstrapClosed = await assertProductParticipation(tx, params.userId, domain);
    const existing = await tx.domainRole.findUnique({ where: roleKey });
    if (existing) return existing;

    const existingSuperuser = await tx.domainRole.findFirst({
      where: { domain, role: 'SUPERUSER' },
      select: { userId: true },
    });
    let role: UserRole = existingSuperuser || bootstrapClosed || params.allowBootstrap === false ? 'USER' : 'SUPERUSER';

    if (role === 'SUPERUSER' && domain === normalizeDomain(getAdminAuthDomain(env))) {
      const allowlist = getAdminBootstrapEmails(env);
      if (allowlist.length > 0) {
        const user = await tx.user.findUnique({
          where: { id: params.userId },
          select: { email: true },
        });
        if (!user?.email || !allowlist.includes(user.email.trim().toLowerCase())) role = 'USER';
      }
    }

    return await tx.domainRole.create({
      data: { domain, userId: params.userId, role },
    });
  });
}
