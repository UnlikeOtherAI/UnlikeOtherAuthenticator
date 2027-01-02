import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

import {
  clearPendingAdminLogin,
  exchangeAdminAuthorizationCode,
  readPendingAdminLogin,
} from '../features/auth/admin-oauth';
import { useAdminSession, useAdminSessionActions } from '../features/auth/admin-session';

export function AdminAuthCallbackPage() {
  const { isAuthenticated } = useAdminSession();
  const { completeSignIn, clearFailedSignIn } = useAdminSessionActions();
  const location = useLocation();
  const navigate = useNavigate();
  const [error, setError] = useState(false);
  const hasStarted = useRef(false);
  const returnTo = useRef<string | null>(null);

  useEffect(() => {
    if (isAuthenticated) {
      const destination = returnTo.current ?? readPendingAdminLogin()?.returnTo ?? '/dashboard';
      clearPendingAdminLogin();
      navigate(destination, { replace: true });
      return;
    }
    if (hasStarted.current) return;
    hasStarted.current = true;

    let cancelled = false;
    const params = new URLSearchParams(location.search);
    const code = params.get('code');
    const pending = readPendingAdminLogin();
    returnTo.current = pending?.returnTo ?? null;

    if (!code || !pending || params.get('error')) {
      clearPendingAdminLogin();
      clearFailedSignIn();
      setError(true);
      return;
    }

    void exchangeAdminAuthorizationCode(code, pending)
      .then((token) =>
        completeSignIn(token.access_token, token.expires_in, {
          adminUser: token.admin_user,
          pendingIntegrationRequestsCount: token.pending_integration_requests_count,
        }),
      )
      .then(() => {
        if (cancelled) return;
        clearPendingAdminLogin();
        navigate(pending.returnTo, { replace: true });
      })
      .catch(() => {
        if (cancelled) return;
        clearPendingAdminLogin();
        clearFailedSignIn();
        setError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [completeSignIn, isAuthenticated, location.search, navigate, clearFailedSignIn]);

  return (
    <main className="flex min-h-full items-center justify-center bg-slate-950 px-6 py-12 text-center">
      <p className="text-sm text-slate-400">
        {error ? 'Admin sign-in failed. Please try again.' : 'Completing admin sign-in.'}
      </p>
    </main>
  );
}
