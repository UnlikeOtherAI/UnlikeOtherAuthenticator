import { ApiRequestError } from '../../services/api-client';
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
  readStoredAdminSession,
  readStoredAdminSessionForLogout,
  writeStoredAdminSession,
} from './admin-session-storage';

type AdminUser = {
  id?: string;
  email: string;
  domain?: string;
  role?: 'superuser';
};

type AdminSessionContextValue = {
  adminUser: AdminUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  completeSignIn: (accessToken: string, expiresInSeconds: number) => Promise<AdminUser>;
  signOut: () => Promise<void>;
  clearFailedSignIn: () => void;
};

const AdminSessionContext = createContext<AdminSessionContextValue | null>(null);

export function AdminSessionProvider({
  children,
  onSessionCleared,
}: PropsWithChildren<{ onSessionCleared?: () => void }>) {
  const [adminUser, setAdminUser] = useState<AdminUser | null>(() =>
    adminEnv.bypassAuth ? { email: 'admin@system.local', role: 'superuser' } : null,
  );
  const [isLoading, setIsLoading] = useState(() => !adminEnv.bypassAuth && Boolean(readStoredAdminSession()));
  const onSessionClearedRef = useRef(onSessionCleared);
  useEffect(() => {
    onSessionClearedRef.current = onSessionCleared;
  }, [onSessionCleared]);

  useEffect(() => {
    if (adminEnv.bypassAuth) return;

    const storedSession = readStoredAdminSession();
    if (!storedSession) {
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    void fetchAdminUser(storedSession.accessToken)
      .then((nextUser) => {
        if (cancelled) return;
        setAdminUser(nextUser);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        clearStoredAdminSession();
        onSessionClearedRef.current?.();
        setAdminUser(null);
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo<AdminSessionContextValue>(
    () => ({
      adminUser,
      isAuthenticated: Boolean(adminUser),
      isLoading,
      async completeSignIn(accessToken, expiresInSeconds) {
        const nextUser = await fetchAdminUser(accessToken);
        writeStoredAdminSession(accessToken, expiresInSeconds);
        setAdminUser(nextUser);
        return nextUser;
      },
      clearFailedSignIn() {
        clearStoredAdminSession();
        onSessionClearedRef.current?.();
        setAdminUser(null);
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
        onSessionClearedRef.current?.();
        setAdminUser(null);
      },
    }),
    [adminUser, isLoading],
  );

  return createElement(AdminSessionContext.Provider, { value }, children);
}

export function useAdminSession(): Pick<AdminSessionContextValue, 'adminUser' | 'isLoading' | 'isAuthenticated'> {
  const session = useRequiredAdminSessionContext();

  return {
    adminUser: session.adminUser,
    isLoading: session.isLoading,
    isAuthenticated: session.isAuthenticated,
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
    return null;
  }

  if (!session.isAuthenticated) {
    return createElement(Navigate, { to: '/login', replace: true, state: { from: location.pathname + location.search } });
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

async function fetchAdminUser(accessToken: string): Promise<AdminUser> {
  const response = await fetch(apiUrl('/internal/admin/session'), {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error('Admin session rejected.');
  }

  const body = (await response.json()) as { adminUser?: AdminUser };
  if (!body.adminUser?.email) {
    throw new Error('Admin session response was invalid.');
  }

  return body.adminUser;
}
