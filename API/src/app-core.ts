import { hkdfSync, randomFillSync } from 'node:crypto';

import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { type Env, getPublicBaseUrl, requireEnv } from './config/env.js';
import { resolveTrustProxy } from './config/trust-proxy.js';
import {
  HTTP_CONNECTION_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
} from './db/transaction-timeouts.js';
import { registerErrorHandler } from './middleware/error-handler.js';
import { type Bulkhead, registerProductApiBulkhead } from './middleware/product-api-bulkhead.js';
import compressionPlugin from './plugins/compression.plugin.js';
import tenantContextPlugin from './plugins/tenant-context.plugin.js';
import { buildPublicErrorBody } from './utils/error-response.js';
import { AppError } from './utils/errors.js';
import { createLazySchemaController } from './utils/fastify-lazy-schema.js';

const NONCE_BYTES = 16;
const NONCE_POOL_BYTES = 4096;
const noncePool = Buffer.allocUnsafe(NONCE_POOL_BYTES);
let noncePoolOffset = NONCE_POOL_BYTES;

/** Pooled CSPRNG 128-bit hex nonce; zeroes consumed bytes immediately. */
export function nextCspNonce(): string {
  if (noncePoolOffset + NONCE_BYTES > NONCE_POOL_BYTES) {
    randomFillSync(noncePool);
    noncePoolOffset = 0;
  }
  const start = noncePoolOffset;
  noncePoolOffset += NONCE_BYTES;
  const nonce = noncePool.toString('hex', start, start + NONCE_BYTES);
  noncePool.fill(0, start, start + NONCE_BYTES);
  return nonce;
}

export const PINO_REDACT_PATHS = [
  // Common sensitive headers (domain hash + access token).
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-uoa-actor"]',
  'req.headers["x-uoa-access-token"]',
  'req.headers["x-uoa-app-key"]',
  'req.headers["x-ledger-app-key"]',
  'req.headers["x-uoa-service-assertion"]',
  'req.headers["x-uoa-config-jwt"]',
  'req.headers["x-uoa-delegation"]',
  'req.headers["stripe-signature"]',
  'req.headers["x-auth-token"]',
  // Redact common token-like keys if we ever log structured objects containing them.
  'authorization',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  'headers["x-uoa-actor"]',
  'headers["x-uoa-access-token"]',
  'headers["x-uoa-app-key"]',
  'headers["x-ledger-app-key"]',
  'headers["x-uoa-service-assertion"]',
  'headers["x-uoa-config-jwt"]',
  'headers["x-uoa-delegation"]',
  'headers["stripe-signature"]',
  'headers["x-auth-token"]',
  'token',
  'code',
  'access_token',
  'ticket',
  'pairing_ticket',
  'connection_ticket',
  'refresh_token',
  'assurance_ref',
  'SAMLResponse',
  'encryptedSecret',
  'encryptedAssuranceReference',
  'req.body.assurance_ref',
  'req.body.SAMLResponse',
  'req.body.continuation',
  'req.body.secret',
  'req.headers["x-uoa-csrf"]',
  'previous_token',
  'req.body.token',
  'req.body.ticket',
  'req.body.pairing_ticket',
  'req.body.connection_ticket',
  'req.body.previous_token',
  'req.body.refresh_token',
  'twofa_token',
  'email_token',
  'signing_token',
  'continuation_token',
  'evidence_signature',
  'evidence_manifest',
  'typedName',
  'signerName',
  'evidenceSignature',
  'evidenceManifest',
  'client_secret',
  'shared_secret',
  'configJwt',
  'config_jwt',
  'sharedSecret',
  'SHARED_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_LIVE_SECRET_KEY',
  'STRIPE_LIVE_WEBHOOK_SECRET',
  'STRIPE_SANDBOX_SECRET_KEY',
  'STRIPE_SANDBOX_WEBHOOK_SECRET',
  'STRIPE_IDENTITY_SECRET_KEY',
  'LEDGER_BILLING_APP_KEY',
  'UOA_BILLING_ASSERTION_SIGNING_PRIVATE_JWK',
  'SCW_SECRET_ACCESS_KEY',
  'SCW_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'ENTERPRISE_SSO_KEYRING',
  'ADMIN_ACCESS_TOKEN_SECRET',
  'USER_ACCESS_TOKEN_PRIVATE_JWK',
  'TARIFF_SNAPSHOT_PRIVATE_JWK',
  'SIGNATURE_EVIDENCE_PRIVATE_JWK',
  'MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK',
  'BILLING_SMS_TWILIO_API_KEY_SECRET',
  'BILLING_SMS_TWILIO_IE1_API_KEY_SECRET',
  'DATABASE_URL',
  'DATABASE_ADMIN_URL',
  'SMTP_PASSWORD',
  'SENDGRID_API_KEY',
  'APPLE_PRIVATE_KEY',
  'GOOGLE_CLIENT_SECRET',
  'FACEBOOK_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'LINKEDIN_CLIENT_SECRET',
  'X_CLIENT_SECRET',
  'DIRECTORY_WEBHOOK_TARGETS_JSON',
  'OPENAI_API_KEY',
  'req.body.password',
  'req.body.passwordHash',
  'req.body.code',
  'req.body.number',
  'delivery',
  '*.delivery',
  'req.body.twoFactorCode',
  'req.headers["x-uoa-subject-assertion"]',
  'headers["x-uoa-subject-assertion"]',
  'req.body.code_verifier',
  'req.body.access_token',
  'req.body.refresh_token',
  'req.body.subject_token',
  'req.body.twofa_token',
  'req.body.email_token',
  'req.body.signing_token',
  'req.body.continuation_token',
  'req.body.typed_name',
  'req.body.signer_name',
  'req.body.evidence_signature',
  'req.body.evidence_manifest',
  'req.body.client_secret',
  'req.body.shared_secret',
  '*.totpSecret',
  '*.recoveryCode',
];

