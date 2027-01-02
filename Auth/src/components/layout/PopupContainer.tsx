import React from 'react';

import { PopupProvider, usePopup } from '../../hooks/use-popup.js';
import {
  AccessRequestedPage,
  AccountRenewalPage,
  CodeEntryPage,
  FacebookProofPage,
  InviteAcceptedPage,
  InviteRegistrationPage,
  LoginPage,
  NativeSocialPage,
  RegisterPage,
  RegistrationVerificationPage,
  ResetPasswordPage,
  SetPasswordPage,
  SignedInPage,
  SigningPage,
  TeamChooserPage,
  TwoFactorSetupPage,
  TwoFactorVerifyPage,
} from '../../routes/auth-pages.js';
import { AuthLayout } from './AuthLayout.js';

function PopupContent(): React.JSX.Element {
  const popup = usePopup();
  if (popup.clientId && popup.nativeSocialComplete && popup.view === 'login') return <NativeSocialPage />;

  // Required 2FA enrollment can be reached from password login or social callback.
  if (popup.twoFactorSetup) {
    return <TwoFactorSetupPage />;
  }

  // When the social callback flow requires 2FA, the server redirects back to /auth
  // with a `twofa_token` so the popup can render the verification screen.
  if (popup.twoFaToken) {
    return <TwoFactorVerifyPage />;
  }

  switch (popup.view) {
    case 'register':
      return <RegisterPage />;
    case 'registration-verification':
      return <RegistrationVerificationPage />;
    case 'reset-password':
      return <ResetPasswordPage />;
    case 'set-password':
      return <SetPasswordPage />;
    case 'invite-registration':
      return <InviteRegistrationPage />;
    case 'invite-accepted':
      return <InviteAcceptedPage />;
    case 'access-requested':
      return <AccessRequestedPage />;
    case 'account-renewal':
      return <AccountRenewalPage />;
    case 'signed-in':
      return <SignedInPage />;
    case 'signatures':
      return <SigningPage />;
    case 'code-entry':
      return <CodeEntryPage />;
    case 'facebook-proof':
      return <FacebookProofPage />;
    case 'team-chooser':
      return <TeamChooserPage />;
    default:
      return <LoginPage />;
  }
}

export function PopupContainer(props: {
  configUrl: string;
  config?: unknown;
  initialSearch?: string;
}): React.JSX.Element {
  return (
    <PopupProvider configUrl={props.configUrl} config={props.config} initialSearch={props.initialSearch}>
      <AuthLayout>
        <PopupContent />
      </AuthLayout>
    </PopupProvider>
  );
}
