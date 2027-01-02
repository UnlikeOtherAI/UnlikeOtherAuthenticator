import { adminConfigUrl } from '../features/auth/admin-oauth';
import { createApiClient } from './api-client';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const path = (action: string) => `/internal/admin/${action}?config_url=${encodeURIComponent(adminConfigUrl())}`;

function assertToken(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) throw new Error('Invalid debug login token');
  return value;
}

function assertUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid debug login URL');
  return new URL(value).toString();
}

function assertStrictKeys(record: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid payload');
  const obj = record as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== allowed.length || keys.some((k) => !allowed.includes(k))) {
    throw new Error('Unexpected payload fields');
  }
  return obj;
}

export async function issueAdminDebugLogin(previousToken?: string) {
  const raw = await createApiClient().post(path('debug-login/issue'), { previous_token: previousToken });
  const obj = assertStrictKeys(raw, ['url', 'token', 'expires_in']);
  if (typeof obj.expires_in !== 'number' || !Number.isFinite(obj.expires_in) || obj.expires_in < 0) {
    throw new Error('Invalid debug login expiry');
  }
  return { url: assertUrl(obj.url), token: assertToken(obj.token), expires_in: obj.expires_in };
}

export function parseAdminDebugLogin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith('{')) return assertToken(trimmed);
  const obj = assertStrictKeys(JSON.parse(trimmed), ['url', 'token']);
  const url = assertUrl(obj.url);
  const token = assertToken(obj.token);
  if (url !== new URL('/admin/login', adminConfigUrl()).toString()) {
    throw new Error('Wrong debug login destination');
  }
  return token;
}

export async function redeemAdminDebugLogin(input: string) {
  const raw = await createApiClient().post(path('debug-login/redeem'), { token: parseAdminDebugLogin(input) });
  const obj = assertStrictKeys(raw, ['access_token', 'expires_in', 'token_type']);
  if (
    typeof obj.access_token !== 'string' ||
    obj.access_token.length === 0 ||
    typeof obj.expires_in !== 'number' ||
    !Number.isFinite(obj.expires_in) ||
    obj.expires_in <= 0 ||
    obj.token_type !== 'Bearer'
  ) {
    throw new Error('Invalid debug login session');
  }
  return {
    access_token: obj.access_token,
    expires_in: obj.expires_in,
    token_type: 'Bearer' as const,
  };
}

export async function logoutAdminSession(accessToken: string): Promise<void> {
  await createApiClient().post('/auth/logout', undefined, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}
