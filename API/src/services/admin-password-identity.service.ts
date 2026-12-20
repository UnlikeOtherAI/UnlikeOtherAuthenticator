import type { PrismaClient } from '@prisma/client';

import { getAdminAuthDomain } from '../config/env.js';
import { isFirstPartyAdminConfigUrl } from './config-jwt-source.service.js';
import type { ClientConfig } from './config.service.js';

// Only for password login and recovery after config verification.
// The Administrators page grants access to a user ID. The account may have been created
// with a different scope from the Admin sign-in config.
export async function resolveAdminPasswordIdentity(
  prisma: { user: Pick<PrismaClient['user'], 'findMany'> },
  config: ClientConfig,
  configUrl: string,
  email: string,
) {
  if (!isFirstPartyAdminConfigUrl(configUrl) || config.domain !== getAdminAuthDomain() ||
      !config['2fa_enabled'] || !config.enabled_auth_methods.includes('email_password')) return;

  const grants = await prisma.user.findMany({
    where: {
      email,
      lifecycleStatus: 'ACTIVE',
      domainRoles: { some: { domain: config.domain, role: 'SUPERUSER' } },
    },
    select: { id: true, userKey: true, domain: true },
    take: 2,
  });
  // An ungranted address (including first setup) or multiple grants keep the
  // configured identity. Never try a second account after a password failure.
  if (grants.length !== 1 || !grants[0]?.userKey) return;
  return { id: grants[0].id, userKey: grants[0].userKey, domain: grants[0].domain };
}
