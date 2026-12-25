import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useState, type PropsWithChildren } from 'react';

import { AdminSessionProvider } from '../features/auth/admin-session';
import { ApiRequestError } from '../services/api-client';

export function AppProviders({ children }: PropsWithChildren) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: (failureCount, error) => {
              if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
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

  return (
    <QueryClientProvider client={queryClient}>
      <AdminSessionProvider onSessionCleared={clearCache}>{children}</AdminSessionProvider>
    </QueryClientProvider>
  );
}
