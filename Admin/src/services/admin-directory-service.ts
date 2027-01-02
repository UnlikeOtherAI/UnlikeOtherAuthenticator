import type { AdminData, Organisation, UserSummary } from '../features/admin/types';
import { createApiClient } from './api-client';

const api = createApiClient();

export const adminDirectoryService = {
  getBans: (signal?: AbortSignal) => api.get<AdminData['bans']>('/internal/admin/bans', { signal }),
  getOrganisations: (params?: { q?: string; domain?: string }, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (params?.q?.trim()) query.set('q', params.q.trim());
    if (params?.domain?.trim() && params.domain !== 'all') query.set('domain', params.domain.trim());
    const qs = query.toString();
    return api.get<Organisation[]>(
      qs ? `/internal/admin/organisations?${qs}` : '/internal/admin/organisations',
      { signal },
    );
  },
  getUsers: (
    params?: { deletionRequested?: boolean; q?: string; domain?: string; status?: string },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    if (params?.deletionRequested) query.set('deletionRequested', 'true');
    if (params?.q?.trim()) query.set('q', params.q.trim());
    if (params?.domain?.trim() && params.domain !== 'all') query.set('domain', params.domain.trim());
    if (params?.status && ['active', 'expired', 'banned', 'disabled'].includes(params.status)) {
      query.set('status', params.status);
    }
    const qs = query.toString();
    return api.get<UserSummary[]>(
      qs ? `/internal/admin/users?${qs}` : '/internal/admin/users',
      { signal },
    );
  },
  updateOrganisationMemberRole: (orgId: string, userId: string, role: 'member' | 'admin') =>
    api.patch<Organisation | null>(
      `/internal/admin/organisations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      { role },
    ),
};
