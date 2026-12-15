#!/usr/bin/env node

import { createPrivateKey, createSign } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';

const [publicOrigin, outputPath, dbOutputPath] = process.argv.slice(2);
if (!publicOrigin || !outputPath || !dbOutputPath) {
  throw new Error('Usage: render-runtime-env.mjs PUBLIC_ORIGIN API_ENV_OUTPUT_PATH DB_ENV_OUTPUT_PATH');
}

const origin = new URL(publicOrigin);
if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('PUBLIC_ORIGIN must be a credential-free HTTPS origin');
}

const MAX_ENV_VALUE_LENGTH = 64 * 1024;

const required = [
  'SHARED_SECRET',
  'ADMIN_ACCESS_TOKEN_SECRET',
  'CONFIG_SIGNING_PRIVATE_JWK',
  'POSTGRES_ROOT_PASSWORD',
  'UOA_APP_DB_PASSWORD',
  'UOA_ADMIN_DB_PASSWORD',
  'ADMIN_REGISTRATION_ENABLED',
  'ENTERPRISE_SSO_KEYRING',
];

for (const name of required) {
  const value = process.env[name];
  if (!value || value.includes('\n') || value.includes('\r') || value.includes('\0') || value.length > MAX_ENV_VALUE_LENGTH) {
    throw new Error(`${name} is missing or has an invalid length/format`);
  }
}
if (process.env.SHARED_SECRET.length < 32 || process.env.ADMIN_ACCESS_TOKEN_SECRET.length < 32) {
  throw new Error('Token signing secrets must contain at least 32 characters');
}
for (const name of ['POSTGRES_ROOT_PASSWORD', 'UOA_APP_DB_PASSWORD', 'UOA_ADMIN_DB_PASSWORD']) {
  if (process.env[name].length < 16) throw new Error(`${name} must contain at least 16 characters`);
}

// The API seals session records under a locally held key (ENTERPRISE_SSO_CUSTODY_PROVIDER=local).
// Validate the keyring here, matching the API's own check, so a bad value fails the deploy rather
// than every later sign-in. Never echo any part of the value.
let enterpriseKeyring;
try {
  enterpriseKeyring = JSON.parse(process.env.ENTERPRISE_SSO_KEYRING);
} catch {
  throw new Error('ENTERPRISE_SSO_KEYRING must be valid JSON');
}
const keyringShapeOk =
  enterpriseKeyring !== null &&
  typeof enterpriseKeyring === 'object' &&
  Object.keys(enterpriseKeyring).sort().join() === 'current,keys' &&
  typeof enterpriseKeyring.current === 'string' &&
  enterpriseKeyring.keys !== null &&
  typeof enterpriseKeyring.keys === 'object' &&
  Object.prototype.hasOwnProperty.call(enterpriseKeyring.keys, enterpriseKeyring.current) &&
  Object.entries(enterpriseKeyring.keys).every(
    ([id, key]) => /^[A-Za-z0-9._-]{1,64}$/.test(id) && typeof key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(key),
  );
if (!keyringShapeOk) {
  throw new Error('ENTERPRISE_SSO_KEYRING must be {"current":"<id>","keys":{"<id>":"<base64 of 32 bytes>"}}');
}

let privateJwk;
try {
  privateJwk = JSON.parse(process.env.CONFIG_SIGNING_PRIVATE_JWK);
} catch {
  throw new Error('CONFIG_SIGNING_PRIVATE_JWK must be valid JSON');
}
if (
  privateJwk?.kty !== 'RSA' ||
  typeof privateJwk.d !== 'string' ||
  typeof privateJwk.n !== 'string' ||
  typeof privateJwk.e !== 'string' ||
  typeof privateJwk.kid !== 'string' ||
  !privateJwk.kid
) {
  throw new Error('CONFIG_SIGNING_PRIVATE_JWK must be a private RSA JWK with kid');
}

const publicJwk = {
  kty: privateJwk.kty,
  n: privateJwk.n,
  e: privateJwk.e,
  kid: privateJwk.kid,
  alg: 'RS256',
  use: 'sig',
};

if (!['true', 'false'].includes(process.env.ADMIN_REGISTRATION_ENABLED)) {
  throw new Error('ADMIN_REGISTRATION_ENABLED must be true or false');
}
const registrationEnabled = process.env.ADMIN_REGISTRATION_ENABLED === 'true';
const emailProvider = process.env.EMAIL_PROVIDER || 'disabled';
if (registrationEnabled && emailProvider === 'disabled') {
  throw new Error('Password registration requires an enabled email provider');
}
if (!['disabled', 'smtp', 'sendgrid'].includes(emailProvider)) {
  throw new Error('EMAIL_PROVIDER must be disabled, smtp or sendgrid');
}
if (emailProvider === 'smtp') {
  for (const name of [
    'EMAIL_FROM',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASSWORD',
  ]) {
    if (!process.env[name]) throw new Error(`${name} is required for SMTP`);
  }
}
if (emailProvider === 'sendgrid' && (!process.env.EMAIL_FROM || !process.env.SENDGRID_API_KEY)) {
  throw new Error('EMAIL_FROM and SENDGRID_API_KEY are required for SendGrid');
}

