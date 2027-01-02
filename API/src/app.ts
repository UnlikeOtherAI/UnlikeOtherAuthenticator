import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';

import {
  createBaseFastifyInstance,
  deriveCookieSecrets,
  PINO_REDACT_PATHS,
  registerSecurityAndCorePlugins,
  type SharedAppRuntime,
} from './app-core.js';
import {
  getEnv,
  isBillingAssertionJwksEnabled,
  isTariffSnapshotJwksEnabled,
} from './config/env.js';
import { resolveTrustProxy } from './config/trust-proxy.js';
import { createBulkhead } from './middleware/product-api-bulkhead.js';
import { registerConfigJwksRoute } from './routes/config-jwks.js';
import { registerHealthRoutes } from './routes/health/index.js';
import {
  registerAllRouteGroupsEagerly,
  registerLazyRouteGroups,
} from './routes/lazy-route-groups.js';
import { registerLazyWebSocketRoutes } from './routes/lazy-ws-routes.js';
import { registerOAuthJwksRoute } from './routes/oauth/jwks.js';
import { registerRootRoute } from './routes/root/index.js';
import { setAppLogger } from './utils/app-logger.js';

export type CreateAppOptions = {
  /** Optional Fastify logger override (for capturing logs in tests). */
  logger?: FastifyServerOptions['logger'];
  /** Eagerly mount all route groups on the root instance (for route-table introspection tests). */
  eagerRoutes?: boolean;
};

export async function createApp(options?: CreateAppOptions): Promise<FastifyInstance> {
  const env = getEnv();
  if (isTariffSnapshotJwksEnabled(env)) {
    const { preloadTariffSnapshotSigningKey } = await import('./services/billing-snapshot.service.js');
    await preloadTariffSnapshotSigningKey();
  }
  if (isBillingAssertionJwksEnabled(env)) {
    const { preloadBillingAssertionSigningKey } = await import(
      './services/billing-ledger-collector.service.js'
    );
    await preloadBillingAssertionSigningKey();
  }

  const trustProxy = resolveTrustProxy(env);
  const loggerConfig =
    options?.logger !== undefined
      ? options.logger
      : env.NODE_ENV === 'test'
        ? false
        : {
            level: env.LOG_LEVEL,
            redact: {
              paths: PINO_REDACT_PATHS,
              censor: '[REDACTED]',
            },
          };

  const app = createBaseFastifyInstance({
    trustProxy,
    logger: loggerConfig,
  });
  setAppLogger(app.log);

  if (env.DATABASE_URL) {
    const { connectPrisma, disconnectPrisma } = await import('./db/prisma.js');
    await connectPrisma();
    app.addHook('onClose', async () => {
      await disconnectPrisma();
    });

    // Brief 22.8/H13: token and login-log retention must be finite. Run periodic
    // background schedulers & pruning with staggered startup outside test mode.
    if (env.NODE_ENV !== 'test') {
      const { startBackgroundSchedulers } = await import('./services/background-schedulers.service.js');
      await startBackgroundSchedulers(app, env);
    }
  } else {
    app.log.warn('DATABASE_URL not set; database is disabled');
  }

  const runtime: SharedAppRuntime = {
    env,
    trustProxy,
    cookieSecrets: deriveCookieSecrets(),
    bulkhead: createBulkhead({
      maxConcurrency: env.PRODUCT_API_MAX_CONCURRENCY,
      maxQueue: env.PRODUCT_API_MAX_QUEUE,
      queueWaitMs: env.PRODUCT_API_QUEUE_WAIT_MS,
    }),
    loggerEnabled: loggerConfig !== false,
    loggerInstance: loggerConfig !== false ? app.log : undefined,
    extraHooks: [],
    customRoutesAdded: false,
  };

  const eagerRoutes = options?.eagerRoutes === true;
  let coreRoutesRegistered = false;
  app.addHook('onRoute', () => {
    if (coreRoutesRegistered) {
      runtime.customRoutesAdded = true;
    }
  });

  // Register lazy prefix dispatcher FIRST so hijacked sub-app requests keep
  // their raw body stream untouched and avoid duplicate header/hook work.
  if (!eagerRoutes) {
    registerLazyRouteGroups(app, runtime);
  }

  await registerSecurityAndCorePlugins(app, runtime, {
    cookie: true,
    urlencoded: eagerRoutes,
    rawBody: eagerRoutes,
    multipart: eagerRoutes,
  });
  await app.register(websocket, { options: { maxPayload: 1024, perMessageDeflate: false } });

  // Eagerly register lightweight core endpoints & lazy WebSocket stubs.
  registerHealthRoutes(app);
  registerRootRoute(app);
  registerConfigJwksRoute(app);
  registerOAuthJwksRoute(app);
  registerLazyWebSocketRoutes(app);

  if (eagerRoutes) {
    await registerAllRouteGroupsEagerly(app);
  }
  coreRoutesRegistered = true;

  // Mirror post-createApp() onRequest/onError hooks (e.g. test diagnostics or
  // per-request mocks) onto lazily initialized sub-apps as well.
  const originalAddHook = app.addHook.bind(app);
  app.addHook = ((name: string, fn: (...args: unknown[]) => unknown) => {
    if (name === 'onRequest' || name === 'onError') {
      runtime.extraHooks.push({ name, fn });
    }
    return originalAddHook(name as 'onRequest', fn as never);
  }) as typeof app.addHook;

  return app;
}
