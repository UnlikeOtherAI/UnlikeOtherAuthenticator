import { lazy, Suspense, useState } from 'react';
import { DebugLoginButton } from '../../components/DebugLoginButton';
import { Button } from '../../components/ui/Button';
import { useAdminSessionActions } from './admin-session';

const LazyModal = lazy(() => import('../../components/ui/Modal').then((m) => ({ default: m.Modal })));

export function AdminDebugLoginImporter() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const { completeSignIn } = useAdminSessionActions();

  async function redeem() {
    setPending(true);
    setError('');
    try {
      const { redeemAdminDebugLogin } = await import('../../services/admin-debug-login-service');
      const pair = await redeemAdminDebugLogin(input);
      await completeSignIn(pair.access_token, pair.expires_in);
    } catch {
      setError('Unable to use this debug code. Check the destination and request a new code.');
    } finally {
      setPending(false);
    }
  }

  function close() {
    setOpen(false);
    setInput('');
    setError('');
  }

  return (
    <>
      <DebugLoginButton onClick={() => setOpen(true)} />
      {open ? (
        <Suspense fallback={null}>
          <LazyModal
            isOpen={open}
            onClose={close}
            title="Debug login"
            isPending={pending}
            footer={
              <>
                <Button variant="secondary" onClick={close} disabled={pending}>Cancel</Button>
                <Button variant="primary" onClick={() => void redeem()} disabled={pending || !input.trim()}>Sign in</Button>
              </>
            }
          >
            <div className="space-y-3">
              <p className="text-sm text-gray-600">Paste the JSON or one-use code from an authenticated UOA administrator.</p>
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value)}
                aria-label="Debug login code or JSON"
                spellCheck={false}
                className="h-40 w-full resize-none rounded-lg border border-gray-200 p-3 font-mono text-xs text-gray-800"
              />
              {error ? <p role="alert" className="text-sm text-red-600">{error}</p> : null}
            </div>
          </LazyModal>
        </Suspense>
      ) : null}
    </>
  );
}
