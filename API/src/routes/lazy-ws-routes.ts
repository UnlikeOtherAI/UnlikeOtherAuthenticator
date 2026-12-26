import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';

type HookFn = (...args: unknown[]) => unknown;
type RouteOptions = {
  onRequest?: HookFn | HookFn[];
  preHandler?: HookFn | HookFn[];
  onResponse?: HookFn | HookFn[];
  onError?: HookFn | HookFn[];
  onRequestAbort?: HookFn | HookFn[];
};
type WsHandler = (socket: WebSocket, request: FastifyRequest) => void;
type CapturedWsRoute = { path: string; opts: RouteOptions; handler: WsHandler };

function asArray(fn?: HookFn | HookFn[]): HookFn[] {
  if (!fn) return [];
  return Array.isArray(fn) ? fn : [fn];
}

async function runHookList(
  hooks: HookFn[],
  args: unknown[],
  expectDone: boolean,
): Promise<void> {
  for (const hook of hooks) {
    if (expectDone && hook.length > args.length) {
      await new Promise<void>((resolve, reject) => {
        try {
          const maybe = hook(...args, (err?: Error) => {
            if (err) reject(err);
            else resolve();
          });
          if (maybe && typeof (maybe as Promise<unknown>).then === 'function') {
            (maybe as Promise<unknown>).then(() => resolve(), reject);
          }
        } catch (err) {
          reject(err);
        }
      });
    } else {
      await hook(...args);
    }
  }
}

function createCollector(parentApp: FastifyInstance): {
  stub: FastifyInstance;
  routes: Map<string, CapturedWsRoute>;
} {
  const routes = new Map<string, CapturedWsRoute>();
  const stub = {
    get(path: string, opts: RouteOptions, handler: WsHandler) {
      routes.set(path, { path, opts, handler });
      return stub;
    },
    addHook(name: string, fn: HookFn) {
      if (name === 'onClose') {
        parentApp.addHook('onClose', fn as () => Promise<void>);
      }
      return stub;
    },
  } as unknown as FastifyInstance;
  return { stub, routes };
}

function registerLazyWsStub(
  app: FastifyInstance,
  path: string,
  loader: () => Promise<CapturedWsRoute>,
): void {
  let cached: Promise<CapturedWsRoute> | undefined;
  const load = (): Promise<CapturedWsRoute> => {
    cached ??= loader().catch((err) => {
      cached = undefined;
      throw err;
    });
    return cached;
  };
  let resolved: CapturedWsRoute | undefined;

  app.get(
    path,
    {
      websocket: true,
      onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
        const route = await load();
        resolved = route;
        await runHookList(asArray(route.opts.onRequest), [request, reply], true);
      },
      preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
        const route = resolved ?? (await load());
        resolved = route;
        await runHookList(asArray(route.opts.preHandler), [request, reply], true);
      },
      onResponse: (request, reply, done) => {
        if (!resolved) {
          done();
          return;
        }
        void runHookList(asArray(resolved.opts.onResponse), [request, reply], true).then(
          () => done(),
          (err) => done(err as Error),
        );
      },
      onError: (request, reply, error, done) => {
        if (!resolved) {
          done();
          return;
        }
        void runHookList(asArray(resolved.opts.onError), [request, reply, error], true).then(
          () => done(),
          (err) => done(err as Error),
        );
      },
      onRequestAbort: (request, done) => {
        if (!resolved) {
          done();
          return;
        }
        void runHookList(asArray(resolved.opts.onRequestAbort), [request], true).then(
          () => done(),
          (err) => done(err as Error),
        );
      },
    },
    (socket, request) => {
      if (!resolved) {
        socket.close(1011);
        return;
      }
      resolved.handler(socket, request);
    },
  );
}

/**
 * Registers the three WebSocket endpoints directly on the main HTTP server
 * while lazily importing their underlying route/service modules on first hit.
 */
export function registerLazyWebSocketRoutes(app: FastifyInstance): void {
  let settingsRoutesPromise: Promise<Map<string, CapturedWsRoute>> | undefined;
  const loadSettingsRoutes = (): Promise<Map<string, CapturedWsRoute>> => {
    settingsRoutesPromise ??= (async () => {
      const { registerSettingsEvents } = await import('./oauth/settings-events.js');
      const { stub, routes } = createCollector(app);
      registerSettingsEvents(stub);
      return routes;
    })().catch((err) => {
      settingsRoutesPromise = undefined;
      throw err;
    });
    return settingsRoutesPromise;
  };

  registerLazyWsStub(app, '/auth/registration/events', async () => {
    const { registerRegistrationWebSocket } = await import('./auth/registration-websocket.js');
    const { stub, routes } = createCollector(app);
    registerRegistrationWebSocket(stub);
    const route = routes.get('/auth/registration/events');
    if (!route) throw new Error('Failed to collect /auth/registration/events route');
    return route;
  });

  for (const wsPath of [
    '/oauth/me/settings/:namespace/:key/events',
    '/embedded/kelpie/me/settings/:namespace/:key/events',
  ]) {
    registerLazyWsStub(app, wsPath, async () => {
      const routes = await loadSettingsRoutes();
      const route = routes.get(wsPath);
      if (!route) throw new Error(`Failed to collect ${wsPath} route`);
      return route;
    });
  }
}
