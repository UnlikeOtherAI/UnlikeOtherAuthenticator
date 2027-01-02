import { lazy, Suspense, type ComponentType } from 'react';
import { Navigate, Route, Routes } from 'react-router';

import { AdminSessionGuard } from '../features/auth/admin-session';
import { OnboardingProvider } from '../features/onboarding/OnboardingContext';
import { AdminUiProvider } from '../features/shell/admin-ui';
import { LoginPage } from '../pages/LoginPage';
import { AdminLayoutPreloadable, DashboardPagePreloadable } from './preloadable';

function lazyNamed<T extends Record<string, unknown>, K extends keyof T>(
  loader: () => Promise<T>,
  exportName: K,
) {
  return lazy(() => loader().then((m) => ({ default: m[exportName] as ComponentType })));
}

const AdminLayout = AdminLayoutPreloadable.Component;
const AdminAuthCallbackPage = lazyNamed(() => import('../pages/AdminAuthCallbackPage'), 'AdminAuthCallbackPage');
const DashboardPage = DashboardPagePreloadable.Component;
const NativeAppsPage = lazyNamed(() => import('../pages/NativeAppsPage'), 'NativeAppsPage');
const NativeAppDetailPage = lazyNamed(() => import('../pages/NativeAppDetailPage'), 'NativeAppDetailPage');
const IntegrationRequestsPage = lazyNamed(() => import('../pages/IntegrationRequestsPage'), 'IntegrationRequestsPage');
const DirectoryDomainsPage = lazyNamed(() => import('../pages/DirectoryDomainsPage'), 'DirectoryDomainsPage');
const DomainDetailPage = lazyNamed(() => import('../pages/DomainDetailPage'), 'DomainDetailPage');
const OrganisationsPage = lazyNamed(() => import('../pages/OrganisationsPage'), 'OrganisationsPage');
const OrganisationDetailPage = lazyNamed(() => import('../pages/OrganisationDetailPage'), 'OrganisationDetailPage');
const TeamDetailPage = lazyNamed(() => import('../pages/TeamDetailPage'), 'TeamDetailPage');
const TeamsPage = lazyNamed(() => import('../pages/TeamsPage'), 'TeamsPage');
const OnboardingPage = lazyNamed(() => import('../features/onboarding/OnboardingPage'), 'OnboardingPage');
const UsersPage = lazyNamed(() => import('../pages/UsersPage'), 'UsersPage');
const UserDetailPage = lazyNamed(() => import('../pages/UserDetailPage'), 'UserDetailPage');
const SuperUsersPage = lazyNamed(() => import('../pages/SuperUsersPage'), 'SuperUsersPage');
const LogsPage = lazyNamed(() => import('../pages/LogsPage'), 'LogsPage');
const ConnectionErrorsPage = lazyNamed(() => import('../pages/ConnectionErrorsPage'), 'ConnectionErrorsPage');
const SignupFunnelPage = lazyNamed(() => import('../pages/SignupFunnelPage'), 'SignupFunnelPage');
const FeatureFlagsPage = lazyNamed(() => import('../pages/FeatureFlagsPage'), 'FeatureFlagsPage');
const FeatureAudienceGroupPage = lazyNamed(() => import('../pages/FeatureAudienceGroupPage'), 'FeatureAudienceGroupPage');
const FeatureFlagDetailPage = lazyNamed(() => import('../pages/FeatureFlagDetailPage'), 'FeatureFlagDetailPage');
const ApiKeysPage = lazyNamed(() => import('../pages/ApiKeysPage'), 'ApiKeysPage');
const BillingPage = lazyNamed(() => import('../pages/BillingPage'), 'BillingPage');
const SettingsPage = lazyNamed(() => import('../pages/SettingsPage'), 'SettingsPage');
const BansPage = lazyNamed(() => import('../pages/BansPage'), 'BansPage');
const DeletionJobPage = lazyNamed(() => import('../pages/DeletionJobPage'), 'DeletionJobPage');
const LifecycleTemplatesPage = lazyNamed(() => import('../pages/LifecycleTemplatesPage'), 'LifecycleTemplatesPage');
const DelegationsPage = lazyNamed(() => import('../pages/DelegationsPage'), 'DelegationsPage');

const routeFallback = (
  <p role="status" className="p-4 text-sm text-gray-400">
    Loading...
  </p>
);

