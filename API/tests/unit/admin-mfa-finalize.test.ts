import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClientConfig } from '../../src/services/config.service.js';
import { finalizeWithTwoFaPolicy } from '../../src/services/team-finalize.service.js';
import { testUiTheme } from '../helpers/test-config.js';

const startSetup = vi.hoisted(() => vi.fn(async () => ({ setupToken: 'setup-token', otpauthUri: 'otpauth://test', qrSvg: '<svg/>' })));
const finalizeUser = vi.hoisted(() => vi.fn());
const requireEvidence = vi.hoisted(() => vi.fn());

vi.mock('../../src/services/twofactor-setup.service.js', () => ({
  startTwoFactorSetup: (...args: unknown[]) => startSetup(...args),
}));
vi.mock('../../src/services/access-request-flow.service.js', () => ({
  finalizeAuthenticatedUser: (...args: unknown[]) => finalizeUser(...args),
}));
vi.mock('../../src/services/authentication-evidence.service.js', () => ({
  recordIndependentAuthentication: vi.fn(),
  requireAuthenticationEvidence: (...args: unknown[]) => requireEvidence(...args),
}));

function adminConfig(): ClientConfig {
  return {
    domain: 'admin.example.com',
    redirect_urls: ['https://admin.example.com/admin/auth/callback'],
    enabled_auth_methods: ['google'],
    ui_theme: testUiTheme(),
    language_config: 'en',
    '2fa_enabled': false,
  } as ClientConfig;
}

function params(overrides: Record<string, unknown> = {}) {
  return {
    userId: 'admin-user',
    credentialEpoch: 0,
    twoFaEnabled: false,
    config: adminConfig(),
    configUrl: 'https://admin.example.com/internal/admin/config',
    redirectUrl: 'https://admin.example.com/admin/auth/callback',
    rememberMe: false,
    requestAccess: false,
    authMethod: 'password',
    ...overrides,
  } as Parameters<typeof finalizeWithTwoFaPolicy>[0];
}

describe('Admin finalization with two-factor off', () => {
  beforeEach(() => {
    process.env.ADMIN_AUTH_DOMAIN = 'admin.example.com';
    process.env.SHARED_SECRET = 'test-shared-secret-with-enough-length';
    process.env.AUTH_SERVICE_IDENTIFIER = 'uoa-auth-service';
    startSetup.mockClear();
    finalizeUser.mockClear();
    requireEvidence.mockReset();
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'ADMIN_AUTH_DOMAIN');
  });

  it('finalizes Admin sign-in without TOTP enrollment', async () => {
    const result = await finalizeWithTwoFaPolicy(params(), {
      policyLockHeld: true,
      prisma: {} as never,
      currentTwoFaEnabled: false,
    });

    expect(result).toMatchObject({ kind: 'granted' });
    expect(startSetup).not.toHaveBeenCalled();
    expect(finalizeUser).toHaveBeenCalledTimes(1);
    expect(finalizeUser.mock.calls[0]?.[0]).toMatchObject({ twoFaCompleted: false });
  });

  it('does not challenge an Admin who enrolled TOTP before it was turned off', async () => {
    await finalizeWithTwoFaPolicy(params({ twoFaEnabled: true }), {
      policyLockHeld: true,
      prisma: {} as never,
      currentTwoFaEnabled: true,
    });

    expect(startSetup).not.toHaveBeenCalled();
    expect(finalizeUser).toHaveBeenCalledTimes(1);
  });

  it('does not start TOTP setup after upstream SSO either', async () => {
    requireEvidence.mockResolvedValue({
      provenance: 'sso',
      mfaCompletedAt: new Date(),
    });

    await expect(finalizeWithTwoFaPolicy(params({
      authMethod: 'sso',
      authenticationEvidenceId: 'evidence-1',
    }), {
      policyLockHeld: true,
      prisma: {} as never,
      currentTwoFaEnabled: false,
    })).resolves.toMatchObject({ kind: 'granted' });
    expect(startSetup).not.toHaveBeenCalled();
    expect(finalizeUser).toHaveBeenCalledTimes(1);
  });
});
