import React, { lazy, Suspense, type ComponentType } from 'react';

export { LoginPage } from '../pages/LoginPage.js';

function lazyPage(
  loader: () => Promise<{ default: ComponentType }>,
): () => React.JSX.Element {
  const Lazy = lazy(loader);
  return function LazyPage(): React.JSX.Element {
    return (
      <Suspense fallback={null}>
        <Lazy />
      </Suspense>
    );
  };
}

function lazyPropsPage<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): (props: P) => React.JSX.Element {
  const Lazy = lazy(loader);
  return function LazyPropsPage(props: P): React.JSX.Element {
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

export const AccessStatusForm = lazyPage(() =>
  import('../components/form/AccessStatusForm.js').then((m) => ({ default: m.AccessStatusForm })),
);
export const EnterpriseLinkForm = lazyPropsPage<{ intent: string }>(() =>
  import('../components/form/EnterpriseLinkForm.js').then((m) => ({ default: m.EnterpriseLinkForm })),
);
export const ManagementPersonalFactorForm = lazyPropsPage<{ orgId: string; onBack: () => void }>(() =>
  import('../components/form/ManagementPersonalFactorForm.js').then((m) => ({
    default: m.ManagementPersonalFactorForm,
  })),
);
export const AccessRequestedPage = lazyPage(() =>
  import('../pages/AccessRequestedPage.js').then((m) => ({ default: m.AccessRequestedPage })),
);
export const AccountDeletionPage = lazyPage(() =>
  import('../pages/AccountDeletionPage.js').then((m) => ({ default: m.AccountDeletionPage })),
);
export const AccountRenewalPage = lazyPage(() =>
  import('../pages/AccountRenewalPage.js').then((m) => ({ default: m.AccountRenewalPage })),
);
export const CodeEntryPage = lazyPage(() =>
  import('../pages/CodeEntryPage.js').then((m) => ({ default: m.CodeEntryPage })),
);
export const FacebookProofPage = lazyPage(() =>
  import('../pages/FacebookProofPage.js').then((m) => ({ default: m.FacebookProofPage })),
);
export const InviteAcceptedPage = lazyPage(() =>
  import('../pages/InviteAcceptedPage.js').then((m) => ({ default: m.InviteAcceptedPage })),
);
export const InviteRegistrationPage = lazyPage(() =>
  import('../pages/InviteRegistrationPage.js').then((m) => ({ default: m.InviteRegistrationPage })),
);
export const MachinesPage = lazyPage(() =>
  import('../pages/MachinesPage.js').then((m) => ({ default: m.MachinesPage })),
);
export const NativeSocialPage = lazyPage(() =>
  import('../pages/NativeSocialPage.js').then((m) => ({ default: m.NativeSocialPage })),
);
export const OrganisationAccessPage = lazyPage(() =>
  import('../pages/OrganisationAccessPage.js').then((m) => ({ default: m.OrganisationAccessPage })),
);
export const OrganisationRecoveryPage = lazyPage(() =>
  import('../pages/OrganisationRecoveryPage.js').then((m) => ({
    default: m.OrganisationRecoveryPage,
  })),
);
export const ProductDeletionPage = lazyPropsPage<{ product: string; rejoin: boolean }>(() =>
  import('../pages/ProductDeletionPage.js').then((m) => ({ default: m.ProductDeletionPage })),
);
export const RegisterPage = lazyPage(() =>
  import('../pages/RegisterPage.js').then((m) => ({ default: m.RegisterPage })),
);
export const RegistrationVerificationPage = lazyPage(() =>
  import('../pages/RegistrationVerificationPage.js').then((m) => ({
    default: m.RegistrationVerificationPage,
  })),
);
export const ResetPasswordPage = lazyPage(() =>
  import('../pages/ResetPasswordPage.js').then((m) => ({ default: m.ResetPasswordPage })),
);
export const SetPasswordPage = lazyPage(() =>
  import('../pages/SetPasswordPage.js').then((m) => ({ default: m.SetPasswordPage })),
);
export const SignedInPage = lazyPage(() =>
  import('../pages/SignedInPage.js').then((m) => ({ default: m.SignedInPage })),
);
export const SigningPage = lazyPage(() =>
  import('../pages/SigningPage.js').then((m) => ({ default: m.SigningPage })),
);
export const TeamChooserPage = lazyPage(() =>
  import('../pages/TeamChooserPage.js').then((m) => ({ default: m.TeamChooserPage })),
);
export const TwoFactorSetupPage = lazyPage(() =>
  import('../pages/TwoFactorSetupPage.js').then((m) => ({ default: m.TwoFactorSetupPage })),
);
export const TwoFactorVerifyPage = lazyPage(() =>
  import('../pages/TwoFactorVerifyPage.js').then((m) => ({ default: m.TwoFactorVerifyPage })),
);
