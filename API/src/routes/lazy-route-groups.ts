import type { FastifyInstance, HTTPMethods } from 'fastify';

import {
  createBaseFastifyInstance,
  registerSecurityAndCorePlugins,
  type SharedAppRuntime,
} from '../app-core.js';
import { buildPublicErrorBody } from '../utils/error-response.js';

type RouteGroupId =
  | 'billing'
  | 'admin'
  | 'admin-ui'
  | 'auth-assets'
  | 'signatures'
  | 'scim'
  | 'machine'
  | 'integrations'
  | 'email'
  | 'apps'
  | 'avatar'
  | 'i18n'
  | 'twofactor'
  | 'settings'
  | 'domain'
  | 'internal-org'
  | 'public'
  | 'oauth'
  | 'org'
  | 'auth';

type RouteGroupSpec = {
  id: RouteGroupId;
  features: {
    rawBody?: boolean;
    urlencoded?: boolean;
    cookie?: boolean;
    multipart?: boolean;
  };
  register: (app: FastifyInstance) => Promise<void>;
};

const GROUP_SPECS: Record<RouteGroupId, RouteGroupSpec> = {
  billing: {
    id: 'billing',
    features: { rawBody: true },
    register: async (app) => {
      const { registerBillingRoutes } = await import('./billing/index.js');
      registerBillingRoutes(app);
    },
  },
  admin: {
    id: 'admin',
    features: { cookie: true, multipart: true },
    register: async (app) => {
      const [
        { registerInternalAdminRoutes },
        { registerAdminEnterpriseRevocationRoutes },
      ] = await Promise.all([
        import('./internal/admin/index.js'),
        import('./internal/admin/enterprise-revocations.js'),
      ]);
      registerInternalAdminRoutes(app);
      registerAdminEnterpriseRevocationRoutes(app);
    },
  },
  'admin-ui': {
    id: 'admin-ui',
    features: { cookie: false },
    register: async (app) => {
      const { registerAdminUiRoutes } = await import('./admin-ui.js');
      registerAdminUiRoutes(app);
    },
  },
  'auth-assets': {
    id: 'auth-assets',
    features: { cookie: false },
    register: async (app) => {
      const { registerAuthAssetRoutes } = await import('./auth/entrypoint.js');
      registerAuthAssetRoutes(app);
    },
  },
  signatures: {
    id: 'signatures',
    features: { cookie: true, multipart: true },
    register: async (app) => {
      const { registerSignatureRoutes } = await import('./signatures/index.js');
      registerSignatureRoutes(app);
    },
  },
  scim: {
    id: 'scim',
    features: {},
    register: async (app) => {
      const { registerScimRoutes } = await import('./scim.js');
      registerScimRoutes(app);
    },
  },
  machine: {
    id: 'machine',
    features: {},
    register: async (app) => {
      const { registerMachineRoutes } = await import('./machine.js');
      registerMachineRoutes(app);
    },
  },
  integrations: {
    id: 'integrations',
    features: { urlencoded: true },
    register: async (app) => {
      const { registerIntegrationRoutes } = await import('./integrations/index.js');
      registerIntegrationRoutes(app);
    },
  },
  email: {
    id: 'email',
    features: {},
    register: async (app) => {
      const { registerEmailRoutes } = await import('./email/index.js');
      registerEmailRoutes(app);
    },
  },
  apps: {
    id: 'apps',
    features: {},
    register: async (app) => {
      const { registerAppRoutes } = await import('./apps/index.js');
      registerAppRoutes(app);
    },
  },
  avatar: {
    id: 'avatar',
    features: { multipart: true },
    register: async (app) => {
      const { registerAvatarRoutes } = await import('./avatar/index.js');
      registerAvatarRoutes(app);
    },
  },
  i18n: {
    id: 'i18n',
    features: {},
    register: async (app) => {
      const { registerI18nRoutes } = await import('./i18n/index.js');
      registerI18nRoutes(app);
    },
  },
  twofactor: {
    id: 'twofactor',
    features: {},
    register: async (app) => {
      const { registerTwoFactorRoutes } = await import('./twofactor/index.js');
      registerTwoFactorRoutes(app);
    },
  },
  settings: {
    id: 'settings',
    features: {},
    register: async (app) => {
      const { registerSettingsRoutes } = await import('./settings/index.js');
      registerSettingsRoutes(app);
    },
  },
  domain: {
    id: 'domain',
    features: { multipart: true },
    register: async (app) => {
      const [{ registerDomainRoutes }, { registerRevocationFeedRoute }] = await Promise.all([
        import('./domain/index.js'),
        import('./domain/revocations.js'),
      ]);
      registerDomainRoutes(app);
      registerRevocationFeedRoute(app);
    },
  },
  'internal-org': {
    id: 'internal-org',
    features: {},
    register: async (app) => {
      const { registerInternalOrgRoutes } = await import('./internal/org/index.js');
      registerInternalOrgRoutes(app);
    },
  },
  public: {
    id: 'public',
    features: {},
    register: async (app) => {
      const { registerPublicTeamLookupRoute } = await import('./public/team-lookup.js');
      registerPublicTeamLookupRoute(app);
    },
  },
  oauth: {
    id: 'oauth',
    features: { cookie: true },
    register: async (app) => {
      const [{ registerOAuthRoutes }, { registerEmbeddedKelpieRoutes }] = await Promise.all([
        import('./oauth/index.js'),
        import('./oauth/embedded-kelpie.js'),
      ]);
      registerOAuthRoutes(app, { includeWebsocket: false, includeJwks: false });
      registerEmbeddedKelpieRoutes(app);
    },
  },
  org: {
    id: 'org',
    features: { multipart: true },
    register: async (app) => {
      const [{ registerOrgRoutes }, { registerOrgEnterpriseRoutes }] = await Promise.all([
        import('./org/index.js'),
        import('./org/enterprise-sso.js'),
      ]);
      registerOrgRoutes(app);
      registerOrgEnterpriseRoutes(app);
    },
  },
  auth: {
    id: 'auth',
    features: { cookie: true, urlencoded: true },
    register: async (app) => {
      const [
        { registerAuthRoutes },
        { registerOrganisationAccessRoutes },
        { registerEnterpriseSsoRoutes },
      ] = await Promise.all([
        import('./auth/index.js'),
        import('./auth/organisation-access.js'),
        import('./auth/enterprise-sso.js'),
      ]);
      registerAuthRoutes(app, { includeWebsocket: false, includeAssets: false });
      registerOrganisationAccessRoutes(app);
      registerEnterpriseSsoRoutes(app);
    },
  },
};

function matchesSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isSettingsEventsPath(pathname: string): boolean {
  return (
    pathname.endsWith('/events') &&
    (pathname.startsWith('/oauth/me/settings/') ||
      pathname.startsWith('/embedded/kelpie/me/settings/'))
  );
}

function extractPathname(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  return qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
}

/**
 * Maps an incoming URL to its lazily loaded route group, or returns `null` for
 * routes handled directly on the main Fastify instance (health, root docs,
 * JWKS, config debug, WebSocket endpoints).
 */
export function matchLazyRouteGroup(rawUrl: string): RouteGroupId | null {
  return matchLazyRouteGroupPathname(extractPathname(rawUrl));
}

function matchLazyRouteGroupPathname(pathname: string): RouteGroupId | null {
  // Fast exit for main-app eager routes.
  if (
    pathname === '/' ||
    pathname === '/health' ||
    pathname === '/api' ||
    pathname === '/llm' ||
    pathname === '/oauth/jwks.json' ||
    pathname === '/.well-known/jwks.json' ||
    pathname === '/config/validate' ||
    pathname === '/config/verify' ||
    pathname === '/auth/registration/events' ||
    isSettingsEventsPath(pathname)
  ) {
    return null;
  }

  if (pathname === '/org/me/kelpie/session') return 'oauth';
  if (pathname === '/.well-known/oauth-authorization-server') return 'oauth';
  if (pathname === '/schemas/machine-enrollment-v1.json') return 'machine';
  if (pathname.startsWith('/schemas/billing-')) return 'billing';

  if (pathname.startsWith('/assets/')) return 'auth-assets';
  if (matchesSegment(pathname, '/auth') || matchesSegment(pathname, '/sso') || pathname.startsWith('/i/')) {
    return 'auth';
  }
  if (matchesSegment(pathname, '/org')) return 'org';
  if (matchesSegment(pathname, '/oauth') || matchesSegment(pathname, '/embedded')) return 'oauth';
  if (matchesSegment(pathname, '/billing')) return 'billing';
  if (matchesSegment(pathname, '/internal/admin')) return 'admin';
  if (matchesSegment(pathname, '/admin')) return 'admin-ui';
  if (matchesSegment(pathname, '/internal/org')) return 'internal-org';
  if (matchesSegment(pathname, '/domain')) return 'domain';
  if (matchesSegment(pathname, '/settings')) return 'settings';
  if (matchesSegment(pathname, '/2fa')) return 'twofactor';
  if (matchesSegment(pathname, '/signatures')) return 'signatures';
  if (matchesSegment(pathname, '/scim')) return 'scim';
  if (matchesSegment(pathname, '/machine')) return 'machine';
  if (matchesSegment(pathname, '/integrations')) return 'integrations';
  if (matchesSegment(pathname, '/email')) return 'email';
  if (matchesSegment(pathname, '/apps')) return 'apps';
  if (matchesSegment(pathname, '/avatar') || pathname.startsWith('/teams/')) return 'avatar';
  if (matchesSegment(pathname, '/i18n')) return 'i18n';
  if (matchesSegment(pathname, '/public')) return 'public';

  return null;
}

