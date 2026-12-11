import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ClientConfig } from '../../src/services/config.service.js';
import { resolveTwoFaPolicy } from '../../src/services/twofactor-policy.service.js';

describe('resolveTwoFaPolicy Admin boundary', () => {
  const originalAdminDomain = process.env.ADMIN_AUTH_DOMAIN;

  afterEach(() => {
    if (originalAdminDomain === undefined) Reflect.deleteProperty(process.env, 'ADMIN_AUTH_DOMAIN');
    else process.env.ADMIN_AUTH_DOMAIN = originalAdminDomain;
  });

  it('requires enrollment and TOTP completion on the Admin domain', async () => {
    process.env.ADMIN_AUTH_DOMAIN = 'admin.example.com';
    const prisma = {
      clientDomain: { findUnique: vi.fn() },
      organisation: { findUnique: vi.fn(), findMany: vi.fn() },
    };

    await expect(resolveTwoFaPolicy({
      config: { domain: 'admin.example.com', '2fa_enabled': true } as ClientConfig,
    }, { prisma: prisma as never })).resolves.toBe('REQUIRED');
    expect(prisma.clientDomain.findUnique).not.toHaveBeenCalled();
  });

  it('fails required on the Admin domain even when its config omits the master flag', async () => {
    process.env.ADMIN_AUTH_DOMAIN = 'admin.example.com';
    await expect(resolveTwoFaPolicy({
      config: { domain: 'admin.example.com', '2fa_enabled': false } as ClientConfig,
    }, { prisma: {} as never })).resolves.toBe('REQUIRED');
  });

  it('keeps the customer-domain default optional', async () => {
    process.env.ADMIN_AUTH_DOMAIN = 'admin.example.com';
    const prisma = {
      clientDomain: { findUnique: vi.fn().mockResolvedValue(null) },
      organisation: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    };

    await expect(resolveTwoFaPolicy({
      config: { domain: 'customer.example.com', '2fa_enabled': true } as ClientConfig,
    }, { prisma: prisma as never })).resolves.toBe('OPTIONAL');
  });
});