export type SharedAppRuntime = {
  env: Env;
  trustProxy: ReturnType<typeof resolveTrustProxy>;
  cookieSecrets: [string, string];
  bulkhead: Bulkhead;
  loggerEnabled: boolean;
  loggerInstance?: FastifyBaseLogger;
  extraHooks: Array<{ name: 'onRequest' | 'onError'; fn: (...args: unknown[]) => unknown }>;
  customRoutesAdded?: boolean;
};

export function deriveCookieSecrets(): [string, string] {
  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
  const cookieSigningKey = Buffer.from(
    hkdfSync('sha256', SHARED_SECRET, 'uoa-cookie-salt-v1', 'uoa-cookie-signing-v1', 32),
  ).toString('base64url');
  return [cookieSigningKey, SHARED_SECRET];
}

export function createBaseFastifyInstance(params: {
  trustProxy: ReturnType<typeof resolveTrustProxy>;
  logger?: FastifyServerOptions['logger'];
  loggerInstance?: FastifyBaseLogger;
}): FastifyInstance {
  const baseOpts: FastifyServerOptions = {
    // Public direct peers must never be trusted based only on their hop count.
    // Defaults to Cloud Run/local proxies; self-hosted deployments pin their own proxy IPs/CIDRs.
    trustProxy: params.trustProxy,
    // Defence-in-depth caps. The only request body we expect anywhere near this size
    // is the signed config JWT (capped to 64 KiB at the fetch layer). Per-route
    // `bodyLimit` overrides exist where larger bodies are legitimate (e.g. `/email/send`).
    bodyLimit: 64 * 1024,
    requestTimeout: HTTP_REQUEST_TIMEOUT_MS,
    keepAliveTimeout: 65_000,
    connectionTimeout: HTTP_CONNECTION_TIMEOUT_MS,
    // Never log bearer tokens or other secrets. Additionally, avoid automatic request
    // logging to prevent sensitive query params (like config_url) from being persisted.
    disableRequestLogging: true,
    schemaController: createLazySchemaController(),
  };

  if (params.loggerInstance) {
    baseOpts.loggerInstance = params.loggerInstance;
  } else {
    baseOpts.logger = params.logger;
  }
  return fastify(baseOpts);
}

