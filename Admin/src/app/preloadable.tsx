import { lazy, type ComponentType } from 'react';

export type PreloadableComponent = {
  Component: ComponentType;
  preload: () => Promise<void>;
};

/**
 * Wraps a dynamically imported React component so callers can preload and resolve
 * it before rendering, avoiding React 19's Suspense fallback throttling when the
 * module has already arrived alongside session bootstrap.
 */
export function createPreloadable<T extends Record<string, unknown>, K extends keyof T>(
  loader: () => Promise<T>,
  exportName: K,
): PreloadableComponent {
  let resolved: ComponentType | null = null;
  let pending: Promise<ComponentType> | null = null;

  const load = (): Promise<ComponentType> => {
    if (resolved) return Promise.resolve(resolved);
    if (!pending) {
      pending = loader()
        .then((mod) => {
          resolved = mod[exportName] as ComponentType;
          return resolved;
        })
        .catch((err) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  };

  const LazyFallback = lazy(() => load().then((Comp) => ({ default: Comp })));

  function Preloadable() {
    if (resolved) {
      const Resolved = resolved;
      return <Resolved />;
    }
    return <LazyFallback />;
  }

  return {
    Component: Preloadable,
    preload: () => load().then(() => undefined),
  };
}

export const AdminLayoutPreloadable = createPreloadable(
  () => import('../layouts/AdminLayout'),
  'AdminLayout',
);

export const DashboardPagePreloadable = createPreloadable(
  () => import('../pages/DashboardPage'),
  'DashboardPage',
);
