import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminService } from '../../services/admin-service';
import { adminDirectoryService } from '../../services/admin-directory-service';
import type { AgreementSignatureSearchInput } from '../../services/admin-service';
import type { AppFlagSummary, AppPlatformKind, IntegrationRequestStatus } from './types';
import type { KillSwitchInput } from '../../services/admin-service';

export function useDashboardQuery() {
  return useQuery({ queryKey: ['admin', 'dashboard'], queryFn: adminService.getDashboard });
}

export function useDomainsQuery() {
  return useQuery({ queryKey: ['admin', 'domains'], queryFn: adminService.getDomains });
}

export function useDomainQuery(domain: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'domain', domain],
    queryFn: () => adminService.getDomain(domain ?? ''),
    enabled: Boolean(domain),
  });
}

export function useDomainSignaturesQuery(domain: string | null | undefined) {
  return useQuery({
    queryKey: ['admin', 'domain-signatures', domain],
    queryFn: () => adminService.getDomainSignatures(domain ?? ''),
    enabled: Boolean(domain),
  });
}

export function useDomainAgreementSignaturesQuery(
  domain: string,
  input: AgreementSignatureSearchInput,
  enabled = true,
) {
  return useQuery({
    queryKey: ['admin', 'domain-signatures', domain, 'records', input],
    queryFn: () => adminService.searchDomainAgreementSignatures(domain, input),
    enabled: Boolean(domain) && enabled,
  });
}

export function useOrganisationsQuery(search?: string, enabled = true) {
  const q = search?.trim() || '';
  return useQuery({
    queryKey: q ? ['admin', 'organisations', q] : ['admin', 'organisations'],
    queryFn: ({ signal }) =>
      q ? adminDirectoryService.getOrganisations({ q }, signal) : adminDirectoryService.getOrganisations(undefined, signal),
    enabled,
    placeholderData: keepPreviousData,
  });
}

export function useCreateOrganisationMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: adminService.createOrganisation,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'organisations'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'domains'] });
    },
  });
}

export function useOrganisationQuery(orgId: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'organisation', orgId],
    queryFn: () => adminService.getOrganisation(orgId ?? ''),
    enabled: Boolean(orgId),
  });
}

export function useTeamsQuery(enabled = true) {
  return useQuery({ queryKey: ['admin', 'teams'], queryFn: adminService.getTeams, enabled });
}

export function useTeamQuery(orgId: string | undefined, teamId: string | undefined) {
  return useQuery({
    queryKey: ['admin', 'team', orgId, teamId],
    queryFn: () => adminService.getTeam(orgId ?? '', teamId ?? ''),
    enabled: Boolean(orgId && teamId),
  });
}

function teamAvatarQueryKey(teamId: string | null | undefined) {
  return ['avatar', 'team', teamId];
}

export function useTeamAvatarQuery(teamId: string | null | undefined) {
  return useQuery({
    queryKey: teamAvatarQueryKey(teamId),
    queryFn: () => adminService.getTeamAvatar(teamId ?? ''),
    enabled: Boolean(teamId),
    // Same rationale as user avatars: rarely changing and cosmetic on failure, so cache
    // generously and never retry behind a table.
    staleTime: 300_000,
    retry: false,
  });
}

export function useUploadTeamAvatarMutation(teamId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (file: File) => adminService.uploadTeamAvatar(teamId, file),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: teamAvatarQueryKey(teamId) });
    },
  });
}

export function useDeleteTeamAvatarMutation(teamId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => adminService.deleteTeamAvatar(teamId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: teamAvatarQueryKey(teamId) });
    },
  });
}

export function useUsersQuery(
  deletionRequested = false,
  search?: string,
  domain?: string,
  status?: string,
) {
  const q = search?.trim() || '';
  const dom = domain && domain !== 'all' ? domain.trim() : '';
  const st = status && ['active', 'expired', 'banned', 'disabled'].includes(status) ? status : '';
  const hasFilter = Boolean(q || dom || st);
  return useQuery({
    queryKey: hasFilter
      ? ['admin', 'users', { deletionRequested, q, domain: dom, status: st }]
      : deletionRequested
        ? ['admin', 'users', 'deletion-requested']
        : ['admin', 'users'],
    queryFn: ({ signal }) =>
      adminDirectoryService.getUsers(
        hasFilter
          ? { deletionRequested, q, domain: dom, status: st || undefined }
          : { deletionRequested },
        signal,
      ),
    placeholderData: keepPreviousData,
  });
}

export function useCreateUserMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: adminService.createUser,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'domains'] });
    },
  });
}

export function useUserQuery(userId: string | null) {
  return useQuery({
    queryKey: ['admin', 'user', userId],
    queryFn: () => adminService.getUser(userId ?? ''),
    enabled: Boolean(userId),
  });
}

function userAvatarQueryKey(userId: string | null | undefined) {
  return ['avatar', 'user', userId];
}

export function useUserAvatarQuery(userId: string | null | undefined) {
  return useQuery({
    queryKey: userAvatarQueryKey(userId),
    queryFn: () => adminService.getUserAvatar(userId ?? ''),
    enabled: Boolean(userId),
    // Avatars change rarely and a failure is cosmetic: cache generously and do not
    // retry, so a broken avatar never turns into repeated requests behind a table.
    staleTime: 300_000,
    retry: false,
  });
}