const shellFallback = (
  <div className="flex h-full items-center justify-center bg-gray-50">
    <p role="status" className="text-sm text-gray-400">
      Loading admin...
    </p>
  </div>
);

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/auth/callback"
        element={
          <Suspense fallback={shellFallback}>
            <AdminAuthCallbackPage />
          </Suspense>
        }
      />
      <Route
        element={
          <AdminSessionGuard>
            <AdminUiProvider>
              <OnboardingProvider>
                <Suspense fallback={shellFallback}>
                  <AdminLayout />
                </Suspense>
              </OnboardingProvider>
            </AdminUiProvider>
          </AdminSessionGuard>
        }
      >
        <Route index element={<Suspense key="dashboard" fallback={routeFallback}><DashboardPage /></Suspense>} />
        <Route path="dashboard" element={<Suspense key="dashboard" fallback={routeFallback}><DashboardPage /></Suspense>} />
        <Route path="apps" element={<Suspense key="apps" fallback={routeFallback}><NativeAppsPage /></Suspense>} />
        <Route path="apps/:appId" element={<Suspense key="app-detail" fallback={routeFallback}><NativeAppDetailPage /></Suspense>} />
        <Route path="integrations" element={<Suspense key="integrations" fallback={routeFallback}><IntegrationRequestsPage /></Suspense>} />
        <Route path="domains" element={<Suspense key="domains" fallback={routeFallback}><DirectoryDomainsPage /></Suspense>} />
        <Route path="domains/:domainId" element={<Suspense key="domain-detail" fallback={routeFallback}><DomainDetailPage /></Suspense>} />
        <Route path="organisations" element={<Suspense key="organisations" fallback={routeFallback}><OrganisationsPage /></Suspense>} />
        <Route path="organisations/:orgId" element={<Suspense key="organisation-detail" fallback={routeFallback}><OrganisationDetailPage /></Suspense>} />
        <Route path="organisations/:orgId/teams/:teamId" element={<Suspense key="team-detail" fallback={routeFallback}><TeamDetailPage /></Suspense>} />
        <Route path="teams" element={<Suspense key="teams" fallback={routeFallback}><TeamsPage /></Suspense>} />
        <Route path="onboarding" element={<Suspense key="onboarding" fallback={routeFallback}><OnboardingPage /></Suspense>} />
        <Route path="users" element={<Suspense key="users" fallback={routeFallback}><UsersPage /></Suspense>} />
        <Route path="users/:userId" element={<Suspense key="user-detail" fallback={routeFallback}><UserDetailPage /></Suspense>} />
        <Route path="superusers" element={<Suspense key="superusers" fallback={routeFallback}><SuperUsersPage /></Suspense>} />
        <Route path="logs" element={<Suspense key="logs" fallback={routeFallback}><LogsPage /></Suspense>} />
        <Route path="connection-errors" element={<Suspense key="connection-errors" fallback={routeFallback}><ConnectionErrorsPage /></Suspense>} />
        <Route path="signup-funnel" element={<Suspense key="signup-funnel" fallback={routeFallback}><SignupFunnelPage /></Suspense>} />
        <Route path="feature-flags" element={<Suspense key="feature-flags" fallback={routeFallback}><FeatureFlagsPage /></Suspense>} />
        <Route path="feature-flags/:appId/groups/:groupId" element={<Suspense key="feature-group" fallback={routeFallback}><FeatureAudienceGroupPage /></Suspense>} />
        <Route path="feature-flags/:appId" element={<Suspense key="feature-flag-detail" fallback={routeFallback}><FeatureFlagDetailPage /></Suspense>} />
        <Route path="api-keys" element={<Suspense key="api-keys" fallback={routeFallback}><ApiKeysPage /></Suspense>} />
        <Route path="billing" element={<Suspense key="billing" fallback={routeFallback}><BillingPage /></Suspense>} />
        <Route path="settings" element={<Suspense key="settings" fallback={routeFallback}><SettingsPage /></Suspense>} />
        <Route path="bans" element={<Suspense key="bans" fallback={routeFallback}><BansPage /></Suspense>} />
        <Route path="deletion-jobs/:jobId" element={<Suspense key="deletion-job" fallback={routeFallback}><DeletionJobPage /></Suspense>} />
        <Route path="access-reasons" element={<Suspense key="access-reasons" fallback={routeFallback}><LifecycleTemplatesPage /></Suspense>} />
        <Route path="delegations" element={<Suspense key="delegations" fallback={routeFallback}><DelegationsPage /></Suspense>} />
      </Route>
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}
