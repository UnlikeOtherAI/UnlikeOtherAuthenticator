import { startDirectoryWebhookDelivery } from './services/directory-webhook.service.js';
import { hkdfSync, randomBytes } from 'node:crypto';

import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import websocket from '@fastify/websocket';
import rawBody from 'fastify-raw-body';
import fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import {
  getEnv,
  getPublicBaseUrl,
  isBillingAssertionJwksEnabled,
  isTariffSnapshotJwksEnabled,
  requireEnv,
} from './config/env.js';
import { resolveTrustProxy } from './config/trust-proxy.js';
import { connectPrisma, disconnectPrisma } from './db/prisma.js';
import {
  HTTP_CONNECTION_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
} from './db/transaction-timeouts.js';
import { registerErrorHandler } from './middleware/error-handler.js';
import { registerProductApiBulkhead } from './middleware/product-api-bulkhead.js';
import tenantContextPlugin from './plugins/tenant-context.plugin.js';
import { registerRoutes } from './routes/index.js';
import { preloadTariffSnapshotSigningKey } from './services/billing-snapshot.service.js';
import { startStripeBillingScheduler } from './services/billing-stripe-scheduler.service.js';
import { startAddonInvoiceRecoveryScheduler } from './services/billing-addon-invoice-recovery-scheduler.service.js';
import { startTeamArchiveReconciliation } from './services/team-archive-reconciliation.service.js';
import { startCreditSettlementScheduler } from './services/billing-credit-settlement-scheduler.service.js';
import { startSeatTransitionScheduler } from './services/billing-seat-transition-scheduler.service.js';
import { startManualCycleReconciliationScheduler } from './services/billing-cycle-manual-reconciliation-scheduler.service.js';
import { startBillingCycleCloseScheduler } from './services/billing-cycle-close-scheduler.service.js';
import { startSmsPolicyRenewalScheduler } from './services/billing-sms-policy-renewal-scheduler.service.js';
import { preloadBillingAssertionSigningKey } from './services/billing-ledger-collector.service.js';
import { sweepExpiredClaims } from './services/integration-claim.service.js';
import { pruneExpiredSecurityData } from './services/retention-pruning.service.js';
import { setAppLogger } from './utils/app-logger.js';
import { AppError } from './utils/errors.js';
import { startMachineEventDelivery } from './services/machine-delivery.service.js';
import { pruneMachineBrowsers } from './services/machine-retention.service.js';
import { startEnterpriseRevocationDelivery } from './services/org-sso-delivery.service.js';
import { pruneEnterpriseRevocations } from './services/org-sso-revocation.service.js';
import { startProductDeletionNotices } from './services/product-erasure-notification.service.js';
import { startEnterpriseMaintenance } from './services/enterprise-maintenance.service.js';

export type CreateAppOptions = {
  /** Optional Fastify logger override (for capturing logs in tests). */
  logger?: FastifyServerOptions['logger'];
};

