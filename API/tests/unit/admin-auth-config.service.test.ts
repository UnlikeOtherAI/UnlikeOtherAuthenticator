import { decodeJwt } from 'jose';
import { validateConfigFields } from '../../src/services/config.service.js';
import { afterEach, describe, expect, it } from 'vitest';

import { readAdminConfigJwt } from '../../src/services/admin-auth-config.service.js';
import { baseClientConfigPayload, signTestConfigJwt } from '../helpers/test-config.js';

describe('first-party Admin config policy', () => {
  const original = {
    ADMIN_AUTH_DOMAIN: process.env.ADMIN_AUTH_DOMAIN,
    ADMIN_CONFIG_JWT: process.env.ADMIN_CONFIG_JWT,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });

  async function installConfig(twoFaEnabled?: boolean, methods: string[] = ['google']): Promise<string> {
    process.env.ADMIN_AUTH_DOMAIN = 'admin.example.com';
    process.env.PUBLIC_BASE_URL = 'https://admin.example.com';
    const jwt = await signTestConfigJwt(baseClientConfigPayload({
      domain: 'admin.example.com',
      redirect_urls: ['https://admin.example.com/admin/auth/callback'],
      enabled_auth_methods: methods,
      allow_registration: false,
      '2fa_enabled': twoFaEnabled,
    }));
    process.env.ADMIN_CONFIG_JWT = jwt;
    return jwt;
  }

  it('requires TOTP for the deployed Google config without changing product defaults', async () => {
    const jwt = await installConfig();
    expect(decodeJwt(jwt)).not.toHaveProperty('2fa_enabled');
    expect(readAdminConfigJwt()).toBe(jwt);
    expect(validateConfigFields(decodeJwt(jwt))['2fa_enabled']).toBe(true);
    expect(validateConfigFields(baseClientConfigPayload())['2fa_enabled']).toBe(false);
  });

  it('requires 2FA in the signed Admin config', async () => {
    await expect(installConfig(false)).resolves.toBeDefined();
    expect(() => readAdminConfigJwt()).toThrow(expect.objectContaining({
      message: 'ADMIN_CONFIG_TWOFA_REQUIRED',
    }));
  });

  it('accepts the Google-only registration-disabled config with 2FA enabled', async () => {
    const jwt = await installConfig(true);
    expect(readAdminConfigJwt()).toBe(jwt);
  });

  it('accepts email + password sign-in alone or beside Google', async () => {
    for (const methods of [['email_password'], ['google', 'email_password']]) {
      const jwt = await installConfig(true, methods);
      expect(readAdminConfigJwt()).toBe(jwt);
    }
  });

  it('rejects any other Admin sign-in method', async () => {
    for (const methods of [['github'], ['google', 'apple'], ['email_password', 'facebook']]) {
      await installConfig(true, methods);
      expect(() => readAdminConfigJwt()).toThrow(expect.objectContaining({
        message: 'ADMIN_CONFIG_AUTH_METHODS_INVALID',
      }));
    }
  });
});