/**
 * A mutation changes both the image and the user's `avatarSource`, so the user record is
 * invalidated alongside the blob to keep the detail-page badge honest.
 */
function invalidateUserAvatar(queryClient: ReturnType<typeof useQueryClient>, userId: string) {
  void queryClient.invalidateQueries({ queryKey: userAvatarQueryKey(userId) });
  void queryClient.invalidateQueries({ queryKey: ['admin', 'user', userId] });
}

export function useUploadUserAvatarMutation(userId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (file: File) => adminService.uploadUserAvatar(userId, file),
    onSuccess: () => {
      invalidateUserAvatar(queryClient, userId);
    },
  });
}

export function useDeleteUserAvatarMutation(userId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => adminService.deleteUserAvatar(userId),
    onSuccess: () => {
      invalidateUserAvatar(queryClient, userId);
    },
  });
}

export function useLogsQuery() {
  return useQuery({ queryKey: ['admin', 'logs'], queryFn: adminService.getLogs });
}

export function useHandshakeErrorsQuery() {
  return useQuery({ queryKey: ['admin', 'handshake-errors'], queryFn: adminService.getHandshakeErrors });
}

export function useSettingsQuery() {
  return useQuery({ queryKey: ['admin', 'settings'], queryFn: adminService.getSettings });
}

export function useBansQuery() {
  return useQuery({
    queryKey: ['admin', 'bans'],
    queryFn: ({ signal }) => adminDirectoryService.getBans(signal),
  });
}

export function useCreateBanMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: adminService.createBan,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bans'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] });
    },
  });
}

export function useDeleteBanMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => adminService.deleteBan(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bans'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] });
    },
  });
}

export function useCreateAppMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { name: string; identifier: string; platform: AppPlatformKind; domain: string; orgId: string }) =>
      adminService.createApp(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] });
    },
  });
}

function invalidateFeatureFlagQueries(queryClient: ReturnType<typeof useQueryClient>, updatedApp?: AppFlagSummary) {
  if (updatedApp) {
    queryClient.setQueryData<Awaited<ReturnType<typeof adminService.getSettings>>>(
      ['admin', 'settings'],
      (current) =>
        current
          ? {
              ...current,
              apps: current.apps.map((app) => (app.id === updatedApp.id ? updatedApp : app)),
            }
          : current,
    );
  }

  void queryClient.invalidateQueries({ queryKey: ['admin', 'dashboard'] });
  void queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] });
}

export function useCreateFeatureFlagMutation(appId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { key: string; description?: string; defaultState: boolean }) =>
      adminService.createFeatureFlag(appId, input),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useUpdateFeatureFlagMutation(appId: string, flagId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { key: string; description?: string; defaultState: boolean }) =>
      adminService.updateFeatureFlag(appId, flagId, input),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useDeleteFeatureFlagMutation(appId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (flagId: string) => adminService.deleteFeatureFlag(appId, flagId),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useCreateKillSwitchMutation(appId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: KillSwitchInput) => adminService.createKillSwitch(appId, input),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useUpdateKillSwitchMutation(appId: string, killSwitchId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: KillSwitchInput) => adminService.updateKillSwitch(appId, killSwitchId, input),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useDeleteKillSwitchMutation(appId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (killSwitchId: string) => adminService.deleteKillSwitch(appId, killSwitchId),
    onSuccess: (updatedApp) => invalidateFeatureFlagQueries(queryClient, updatedApp),
  });
}

export function useIntegrationRequestsQuery(status?: IntegrationRequestStatus, enabled = true) {
  return useQuery({
    queryKey: ['admin', 'integration-requests', status ?? 'all'],
    queryFn: () => adminService.getIntegrationRequests(status),
    enabled,
  });
}

export function useIntegrationRequestQuery(id: string | null | undefined) {
  return useQuery({
    queryKey: ['admin', 'integration-request', id],
    queryFn: () => adminService.getIntegrationRequest(id ?? ''),
    enabled: Boolean(id),
  });
}

export function useDomainJwksQuery(domain: string | null | undefined) {
  return useQuery({
    queryKey: ['admin', 'domain-jwks', domain],
    queryFn: () => adminService.getDomainJwks(domain ?? ''),
    enabled: Boolean(domain),
  });
}

export function useDomainEmailQuery(domain: string | null | undefined) {
  return useQuery({
    queryKey: ['admin', 'domain-email', domain],
    queryFn: () => adminService.getDomainEmail(domain ?? ''),
    enabled: Boolean(domain),
  });
}

export function useApiKeysQuery() {
  return useQuery({ queryKey: ['admin', 'api-keys'], queryFn: adminService.listApiKeys });
}

export function useCreateApiKeyMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    gcTime: 0,
    mutationFn: (input: { name: string; expiresAt?: string | null }) => adminService.createApiKey(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'api-keys'] });
    },
  });
}

export function useRevokeApiKeyMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => adminService.revokeApiKey(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'api-keys'] });
    },
  });
}

export function useSuperusersQuery() {
  return useQuery({ queryKey: ['admin', 'superusers'], queryFn: adminService.getSuperusers });
}

export function useSuperuserSearchQuery(query: string) {
  return useQuery({
    queryKey: ['admin', 'superusers', 'search', query],
    queryFn: () => adminService.searchSuperusers(query),
    enabled: query.trim().length > 1,
  });
}