export async function registerSecurityAndCorePlugins(
  app: FastifyInstance,
  runtime: SharedAppRuntime,
  features: {
    rawBody?: boolean;
    urlencoded?: boolean;
    cookie?: boolean;
    multipart?: boolean;
  },
): Promise<void> {
  if (features.rawBody) {
    const { default: rawBody } = await import('fastify-raw-body');
    await app.register(rawBody, {
      field: 'rawBody',
      global: false,
      encoding: false,
      runFirst: true,
    });
  }

  if (features.urlencoded) {
    // The integration claim confirm page is a plain HTML form that browsers submit
    // as application/x-www-form-urlencoded. We do not use the body (the token is
    // in the path), so accept the content-type and drop the payload rather than
    // 500-ing with FST_ERR_CTP_INVALID_MEDIA_TYPE.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (request, body, done) => {
        if (
          request.url.startsWith('/sso/saml/') ||
          request.url.startsWith('/auth/callback/apple') ||
          request.url.startsWith('/auth/email/team-invite') ||
          request.url.startsWith('/auth/email/link')
        ) {
          const values = new URLSearchParams(String(body));
          const parsed = Object.create(null) as Record<string, string>;
          for (const [key, value] of values) {
            if (Object.hasOwn(parsed, key)) {
              return done(new AppError('BAD_REQUEST', 400, 'DUPLICATE_FORM_FIELD'));
            }
            parsed[key] = value;
          }
          done(null, parsed);
        } else done(null, {});
      },
    );
  }

  // Only HTML-serving routes inject inline `<script nonce="...">` bootstrap tags.
  // Pure JSON/API and static-asset prefixes keep Helmet's full static CSP header
  // without paying CSPRNG nonce generation or per-request CSP string splicing.
  const NON_HTML_PREFIXES = [
    '/internal/admin/',
    '/internal/org/',
    '/org/',
    '/domain/',
    '/billing/',
    '/apps/',
    '/i18n/',
    '/settings/',
    '/scim/',
    '/machine/',
    '/email/',
    '/assets/',
    '/admin/assets/',
    '/avatar/',
    '/teams/',
    '/public/',
    '/schemas/',
    '/oauth/jwks.json',
    '/.well-known/',
  ];
  const needsCspNonce = (url: string): boolean => {
    if (url === '/health' || url === '/api' || url === '/llm') return false;
    for (let i = 0; i < NON_HTML_PREFIXES.length; i += 1) {
      if (url.startsWith(NON_HTML_PREFIXES[i])) return false;
    }
    return true;
  };

  // Per-request script nonce for the bootstrap <script> on the auth/HTML pages.
  app.addHook('onRequest', (request, reply, done) => {
    if (needsCspNonce(request.url)) {
      reply.cspNonce = { script: nextCspNonce(), style: '' };
    }
    done();
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'none'"],
        connectSrc: ["'self'", 'https:', new URL(getPublicBaseUrl()).origin.replace(/^http/, 'ws')],
        fontSrc: ["'self'", 'https:', 'data:'],
        formAction: ["'self'"],
        frameSrc: ["'self'", 'blob:'],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'https:', 'data:', 'blob:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https:'],
        upgradeInsecureRequests: [],
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: {
      maxAge: 31_536_000,
      includeSubDomains: true,
      preload: false,
    },
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });

  let cachedCspSource: string | undefined;
  let cachedCspPrefix = '';
  let cachedCspSuffix = '';
  const CSP_MARKER = "script-src 'self'";
  app.addHook('onRequest', (_request, reply, done) => {
    const csp = reply.getHeader('content-security-policy');
    const nonce = reply.cspNonce?.script;
    if (typeof csp === 'string' && nonce) {
      if (csp !== cachedCspSource) {
        const idx = csp.indexOf(CSP_MARKER);
        if (idx >= 0) {
          cachedCspSource = csp;
          cachedCspPrefix = `${csp.slice(0, idx + CSP_MARKER.length)} 'nonce-`;
          cachedCspSuffix = `'${csp.slice(idx + CSP_MARKER.length)}`;
        } else {
          cachedCspSource = undefined;
        }
      }
      if (cachedCspSource === csp) {
        reply.header('content-security-policy', `${cachedCspPrefix}${nonce}${cachedCspSuffix}`);
      }
    }
    done();
  });

  if (features.cookie !== false) {
    await app.register(cookie, { secret: runtime.cookieSecrets });
  }

  if (features.multipart) {
    const { default: multipart } = await import('@fastify/multipart');
    await app.register(multipart, {
      limits: {
        fieldNameSize: 100,
        fieldSize: 20 * 1024,
        fields: 8,
        files: 1,
        fileSize: runtime.env.SIGNATURE_MAX_PDF_BYTES,
      },
      throwFileSizeLimit: true,
    });
  }

  registerErrorHandler(app);
  registerProductApiBulkhead(
    app,
    {
      maxConcurrency: runtime.env.PRODUCT_API_MAX_CONCURRENCY,
      maxQueue: runtime.env.PRODUCT_API_MAX_QUEUE,
      queueWaitMs: runtime.env.PRODUCT_API_QUEUE_WAIT_MS,
    },
    runtime.bulkhead,
  );
  await app.register(compressionPlugin);
  await app.register(tenantContextPlugin);

  app.setNotFoundHandler(async (_request, reply) => {
    reply.status(404).send(buildPublicErrorBody({ statusCode: 404 }));
  });
}
