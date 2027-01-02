import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useState, type PropsWithChildren } from 'react';

import { AdminSessionProvider } from '../features/auth/admin-session';
import type { AdminData } from '../features/admin/types';
import { adminEnv } from '../config/env';
import { ApiRequestError } from '../services/api-client';
import { AdminLayoutPreloadable, DashboardPagePreloadable } from './preloadable';

function isDashboardLocation(): boolean {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '');
  const raw = window.location.pathname;
  const rel = base && raw.startsWith(base) ? raw.slice(base.length) || '/' : raw;
  return rel === '/' || rel === '/dashboard';
}

export function AppProviders({ children }: PropsWithChildren) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: (failureCount, error) => {
              if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
                return false;
              }
              return failureCount < 2;
            },
          },
        },
      }),
  );
  const clearCache = useCallback(() => {
    queryClient.clear();
  }, [queryClient]);

  const handleBootstrapSessionStart = useCallback(
    (accessToken: string) => {
      const preloadTasks: Array<Promise<unknown>> = [AdminLayoutPreloadable.preload()];
      if (isDashboardLocation()) {
        preloadTasks.push(DashboardPagePreloadable.preload());
        const baseUrl = adminEnv.apiBaseUrl || window.location.origin;
        const url = new URL('/internal/admin/dashboard', baseUrl);
        if (url.origin === window.location.origin) {
          void queryClient.prefetchQuery({
            queryKey: ['admin', 'dashboard'],
            queryFn: async () => {
              const res = await fetch(url, {
                headers: {
                  Accept: 'application/json',
                  Authorization: `Bearer ${accessToken}`,
                },
              });
              if (!res.ok) throw new ApiRequestError(res.status);
              return res.json() as Promise<AdminData>;
            },
          });
        }
      }
      return Promise.all(preloadTasks);
    },
    [queryClient],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <AdminSessionProvider
        onBootstrapSessionStart={handleBootstrapSessionStart}
        onSessionCleared={clearCache}
      >
        {children}
      </AdminSessionProvider>
    </QueryClientProvider>
  );
}
