import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useState, type PropsWithChildren } from 'react';

import { AdminSessionProvider } from '../features/auth/admin-session';

export function AppProviders({ children }: PropsWithChildren) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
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
