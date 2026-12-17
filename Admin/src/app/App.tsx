import { OnboardingPage, OnboardingProvider } from '../features/onboarding/OnboardingPage';
import { DeletionJobPage } from '../pages/DeletionJobPage';
import { Navigate, Route, Routes } from 'react-router';
import { NativeAppsPage } from '../pages/NativeAppsPage';
import { NativeAppDetailPage } from '../pages/NativeAppDetailPage';

import { AdminSessionGuard } from '../features/auth/admin-session';
import { AdminUiProvider } from '../features/shell/admin-ui';
import { AdminLayout } from '../layouts/AdminLayout';
import { AdminAuthCallbackPage } from '../pages/AdminAuthCallbackPage';
import { ApiKeysPage } from '../pages/ApiKeysPage';
import { BillingPage } from '../pages/BillingPage';
import { ConnectionErrorsPage } from '../pages/ConnectionErrorsPage';
import { FeatureAudienceGroupPage } from '../pages/FeatureAudienceGroupPage';
import { FeatureFlagDetailPage } from '../pages/FeatureFlagDetailPage';
import { FeatureFlagsPage } from '../pages/FeatureFlagsPage';
import { DashboardPage } from '../pages/DashboardPage';
import { DirectoryDomainsPage } from '../pages/DirectoryDomainsPage';
import { DomainDetailPage } from '../pages/DomainDetailPage';
import { IntegrationRequestsPage } from '../pages/IntegrationRequestsPage';
import { LogsPage } from '../pages/LogsPage';
import { LoginPage } from '../pages/LoginPage';
import { OrganisationDetailPage } from '../pages/OrganisationDetailPage';
import { OrganisationsPage } from '../pages/OrganisationsPage';
import { SignupFunnelPage } from '../pages/SignupFunnelPage';
import { SettingsPage, BansPage, DelegationsPage, LifecycleTemplatesPage } from '../pages/SettingsPage';
import { SuperUsersPage } from '../pages/SuperUsersPage';
import { TeamDetailPage } from '../pages/TeamDetailPage';
import { UserDetailPage } from '../pages/UserDetailPage';
import { TeamsPage } from '../pages/TeamsPage';
import { UsersPage } from '../pages/UsersPage';

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/auth/callback" element={<AdminAuthCallbackPage />} />
      <Route
        element={
          <AdminSessionGuard>
            <AdminUiProvider>
              <OnboardingProvider><AdminLayout /></OnboardingProvider>
            </AdminUiProvider>
          </AdminSessionGuard>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route path="apps" element={<NativeAppsPage />} />
        <Route path="apps/:appId" element={<NativeAppDetailPage />} />
        <Route path="integrations" element={<IntegrationRequestsPage />} />
        <Route path="domains" element={<DirectoryDomainsPage />} />
        <Route path="domains/:domainId" element={<DomainDetailPage />} />
        <Route path="organisations" element={<OrganisationsPage />} />
        <Route path="organisations/:orgId" element={<OrganisationDetailPage />} />
        <Route path="organisations/:orgId/teams/:teamId" element={<TeamDetailPage />} />
        <Route path="teams" element={<TeamsPage />} />
        <Route path="onboarding" element={<OnboardingPage />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="users/:userId" element={<UserDetailPage />} />
        <Route path="superusers" element={<SuperUsersPage />} />
        <Route path="logs" element={<LogsPage />} />
        <Route path="connection-errors" element={<ConnectionErrorsPage />} />
        <Route path="signup-funnel" element={<SignupFunnelPage />} />
        <Route path="feature-flags" element={<FeatureFlagsPage />} />
        <Route path="feature-flags/:appId/groups/:groupId" element={<FeatureAudienceGroupPage />} />
        <Route path="feature-flags/:appId" element={<FeatureFlagDetailPage />} />
        <Route path="api-keys" element={<ApiKeysPage />} />
        <Route path="billing" element={<BillingPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="bans" element={<BansPage />} />
        <Route path="deletion-jobs/:jobId" element={<DeletionJobPage />} />
        <Route path="access-reasons" element={<LifecycleTemplatesPage />} />
        <Route path="delegations" element={<DelegationsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Routes>
  );
}
