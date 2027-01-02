import React, { useState } from 'react';
import { useAccessStatusEnabled } from '../utils/access-status.js';
import { SignInService } from '../components/ui/SignInService.js';
import { NativeAppConsent } from '../components/form/NativeAppConsent.js';
import { Button } from '../components/ui/Button.js';
import { LoginForm } from '../components/form/LoginForm.js';
import { SocialButtons } from '../components/form/SocialButtons.js';
import { useTheme } from '../hooks/use-theme.js';
import { usePopup } from '../hooks/use-popup.js';
import { useLoginExtraStrings } from '../i18n/login-extra-strings.js';
import { useTranslation } from '../i18n/use-translation.js';
import { isEmailPasswordEnabled } from '../utils/auth-config.js';
import {
  AccessStatusForm,
  EnterpriseLinkForm,
  ManagementPersonalFactorForm,
} from '../routes/auth-pages.js';

export function LoginPage(): React.JSX.Element {
  const { classNames } = useTheme();
  const { t } = useTranslation();
  const extra = useLoginExtraStrings();
  const { config, notice, managementOrgId, enterpriseLinkIntent, machineRequestId, machineManagement } = usePopup();
  const accessStatusEnabled = useAccessStatusEnabled();
  const showEmailPassword = isEmailPasswordEnabled(config);
  const [personalFactor, setPersonalFactor] = useState(false);

  if (enterpriseLinkIntent) return <EnterpriseLinkForm intent={enterpriseLinkIntent} />;
  if (managementOrgId && personalFactor) {
    return (
      <ManagementPersonalFactorForm
        orgId={managementOrgId}
        onBack={() => setPersonalFactor(false)}
      />
    );
  }

  return (
    <div>
      <SignInService />
      <h1 className={`text-balance ${classNames.title}`}>{managementOrgId ? extra('managementTitle') : t('auth.login.title')}</h1>
      {machineRequestId || machineManagement ? <p className="mt-2 text-sm text-[var(--uoa-color-muted)]">{extra('machineSignIn')}</p> : null}
      {managementOrgId ? <p className="mt-2 text-sm text-[var(--uoa-color-muted)]">
        {extra('managementHint')}
      </p> : null}
      <NativeAppConsent />
      {notice ? (
        <p
          role="status"
          className="mt-2 rounded-[var(--uoa-radius-input)] bg-[var(--uoa-color-surface)] px-3 py-2 text-sm text-[var(--uoa-color-muted)]"
        >
          {t(notice)}
        </p>
      ) : null}
      <SocialButtons showDivider={showEmailPassword} />
      {showEmailPassword ? <LoginForm /> : null}
      {managementOrgId ? <div className="mt-4"><Button variant="secondary" onClick={() => setPersonalFactor(true)}>
        {extra('enterpriseFactor')}</Button></div> : null}
      {accessStatusEnabled ? <AccessStatusForm /> : null}
    </div>
  );
}
