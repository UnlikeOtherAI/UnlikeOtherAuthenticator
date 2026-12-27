import React, { useState } from 'react';

import { useSignInService } from '../ui/SignInService.js';
import { Button } from '../ui/Button.js';
import { Input } from '../ui/Input.js';
import { usePopup } from '../../hooks/use-popup.js';
import { signInFeedback } from '../../utils/sign-in-feedback.js';
import { useTranslation } from '../../i18n/use-translation.js';
import { postJson } from '../../utils/api.js';

type ResetRequest = { email: string };

export function ResetPasswordForm(): React.JSX.Element {
  const { t } = useTranslation();
  const service = useSignInService();
  const [error, setError] = useState<string | null>(null);
  const { pendingEmail, setPendingEmail, configUrl, redirectUrl, codeChallenge, codeChallengeMethod, requestAccess, state } =
    usePopup();
  const [email, setEmail] = useState(pendingEmail ?? '');
  const [submitted, setSubmitted] = useState(false);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);

    // The emailed link reopens sign-in with this context, so the sign-in after the reset
    // carries the relying party's PKCE challenge, return address and state.
    const query: Record<string, string | boolean | null> = { config_url: configUrl };
    if (redirectUrl) query.redirect_url = redirectUrl;
    if (codeChallenge && codeChallengeMethod) {
      query.code_challenge = codeChallenge;
      query.code_challenge_method = codeChallengeMethod;
    }
    if (requestAccess) query.request_access = true;
    if (state) query.state = state;

    setError(null);
    const address = email.trim();
    const result = await postJson<ResetRequest, unknown>('/auth/reset-password/request', { email: address }, query);
    setLoading(false);
    if (!result.ok) {
      setError(signInFeedback(t, result, t('auth.unavailable')));
      return;
    }
    setEmail(address);
    setPendingEmail(address);
    setSubmitted(true);
  }

  if (submitted) {
    return (
      <div
        role="status"
        className={[
          'mt-6 rounded-[var(--uoa-radius-card)] border border-[var(--uoa-color-border)]',
          'bg-[var(--uoa-color-surface)] px-3 py-2 text-sm text-[var(--uoa-color-text)]',
        ].join(' ')}
      >
        <p className="break-words">{t('auth.recovery', { email, service: service?.name ?? 'SSO' })}</p>
        <p className="mt-2">{t('auth.recoveryHelp')}</p>
        <button type="button" className="mt-3 text-[var(--uoa-color-primary)] hover:underline"
          onClick={() => setSubmitted(false)}>{t('auth.changeEmail')}</button>
      </div>
    );
  }

  return (
    <form className="mt-6 flex flex-col gap-4" onSubmit={handleSubmit}>
      <Input
        name="email"
        type="email"
        inputMode="email"
        autoComplete="email"
        required
        label={t('form.email.label')}
        disabled={loading}
        value={email}
        onChange={(e) => setEmail(e.currentTarget.value)}
      />

      {error && <p role="alert" className="text-sm text-[var(--uoa-color-danger)]">{error}</p>}
      <div className="mt-2">
        <Button variant="primary" type="submit" disabled={loading}>
          {loading ? '...' : t('form.resetPassword.submit')}
        </Button>
      </div>
    </form>
  );
}
