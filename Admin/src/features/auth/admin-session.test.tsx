// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminSessionProvider, useAdminSession, useAdminSessionActions } from './admin-session';
import { logoutAdminSession } from '../../services/admin-debug-login-service';
import { ApiRequestError } from '../../services/api-client';
vi.mock('../../services/admin-debug-login-service', () => ({ logoutAdminSession: vi.fn() }));
function Actions() {
  const { adminUser } = useAdminSession();
  const { completeSignIn, signOut, clearFailedSignIn } = useAdminSessionActions();
  return <><span data-testid="user">{adminUser?.email ?? 'none'}</span>
    <button onClick={() => void completeSignIn('new-bearer', 1800).catch(() => {})}>Login</button>
    <button onClick={() => void signOut().catch(() => {})}>Logout</button>
    <button onClick={() => clearFailedSignIn()}>ClearFailed</button></>;
}
describe('admin session ownership', () => {
  afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
  it('persists the new bearer only after server validation succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    render(<AdminSessionProvider><Actions /></AdminSessionProvider>);
    await userEvent.click(screen.getByText('Login'));
    expect(sessionStorage.getItem('uoa-admin-session')).toBeNull();
  });
  it('revokes the live source during the proactive five-second expiry margin', async () => {
    const onCleared = vi.fn();
    render(<AdminSessionProvider onSessionCleared={onCleared}><Actions /></AdminSessionProvider>);
    sessionStorage.setItem('uoa-admin-session', JSON.stringify({ accessToken: 'margin-bearer', expiresAt: Date.now() + 3000 }));
    vi.mocked(logoutAdminSession).mockResolvedValue();
    await userEvent.click(screen.getByText('Logout'));
    expect(logoutAdminSession).toHaveBeenCalledWith('margin-bearer');
    expect(sessionStorage.getItem('uoa-admin-session')).toBeNull();
    expect(onCleared).toHaveBeenCalledTimes(1);
  });
  it('retains the source on failed server writes but clears confirmed invalid authority', async () => {
    const onCleared = vi.fn();
    render(<AdminSessionProvider onSessionCleared={onCleared}><Actions /></AdminSessionProvider>);
    const value = JSON.stringify({ accessToken: 'source-bearer', expiresAt: Date.now() + 60_000 });
    sessionStorage.setItem('uoa-admin-session', value);
    vi.mocked(logoutAdminSession).mockRejectedValueOnce(new Error('network'));
    await userEvent.click(screen.getByText('Logout'));
    expect(sessionStorage.getItem('uoa-admin-session')).toBe(value);
    expect(onCleared).not.toHaveBeenCalled();
    vi.mocked(logoutAdminSession).mockRejectedValueOnce(new ApiRequestError(401));
    await userEvent.click(screen.getByText('Logout'));
    expect(sessionStorage.getItem('uoa-admin-session')).toBeNull();
    expect(onCleared).toHaveBeenCalledTimes(1);
  });
  it('clears cache on mount 401 expiry without re-fetching on rerender and allows clean re-login', async () => {
    sessionStorage.setItem('uoa-admin-session', JSON.stringify({ accessToken: 'expired-bearer', expiresAt: Date.now() + 60_000 }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ adminUser: { email: 'op@example.com', role: 'superuser' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const firstCleared = vi.fn();
    const secondCleared = vi.fn();
    const { rerender } = render(<AdminSessionProvider onSessionCleared={firstCleared}><Actions /></AdminSessionProvider>);
    await waitFor(() => expect(firstCleared).toHaveBeenCalledTimes(1));
    expect(sessionStorage.getItem('uoa-admin-session')).toBeNull();
    rerender(<AdminSessionProvider onSessionCleared={secondCleared}><Actions /></AdminSessionProvider>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByText('Login'));
    await waitFor(() => expect(screen.getByTestId('user').textContent).toBe('op@example.com'));
    await userEvent.click(screen.getByText('ClearFailed'));
    expect(secondCleared).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('user').textContent).toBe('none');
  });
});