const encodeUrlCredential = (value) => encodeURIComponent(value).replaceAll("'", '%27');
const base64url = (value) => Buffer.from(value).toString('base64url');
const header = { alg: 'RS256', kid: privateJwk.kid, typ: 'JWT' };
const payload = {
  domain: origin.hostname,
  jwks_url: `${origin.origin}/.well-known/jwks.json`,
  contact_email: 'jeromej@cadeom.com',
  redirect_urls: [`${origin.origin}/admin/auth/callback`],
  enabled_auth_methods: ['email_password'],
  ui_theme: {
    colors: {
      bg: '#14161A',
      surface: '#20242B',
      text: '#FFFFFF',
      muted: '#A8B0BD',
      primary: '#F1682A',
      primary_text: '#14161A',
      border: '#3A414C',
      danger: '#DC2626',
      danger_text: '#FFFFFF',
    },
    radii: { card: '16px', button: '12px', input: '12px' },
    density: 'comfortable',
    typography: { font_family: 'sans', base_text_size: 'md' },
    button: { style: 'solid' },
    card: { style: 'bordered' },
    logo: { url: '', alt: 'cadeom' },
  },
  language_config: 'en',
  allow_registration: registrationEnabled,
  ...(registrationEnabled ? { allowed_registration_domains: ['cadeom.com'] } : {}),
  '2fa_enabled': true,
  user_scope: 'per_domain',
};

const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
let privateKey;
try {
  privateKey = createPrivateKey({ key: privateJwk, format: 'jwk' });
} catch {
  throw new Error('CONFIG_SIGNING_PRIVATE_JWK is not a usable private RSA JWK');
}
const signer = createSign('RSA-SHA256');
signer.update(signingInput);
signer.end();
const signature = signer.sign(privateKey).toString('base64url');
const adminConfigJwt = `${signingInput}.${signature}`;
const configJwksJson = JSON.stringify({ keys: [publicJwk] });

const env = new Map([
  ['PUBLIC_BASE_URL', origin.origin],
  ['AUTH_SERVICE_IDENTIFIER', origin.hostname],
  ['ADMIN_AUTH_DOMAIN', origin.hostname],
  ['ADMIN_AUTH_METHOD', 'email_password'],
  ['ADMIN_BOOTSTRAP_EMAILS', 'jeromej@cadeom.com'],
  ['ADMIN_REGISTRATION_ENABLED', String(registrationEnabled)],
  ['CONFIG_JWKS_URL', `${origin.origin}/.well-known/jwks.json`],
  ['SHARED_SECRET', process.env.SHARED_SECRET],
  ['ADMIN_ACCESS_TOKEN_SECRET', process.env.ADMIN_ACCESS_TOKEN_SECRET],
  ['ADMIN_CONFIG_JWT', adminConfigJwt],
  ['CONFIG_JWKS_JSON', configJwksJson],
  ['TRUST_PROXY', process.env.TRUST_PROXY || 'loopback,linklocal'],
  ['DATABASE_URL', `postgresql://uoa_app_login:${encodeUrlCredential(process.env.UOA_APP_DB_PASSWORD)}@postgres:5432/uoa?connection_limit=3`],
  ['DATABASE_ADMIN_URL', `postgresql://uoa_admin_login:${encodeUrlCredential(process.env.UOA_ADMIN_DB_PASSWORD)}@postgres:5432/uoa?connection_limit=2`],
  ['EMAIL_PROVIDER', emailProvider],
  ['ENTERPRISE_SSO_CUSTODY_PROVIDER', 'local'],
  ['ENTERPRISE_SSO_KEYRING', process.env.ENTERPRISE_SSO_KEYRING],
]);

// Optional provider fields are validated when present. Empty strings would
// prevent startup, including when mail delivery is disabled.
if (emailProvider !== 'disabled') {
  env.set('EMAIL_FROM', process.env.EMAIL_FROM);
  if (process.env.EMAIL_REPLY_TO) env.set('EMAIL_REPLY_TO', process.env.EMAIL_REPLY_TO);
}
if (emailProvider === 'smtp') {
  for (const name of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASSWORD']) {
    env.set(name, process.env[name]);
  }
}
if (emailProvider === 'sendgrid') env.set('SENDGRID_API_KEY', process.env.SENDGRID_API_KEY);

const dbEnv = new Map([
  ['POSTGRES_PASSWORD', process.env.POSTGRES_ROOT_PASSWORD],
  ['UOA_APP_DB_PASSWORD', process.env.UOA_APP_DB_PASSWORD],
  ['UOA_ADMIN_DB_PASSWORD', process.env.UOA_ADMIN_DB_PASSWORD],
]);

const unsafe = /[\r\n\0]/;
for (const [name, value] of [...env, ...dbEnv]) {
  if (unsafe.test(value)) throw new Error(`${name} contains an unsafe control character`);
  if (value.includes('$')) throw new Error(`${name} contains '$'; regenerate it with URL-safe/base64 secret material`);
  if (value.length > MAX_ENV_VALUE_LENGTH) throw new Error(`${name} exceeds the maximum length`);
}

const dotenvQuote = (value) => JSON.stringify(value);
await writeFile(outputPath, [...env].map(([name, value]) => `${name}=${dotenvQuote(value)}`).join('\n') + '\n', {
  encoding: 'utf8',
  mode: 0o600,
});
await chmod(outputPath, 0o600);
await writeFile(dbOutputPath, [...dbEnv].map(([name, value]) => `${name}=${dotenvQuote(value)}`).join('\n') + '\n', {
  encoding: 'utf8',
  mode: 0o600,
});
await chmod(dbOutputPath, 0o600);