/**
 * Installs a single `onRequest` dispatcher on the main app that lazily imports
 * and initializes each route group's encapsulated Fastify sub-app on first hit.
 * Untouched subsystems consume zero V8 heap, zero module parse time, and zero
 * schema-compilation overhead.
 */
export function registerLazyRouteGroups(
  parentApp: FastifyInstance,
  runtime: SharedAppRuntime,
): void {
  const initializedApps = new Map<RouteGroupId, FastifyInstance>();
  const pendingApps = new Map<RouteGroupId, Promise<FastifyInstance>>();

  async function buildSubApp(groupId: RouteGroupId): Promise<FastifyInstance> {
    const spec = GROUP_SPECS[groupId];
    const subApp = createBaseFastifyInstance({
      trustProxy: runtime.trustProxy,
      ...(runtime.loggerEnabled && runtime.loggerInstance
        ? { loggerInstance: runtime.loggerInstance }
        : { logger: false }),
    });

    await registerSecurityAndCorePlugins(subApp, runtime, spec.features);
    await spec.register(subApp);

    // Apply any hooks added to the parent app after createApp() returned (e.g. test hooks).
    for (const hook of runtime.extraHooks) {
      subApp.addHook(hook.name as 'onRequest', hook.fn as never);
    }

    await subApp.ready();
    initializedApps.set(groupId, subApp);
    return subApp;
  }

  function getSubApp(groupId: RouteGroupId): Promise<FastifyInstance> {
    const ready = initializedApps.get(groupId);
    if (ready) return Promise.resolve(ready);

    let pending = pendingApps.get(groupId);
    if (!pending) {
      pending = buildSubApp(groupId).catch((err) => {
        pendingApps.delete(groupId);
        throw err;
      });
      pendingApps.set(groupId, pending);
    }
    return pending;
  }

  parentApp.addHook('onRequest', (request, reply, done) => {
    const pathname = extractPathname(request.url);
    const groupId = matchLazyRouteGroupPathname(pathname);
    if (!groupId) {
      done();
      return;
    }
    // Preserve any route registered directly on the parent app after createApp() (e.g. test probes).
    if (
      runtime.customRoutesAdded &&
      parentApp.hasRoute({ method: request.method as HTTPMethods, url: pathname })
    ) {
      done();
      return;
    }

    reply.hijack();
    const ready = initializedApps.get(groupId);
    if (ready) {
      ready.routing(request.raw, reply.raw);
      done();
      return;
    }

    getSubApp(groupId)
      .then((subApp) => {
        subApp.routing(request.raw, reply.raw);
        done();
      })
      .catch((err) => {
        parentApp.log.error({ err, groupId }, 'lazy route group failed to initialize');
        if (!reply.raw.headersSent) {
          reply.raw.statusCode = 500;
          reply.raw.setHeader('content-type', 'application/json; charset=utf-8');
          reply.raw.end(JSON.stringify(buildPublicErrorBody({ statusCode: 500 })));
        } else if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.destroy();
        }
        done();
      });
  });

  parentApp.addHook('onClose', async () => {
    const allPending = [...pendingApps.values()];
    const apps = await Promise.all(
      allPending.map((p) => p.catch(() => undefined)),
    );
    const unique = new Set<FastifyInstance>([...initializedApps.values()]);
    for (const app of apps) {
      if (app) unique.add(app);
    }
    await Promise.all([...unique].map((subApp) => subApp.close()));
    initializedApps.clear();
    pendingApps.clear();
  });
}

/** Registers every lazy route group directly on `app` (used for full route introspection). */
export async function registerAllRouteGroupsEagerly(app: FastifyInstance): Promise<void> {
  for (const spec of Object.values(GROUP_SPECS)) {
    await spec.register(app);
  }
}
