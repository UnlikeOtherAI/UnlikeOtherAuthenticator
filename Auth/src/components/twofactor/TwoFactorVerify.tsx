import React, { useEffect, useState } from 'react';

import { TwoFactorInput } from '../form/TwoFactorInput.js';
import { Button } from '../ui/Button.js';
import { usePopup } from '../../hooks/use-popup.js';
import { signInFeedback } from '../../utils/sign-in-feedback.js';
import { useTranslation } from '../../i18n/use-translation.js';
import { postJson } from '../../utils/api.js';

type VerifyResponse = {
  ok: true;
  redirect_to?: string;
};

export function TwoFactorVerify(): React.JSX.Element {
  const { t } = useTranslation();
  const { configUrl, redirectTo, twoFaToken, setView, pendingEmail } = usePopup();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), 5 * 60_000);
    return () => window.clearTimeout(timer);
  }, [twoFaToken]);
  const [code, setCode] = useState('');
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (expired || submitting || done) return;
    if (!twoFaToken) {
      setError(t('twoFactor.verify.error'));
      return;
    }

    setError(null);
    setSubmitting(true);
    const result = await postJson<{ twofa_token: string; code: string }, VerifyResponse>(
      '/2fa/verify',
      { twofa_token: twoFaToken, code },
      { config_url: configUrl },
    );
    setSubmitting(false);

    if (!result.ok) {
      setCode('');
      setError(signInFeedback(t, result, t('twoFactor.verify.error')));
      return;
    }

    setDone(true);
    if (typeof result.data.redirect_to === 'string') {
      redirectTo(result.data.redirect_to);
    }
  }

  return (
    <div className="mt-6 flex flex-col gap-4">
      {pendingEmail && <p className="break-words text-sm font-medium">{pendingEmail}</p>}
      <p className="text-sm text-[var(--uoa-color-muted)]">
        {t('twoFactor.verify.instructions')}
      </p>

      <form className="flex flex-col gap-4" onSubmit={handleSubmit}>
        <TwoFactorInput
          value={code}
          onChange={setCode}
          digits={6}
          disabled={expired || done || submitting}
          label={t('twoFactor.code.label')}
        />

        {expired && !done ? (
          <p role="alert" className="text-sm text-[var(--uoa-color-danger)]">{t('auth.challengeExpired')}</p>
        ) : error ? (
          <p role="alert" className="text-sm text-[var(--uoa-color-danger)]">{error}</p>
        ) : null}

        <div className="mt-2">
          <Button variant="primary" type="submit" disabled={expired || done || submitting || code.length !== 6}>
            {submitting ? '...' : t('twoFactor.verify.submit')}
          </Button>
        </div>

        {!done && !submitting && (
          <button type="button" className="text-sm text-[var(--uoa-color-primary)] hover:underline"
            onClick={() => setView('login')}>{t('nav.backToLogin')}</button>
        )}
        {done ? (
          <p
            role="status"
            className={[
              'rounded-[var(--uoa-radius-card)] border border-[var(--uoa-color-border)]',
              'bg-[var(--uoa-color-surface)] px-3 py-2 text-sm text-[var(--uoa-color-text)]',
            ].join(' ')}
          >
            {t('twoFactor.verify.success')}
          </p>
        ) : null}
      </form>
    </div>
  );
}
