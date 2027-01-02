import React, { lazy, Suspense, type ComponentType } from 'react';

export { LoginPage } from '../pages/LoginPage.js';

function lazyRoute<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): (props: P) => React.JSX.Element {
  const Lazy = lazy(loader);
  return function LazyRoute(props: P): React.JSX.Element {
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

export const AccessStatusForm = lazyRoute(() =>
  import('../components/form/AccessStatusForm.js').then((m) => ({ default: m.AccessStatusForm })),
);
export const EnterpriseLinkForm = lazyRoute<{ intent: string }>(() =>
  import('../components/form/EnterpriseLinkForm.js').then((m) => ({ default: m.EnterpriseLinkForm })),
);
export const ManagementPersonalFactorForm = lazyRoute<{ orgId: string; onBack: () => void }>(() =>
  import('../components/form/ManagementPersonalFactorForm.js').then((m) => ({
    default: m.ManagementPersonalFactorForm,
  })),
);
export const AccessRequestedPage = lazyRoute(() =>
  import('../pages/AccessRequestedPage.js').then((m) => ({ default: m.AccessRequestedPage })),
);
export const AccountDeletionPage = lazyRoute(() =>
  import('../pages/AccountDeletionPage.js').then((m) => ({ default: m.AccountDeletionPage })),
);
export const AccountRenewalPage = lazyRoute(() =>
  import('../pages/AccountRenewalPage.js').then((m) => ({ default: m.AccountRenewalPage })),
);
export const CodeEntryPage = lazyRoute(() =>
  import('../pages/CodeEntryPage.js').then((m) => ({ default: m.CodeEntryPage })),
);
export const FacebookProofPage = lazyRoute(() =>
  import('../pages/FacebookProofPage.js').then((m) => ({ default: m.FacebookProofPage })),
);
export const InviteAcceptedPage = lazyRoute(() =>
  import('../pages/InviteAcceptedPage.js').then((m) => ({ default: m.InviteAcceptedPage })),
);
export const InviteRegistrationPage = lazyRoute(() =>
  import('../pages/InviteRegistrationPage.js').then((m) => ({ default: m.InviteRegistrationPage })),
);
export const MachinesPage = lazyRoute(() =>
  import('../pages/MachinesPage.js').then((m) => ({ default: m.MachinesPage })),
);
export const NativeSocialPage = lazyRoute(() =>
  import('../pages/NativeSocialPage.js').then((m) => ({ default: m.NativeSocialPage })),
);
export const OrganisationAccessPage = lazyRoute(() =>
  import('../pages/OrganisationAccessPage.js').then((m) => ({ default: m.OrganisationAccessPage })),
);
export const OrganisationRecoveryPage = lazyRoute(() =>
  import('../pages/OrganisationRecoveryPage.js').then((m) => ({
    default: m.OrganisationRecoveryPage,
  })),
);
export const ProductDeletionPage = lazyRoute<{ product: string; rejoin: boolean }>(() =>
  import('../pages/ProductDeletionPage.js').then((m) => ({ default: m.ProductDeletionPage })),
);
export const RegisterPage = lazyRoute(() =>
  import('../pages/RegisterPage.js').then((m) => ({ default: m.RegisterPage })),
);
export const RegistrationVerificationPage = lazyRoute(() =>
  import('../pages/RegistrationVerificationPage.js').then((m) => ({
    default: m.RegistrationVerificationPage,
  })),
);
export const ResetPasswordPage = lazyRoute(() =>
  import('../pages/ResetPasswordPage.js').then((m) => ({ default: m.ResetPasswordPage })),
);
export const SetPasswordPage = lazyRoute(() =>
  import('../pages/SetPasswordPage.js').then((m) => ({ default: m.SetPasswordPage })),
);
export const SignedInPage = lazyRoute(() =>
  import('../pages/SignedInPage.js').then((m) => ({ default: m.SignedInPage })),
);
export const SigningPage = lazyRoute(() =>
  import('../pages/SigningPage.js').then((m) => ({ default: m.SigningPage })),
);
export const TeamChooserPage = lazyRoute(() =>
  import('../pages/TeamChooserPage.js').then((m) => ({ default: m.TeamChooserPage })),
);
export const TwoFactorSetupPage = lazyRoute(() =>
  import('../pages/TwoFactorSetupPage.js').then((m) => ({ default: m.TwoFactorSetupPage })),
);
export const TwoFactorVerifyPage = lazyRoute(() =>
  import('../pages/TwoFactorVerifyPage.js').then((m) => ({ default: m.TwoFactorVerifyPage })),
);