export async function createApp(options?: CreateAppOptions): Promise<FastifyInstance> {
  const env = getEnv();
  if (isTariffSnapshotJwksEnabled(env)) {
    await preloadTariffSnapshotSigningKey();
  }
  if (isBillingAssertionJwksEnabled(env)) {
    await preloadBillingAssertionSigningKey();
  }

  const app = fastify({
    // Public direct peers must never be trusted based only on their hop count.
    // Defaults to Cloud Run/local proxies; self-hosted deployments pin their own proxy IPs/CIDRs.
    trustProxy: resolveTrustProxy(env),
    // Defence-in-depth caps. The only request body we expect anywhere near this size
    // is the signed config JWT (capped to 64 KiB at the fetch layer). Per-route
    // `bodyLimit` overrides exist where larger bodies are legitimate (e.g. `/email/send`).
    bodyLimit: 64 * 1024,
    requestTimeout: HTTP_REQUEST_TIMEOUT_MS,
    keepAliveTimeout: 5_000,
    connectionTimeout: HTTP_CONNECTION_TIMEOUT_MS,
    // Never log bearer tokens or other secrets. Additionally, avoid automatic request
    // logging to prevent sensitive query params (like config_url) from being persisted.
    disableRequestLogging: true,
    logger:
      options?.logger !== undefined
        ? options.logger
        : env.NODE_ENV === 'test'
          ? false
          : {
            level: env.LOG_LEVEL,
            redact: {
              paths: [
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
              ],
              censor: '[REDACTED]',
            },
          },
  });
  setAppLogger(app.log);

  await app.register(rawBody, {
    field: 'rawBody',
    global: false,
    encoding: false,
    runFirst: true,
  });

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

  // Per-request script nonce for the bootstrap <script> on the auth pages.
  // @fastify/helmet's `enableCSPNonces` is all-or-nothing: it appends a nonce to BOTH
  // script-src and style-src — and once a directive contains a nonce, CSP ignores
  // 'unsafe-inline' in that directive, so the server-rendered inline <style>/style=
  // pages shipped unstyled. We therefore generate the nonce ourselves (same
  // randomBytes(16).toString('hex') helmet used) and keep style-src nonce-free so
  // its 'unsafe-inline' stays effective. `reply.cspNonce` is what auth-ui.service.ts
  // reads; `script` is the per-request nonce and `style` is intentionally empty.
  // (The `cspNonce` reply decorator itself is registered by @fastify/helmet below.)
  // Helmet's onRequest hooks run AFTER this one (it is registered below), so the nonce
  // already exists when helmet applies the CSP headers.
  app.addHook('onRequest', (_request, reply, done) => {
    reply.cspNonce = { script: randomBytes(16).toString('hex'), style: '' };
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
        // blob: is required by the admin SPA: avatar endpoints need the admin bearer,
        // which <img src> cannot send, so images render from object URLs.
        imgSrc: ["'self'", 'https:', 'data:', 'blob:'],
        objectSrc: ["'none'"],
        // No 'unsafe-inline': the only inline script anywhere is the auth bootstrap
        // (auth-ui.service.ts), which carries this request's nonce. A nonce policy also
        // blocks inline event handlers — none exist under API/src.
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

  // Helmet just wrote the CSP with the static script-src; append this request's script
  // nonce now that the value exists. Only script-src is touched — style-src keeps
  // 'unsafe-inline' and gets NO nonce, since a nonce in the same directive would make
  // browsers ignore 'unsafe-inline' and block the server-rendered inline styles.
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

  if (env.DATABASE_URL) {
    await connectPrisma();
    app.addHook('onClose', async () => {
      await disconnectPrisma();
    });

    // Brief 22.8/H13: token and login-log retention must be finite. Run a periodic
    // prune so retention doesn't depend on new login events.
    if (env.NODE_ENV !== 'test') {
      const runPrune = async (): Promise<void> => {
        try {
          await pruneExpiredSecurityData();
          await pruneMachineBrowsers();
        } catch (err) {
          app.log.error({ err }, 'failed to prune expired security data');
        }
      };

      const runClaimSweep = async (): Promise<void> => {
        try {
          await sweepExpiredClaims();
        } catch (err) {
          app.log.error({ err }, 'failed to sweep expired integration claim tokens');
        }
      };

      void runPrune();
      void runClaimSweep();
      const machineDelivery = startMachineEventDelivery(app.log);
      app.addHook('onClose', async () => machineDelivery.stop());
      const enterpriseDelivery = startEnterpriseRevocationDelivery(app.log);
      app.addHook('onClose', async () => enterpriseDelivery.stop());
      const deletionNotices = startProductDeletionNotices(app.log);
      app.addHook('onClose', async () => deletionNotices.stop());
      const enterpriseMaintenance = startEnterpriseMaintenance(app.log);
      app.addHook('onClose', async () => enterpriseMaintenance.stop());

      const intervalMs = 6 * 60 * 60 * 1000;
      const timer = setInterval(() => {
        void runPrune();
        void runClaimSweep();
        void pruneEnterpriseRevocations().catch(() => app.log.error({ code: 'ENTERPRISE_RETENTION_UNAVAILABLE' },
          'enterprise retention unavailable'));
      }, intervalMs);
      timer.unref();

      app.addHook('onClose', async () => {
        clearInterval(timer);
      });

      if (env.STRIPE_BILLING_ENABLED) {
        const stripeBillingScheduler = startStripeBillingScheduler({ log: app.log });
        app.addHook('onClose', async () => {
          stripeBillingScheduler.stop();
        });
      }
      const teamArchives = startTeamArchiveReconciliation({ log: app.log });
      const addonInvoices=startAddonInvoiceRecoveryScheduler({log:app.log});
      app.addHook('onClose',async()=>{addonInvoices.stop();});
      app.addHook('onClose', async () => { teamArchives.stop(); });
      const creditSettlementScheduler = startCreditSettlementScheduler({ log: app.log });
      app.addHook('onClose', async () => {
        creditSettlementScheduler.stop();
      });
      const directoryWebhooks = startDirectoryWebhookDelivery({ log: app.log });
      app.addHook('onClose', async () => { await directoryWebhooks.stop(); });
      const seatTransitionScheduler = startSeatTransitionScheduler({ log: app.log });
      app.addHook('onClose', async () => {
        seatTransitionScheduler.stop();
      });
      const manualCycleScheduler = startManualCycleReconciliationScheduler({ log: app.log });
      app.addHook('onClose', async () => {
        manualCycleScheduler.stop();
      });
      const closedCycleScheduler = startBillingCycleCloseScheduler({ log: app.log });
      app.addHook('onClose', async () => {
        closedCycleScheduler.stop();
      });
      if (env.BILLING_SMS_POLICY_AUTORENEW_ENABLED) {
        const smsPolicyRenewalScheduler = startSmsPolicyRenewalScheduler({ log: app.log });
        app.addHook('onClose', async () => {
          smsPolicyRenewalScheduler.stop();
        });
      }
    }
  } else {
    app.log.warn('DATABASE_URL not set; database is disabled');
  }

  // Signed cookies are used to bind the social-login OAuth `state` to the browser
  // that initiated the flow (login-CSRF protection). Derive a domain-separated key via
  // HKDF and keep raw SHARED_SECRET as a secondary verification fallback for in-flight cookies.
  const { SHARED_SECRET } = requireEnv('SHARED_SECRET');
  const cookieSigningKey = Buffer.from(
    hkdfSync('sha256', SHARED_SECRET, 'uoa-cookie-salt-v1', 'uoa-cookie-signing-v1', 32),
  ).toString('base64url');
  await app.register(cookie, { secret: [cookieSigningKey, SHARED_SECRET] });
  await app.register(websocket, { options: { maxPayload: 1024, perMessageDeflate: false } });
  await app.register(multipart, {
    limits: {
      fieldNameSize: 100,
      fieldSize: 20 * 1024,
      fields: 8,
      files: 1,
      fileSize: env.SIGNATURE_MAX_PDF_BYTES,
    },
    throwFileSizeLimit: true,
  });

  registerErrorHandler(app);
  // Registered before the routes so its onRequest hook runs ahead of every preHandler.
  registerProductApiBulkhead(app, {
    maxConcurrency: env.PRODUCT_API_MAX_CONCURRENCY,
    maxQueue: env.PRODUCT_API_MAX_QUEUE,
    queueWaitMs: env.PRODUCT_API_QUEUE_WAIT_MS,
  });
  await app.register(tenantContextPlugin);
  await registerRoutes(app);

  return app;
}
