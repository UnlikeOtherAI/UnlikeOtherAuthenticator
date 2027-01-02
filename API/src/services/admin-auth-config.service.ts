import { decodeJwt } from 'jose';

import { getAdminAuthDomain, getEnv, requireEnv } from '../config/env.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { validateConfigFields, type ClientConfig } from './config.service.js';

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function publicBaseUrl(): string {
  const env = getEnv();
  return env.PUBLIC_BASE_URL ? normalizeBaseUrl(env.PUBLIC_BASE_URL) : `http://${env.HOST}:${env.PORT}`;
}

function adminAuthDomain(): string {
  return normalizeDomain(getAdminAuthDomain(getEnv()));
}

export function adminConfigUrl(): string {
  return `${publicBaseUrl()}/internal/admin/config`;
}

export function adminCallbackUrl(): string {
  return `${publicBaseUrl()}/admin/auth/callback`;
}

// Admin sign-in is Google, email + password, or both, and needs a SUPERUSER domain role.
// Two-factor is off for Admin (resolveTwoFaPolicy returns OFF for the Admin domain). The
// signed config still carries 2fa_enabled: true so existing Admin configs stay valid.
const ADMIN_AUTH_METHODS: ReadonlySet<string> = new Set(['google', 'email_password']);

function assertAdminAuthMethods(config: ClientConfig): void {
  const enabledMethods = config.enabled_auth_methods;

  if (enabledMethods.length === 0 || enabledMethods.some((method) => !ADMIN_AUTH_METHODS.has(method))) {
    throw new AppError('INTERNAL', 500, 'ADMIN_CONFIG_AUTH_METHODS_INVALID');
  }
}

function assertAdminConfigPolicy(config: ClientConfig): void {
  if (normalizeDomain(config.domain) !== adminAuthDomain()) {
    throw new AppError('INTERNAL', 500, 'ADMIN_CONFIG_DOMAIN_MISMATCH');
  }

  if (!config.redirect_urls.includes(adminCallbackUrl())) {
    throw new AppError('INTERNAL', 500, 'ADMIN_CONFIG_CALLBACK_MISSING');
  }

  if (config.allow_registration !== false) {
    throw new AppError('INTERNAL', 500, 'ADMIN_CONFIG_REGISTRATION_MUST_BE_DISABLED');
  }
  if (config['2fa_enabled'] !== true) {
    throw new AppError('INTERNAL', 500, 'ADMIN_CONFIG_TWOFA_REQUIRED');
  }

  assertAdminAuthMethods(config);
}

let cachedAdminConfigKey = '';
let cachedAdminConfigJwt = '';

export function readAdminConfigJwt(): string {
  const { ADMIN_CONFIG_JWT } = requireEnv('ADMIN_CONFIG_JWT');
  const env = getEnv();
  const key = `${ADMIN_CONFIG_JWT}\0${env.PUBLIC_BASE_URL ?? ''}\0${env.HOST}\0${env.PORT}\0${env.ADMIN_AUTH_DOMAIN ?? ''}`;
  if (key === cachedAdminConfigKey && cachedAdminConfigJwt) {
    return cachedAdminConfigJwt;
  }
  const config = validateConfigFields(decodeJwt(ADMIN_CONFIG_JWT));
  assertAdminConfigPolicy(config);
  cachedAdminConfigKey = key;
  cachedAdminConfigJwt = ADMIN_CONFIG_JWT;
  return ADMIN_CONFIG_JWT;
}
