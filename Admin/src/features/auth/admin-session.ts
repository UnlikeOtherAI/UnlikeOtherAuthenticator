import { ApiRequestError, subscribeAdminSessionExpired } from '../../services/api-client';
import { logoutAdminSession } from '../../services/admin-debug-login-service';
import {
  Fragment,
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { Navigate, useLocation } from 'react-router';

import { adminEnv } from '../../config/env';
import {
  clearStoredAdminSession,
  readAdminAccessToken,
  readStoredAdminSession,
  readStoredAdminSessionForLogout,
  writeStoredAdminSession,
} from './admin-session-storage';

export type AdminUser = {
  id?: string;
  email: string;
  domain?: string;
  role?: 'superuser';
};

type AdminSessionContextValue = {
  adminUser: AdminUser | null;
  pendingIntegrationRequestsCount?: number;
  isLoading: boolean;
  isAuthenticated: boolean;
  sessionExpired: boolean;
  completeSignIn: (
    accessToken: string,
    expiresInSeconds: number,
    preloaded?: { adminUser?: AdminUser; pendingIntegrationRequestsCount?: number },
  ) => Promise<AdminUser>;
  signOut: () => Promise<void>;
  clearFailedSignIn: () => void;
};

const AdminSessionContext = createContext<AdminSessionContextValue | null>(null);

export function AdminSessionProvider({
  children,
  onBootstrapSessionStart,
  onSessionCleared,
}: PropsWithChildren<{
  onBootstrapSessionStart?: (accessToken: string) => Promise<unknown> | undefined;
  onSessionCleared?: () => void;
}>) {
  const [adminUser, setAdminUser] = useState<AdminUser | null>(() =>
    adminEnv.bypassAuth ? { email: 'admin@system.local', role: 'superuser' } : null,
  );
  const [pendingIntegrationRequestsCount, setPendingIntegrationRequestsCount] = useState<
    number | undefined
  >(undefined);
  const [isLoading, setIsLoading] = useState(() => !adminEnv.bypassAuth && Boolean(readStoredAdminSession()));
  const [sessionExpired, setSessionExpired] = useState(false);
  const onSessionClearedRef = useRef(onSessionCleared);
  const onBootstrapRef = useRef(onBootstrapSessionStart);
  useEffect(() => {
    onSessionClearedRef.current = onSessionCleared;
  }, [onSessionCleared]);
  useEffect(() => {
    onBootstrapRef.current = onBootstrapSessionStart;
  }, [onBootstrapSessionStart]);

  useEffect(() => {
    if (adminEnv.bypassAuth || !adminUser) return;
    const stored = readStoredAdminSession();
    if (!stored) {
      clearStoredAdminSession();
      onSessionClearedRef.current?.();
      setAdminUser(null);
      setPendingIntegrationRequestsCount(undefined);
      setSessionExpired(true);
      return;
    }
    const msUntilExpiry = Math.max(0, stored.expiresAt - Date.now() - 5_000);
    const timer = window.setTimeout(() => {
      if (readAdminAccessToken() !== stored.accessToken && readStoredAdminSession()) return;
      clearStoredAdminSession();
      onSessionClearedRef.current?.();
      setAdminUser(null);
      setPendingIntegrationRequestsCount(undefined);
      setSessionExpired(true);
    }, msUntilExpiry);
    return () => window.clearTimeout(timer);
  }, [adminUser]);

  useEffect(() => {
    if (adminEnv.bypassAuth) return;
    return subscribeAdminSessionExpired((failedAccessToken) => {
      const currentToken = readAdminAccessToken();
      if (!currentToken || currentToken !== failedAccessToken) return;
      clearStoredAdminSession();
      onSessionClearedRef.current?.();
      setAdminUser(null);
      setPendingIntegrationRequestsCount(undefined);
      setSessionExpired(true);
    });
  }, []);

  useEffect(() => {
    if (adminEnv.bypassAuth) return;

    const storedSession = readStoredAdminSession();
    if (!storedSession) {
      setIsLoading(false);
      return;
    }

    // Overlap chunk & initial dashboard prefetch with session validation so authenticated
    // navigation avoids a sequential waterfall AND avoids React 19 Suspense fallback throttling
    // once session validation finishes.
    const preloadPromise = Promise.resolve(onBootstrapRef.current?.(storedSession.accessToken)).catch(
      () => undefined,
    );

    let cancelled = false;
    void fetchAdminSession(storedSession.accessToken)
      .then(async (result) => {
        await preloadPromise;
        if (cancelled) return;
        setAdminUser(result.adminUser);
        setPendingIntegrationRequestsCount(result.pendingIntegrationRequestsCount);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        clearStoredAdminSession();
        onSessionClearedRef.current?.();
        setAdminUser(null);
        setPendingIntegrationRequestsCount(undefined);
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo<AdminSessionContextValue>(
    () => ({
      adminUser,
      pendingIntegrationRequestsCount,
      isAuthenticated: Boolean(adminUser),
      isLoading,
      sessionExpired,
      async completeSignIn(accessToken, expiresInSeconds, preloaded) {
        const result = preloaded?.adminUser?.email
          ? {
              adminUser: preloaded.adminUser,
              pendingIntegrationRequestsCount: preloaded.pendingIntegrationRequestsCount,
            }
          : await fetchAdminSession(accessToken);
        writeStoredAdminSession(accessToken, expiresInSeconds);
        setSessionExpired(false);
        setAdminUser(result.adminUser);
        setPendingIntegrationRequestsCount(result.pendingIntegrationRequestsCount);
        return result.adminUser;
      },
      clearFailedSignIn() {
        clearStoredAdminSession();
        setSessionExpired(false);
        onSessionClearedRef.current?.();
        setAdminUser(null);
        setPendingIntegrationRequestsCount(undefined);
      },
      async signOut() {
        const stored = readStoredAdminSessionForLogout();
        if (stored) {
          try { await logoutAdminSession(stored.accessToken); }
          catch (error) {
            if (!(error instanceof ApiRequestError) || ![401, 403].includes(error.status)) throw error;
          }
        }
        clearStoredAdminSession();
        setSessionExpired(false);
        onSessionClearedRef.current?.();
        setAdminUser(null);
        setPendingIntegrationRequestsCount(undefined);
      },
    }),
    [adminUser, pendingIntegrationRequestsCount, isLoading, sessionExpired],
  );

  return createElement(AdminSessionContext.Provider, { value }, children);
}

export function useAdminSession(): Pick<
  AdminSessionContextValue,
  'adminUser' | 'pendingIntegrationRequestsCount' | 'isLoading' | 'isAuthenticated' | 'sessionExpired'
> {
  const session = useRequiredAdminSessionContext();

  return {
    adminUser: session.adminUser,
    pendingIntegrationRequestsCount: session.pendingIntegrationRequestsCount,
    isLoading: session.isLoading,
    isAuthenticated: session.isAuthenticated,
    sessionExpired: session.sessionExpired,
  };
}

export function useAdminSessionActions() {
  const session = useRequiredAdminSessionContext();

  return {
    completeSignIn: session.completeSignIn,
    signOut: session.signOut,
    clearFailedSignIn: session.clearFailedSignIn,
  };
}

export function AdminSessionGuard({ children }: PropsWithChildren) {
  const location = useLocation();
  const session = useAdminSession();

  if (session.isLoading) {
    return createElement(
      'div',
      { className: 'flex h-full items-center justify-center bg-gray-50' },
      createElement('p', { role: 'status', className: 'text-sm text-gray-400' }, 'Loading admin...'),
    );
  }

  if (!session.isAuthenticated) {
    return createElement(Navigate, {
      to: '/login',
      replace: true,
      state: { from: location.pathname + location.search, expired: session.sessionExpired },
    });
  }

  return createElement(Fragment, null, children);
}

function useRequiredAdminSessionContext() {
  const session = useContext(AdminSessionContext);

  if (!session) {
    throw new Error('AdminSessionProvider is missing.');
  }

  return session;
}

function apiUrl(path: string): string {
  const baseUrl = adminEnv.apiBaseUrl || window.location.origin;
  return new URL(path, baseUrl).toString();
}

async function fetchAdminSession(
  accessToken: string,
): Promise<{ adminUser: AdminUser; pendingIntegrationRequestsCount?: number }> {
  const response = await fetch(apiUrl('/internal/admin/session'), {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error('Admin session rejected.');
  }

  const body = (await response.json()) as {
    adminUser?: AdminUser;
    pendingIntegrationRequestsCount?: number;
  };
  if (!body.adminUser?.email) {
    throw new Error('Admin session response was invalid.');
  }

  return {
    adminUser: body.adminUser,
    pendingIntegrationRequestsCount: body.pendingIntegrationRequestsCount,
  };
}
