import type { PrismaClient, SessionAssurance } from '@prisma/client';

import { getAdminAuthDomain } from '../config/env.js';
import { avatarImageBaseUrl, publicTeamAvatarImageUrl } from '../utils/avatar-url.js';
import { digestDomainClientHash } from '../utils/client-hash.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { assuranceValidationAnswer } from './confidential-assurance-validation.service.js';
import { hasMailboxSource } from './credential-admission.service.js';
import { assertDomainClientHash, secureEqualHex } from './domain-secret-verify.service.js';
import { isActiveLifecycle, isActiveUser } from './entity-lifecycle.service.js';
import type { OrgContext } from './org-context.service.js';
import { queryOrgMeFastRow } from './org-me-fast.query.js';
import { GUEST_ROLE } from './role-grants.js';
import type { SidebarPendingInvite, TeamEntry } from './team-directory.service.js';

export type FastOrgMeResult = {
  org: (OrgContext & { team_directory: TeamEntry[]; pending_invites: SidebarPendingInvite[] }) | null;
  self: { id: string; name: string | null; email: string | null; userKey: string | null; lifecycleStatus: string };
  systemAdmin: boolean;
  assurance: (ReturnType<typeof assuranceValidationAnswer> & { org_id: string | null; team_id: string | null }) | undefined;
};

function deny(): never {
  throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
}

function denyAccess(): never {
  throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
}

function denyAssurance(): never {
  throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE');
}

function compareTeamEntries(a: TeamEntry, b: TeamEntry): number {
  const aTime = a.lastLoginAt ? a.lastLoginAt.getTime() : null;
  const bTime = b.lastLoginAt ? b.lastLoginAt.getTime() : null;
  if (aTime !== bTime) {
    if (aTime === null) return 1;
    if (bTime === null) return -1;
    return bTime - aTime;
  }
  return a.name.localeCompare(b.name);
}

/**
 * Single-SQL fast path for `GET /org/me` inside the pinned BYPASSRLS admin transaction.
 * Acquires the shared policy and user locks in canonical order inside the CTE, verifies
 * live user/domain/team/assurance authority, and loads self, system_admin, org context,
 * sidebar teams, and pending invites in one round trip. Falls back cleanly for complex
 * assurance chains, SSO enforcement, agent grants, or cross-domain org tokens.
 */
export async function tryFastGetOrgMe(
  prisma: Partial<PrismaClient>,
  params: {
    userId: string;
    tokenVersion: number;
    domain: string;
    domainAuthClientId: string;
    domainAuthClientDomainId: string;
    assuranceId?: string;
    selectedOrgId?: string;
    selectedTeamId?: string;
    claimOrgId?: string;
    groupsEnabled: boolean;
  },
): Promise<{ handled: false } | { handled: true; result: FastOrgMeResult }> {
  if (typeof prisma.$queryRaw !== 'function' || 'mock' in prisma.$queryRaw) {
    return { handled: false };
  }

  const normalizedDomain = normalizeDomain(params.domain);
  const adminDomain = normalizeDomain(getAdminAuthDomain());
  const clientHash = assertDomainClientHash(params.domainAuthClientId);
  const domainDigest = digestDomainClientHash(clientHash);
  const now = new Date();

  const hasAssurance = Boolean(params.assuranceId);
  const checkSelectedOrg = Boolean(params.selectedOrgId);
  const checkSelectedTeam = Boolean(params.selectedTeamId);

  const r = await queryOrgMeFastRow(prisma as Pick<PrismaClient, '$queryRaw'>, {
    userId: params.userId,
    normalizedDomain,
    adminDomain,
    assuranceId: params.assuranceId,
    selectedOrgId: params.selectedOrgId,
    selectedTeamId: params.selectedTeamId,
    claimOrgId: params.claimOrgId,
    groupsEnabled: params.groupsEnabled,
    now,
  });
  if (!r || r._fp !== 1) return { handled: false };

  // 1. Validate live user, domain auth, and selected org/team authority
  if (
    !r.u_id ||
    !isActiveUser({ lifecycleStatus: r.u_lifecycle_status ?? undefined, accountExpiresAt: r.u_account_expires_at }, now) ||
    r.u_token_version !== params.tokenVersion
  ) {
    deny();
  }
  if (checkSelectedTeam) {
    if (
      !r.sel_team_id ||
      !isActiveLifecycle(r.sel_team_lifecycle ?? undefined) ||
      (params.selectedOrgId && params.selectedOrgId !== r.sel_team_org_id) ||
      !isActiveLifecycle(r.sel_team_org_lifecycle ?? undefined)
    ) {
      denyAccess();
    }
  } else if (checkSelectedOrg) {
    if (!r.sel_org_id || !isActiveLifecycle(r.sel_org_lifecycle ?? undefined)) denyAccess();
  }
  if (checkSelectedOrg && r.sel_om_status !== 'ACTIVE') deny();
  if (checkSelectedTeam && !r.sel_team_authority) deny();

  if (!r.dom_id || r.dom_status === 'disabled' || !r.dom_secret_digests?.length) {
    throw new AppError('UNAUTHORIZED', 401);
  }
  if (!r.dom_secret_digests.some((d) => secureEqualHex(domainDigest, d))) {
    throw new AppError('UNAUTHORIZED', 401);
  }
  if (r.dom_id !== params.domainAuthClientDomainId) deny();

  // 2. Validate session assurance (fallback on chained/SSO/non-ASCII email)
  let proof: SessionAssurance | undefined;
  if (hasAssurance) {
    if (
      !r.sa_id || !r.sa_reference_hash || !r.sa_user_id || r.sa_credential_epoch === null ||
      !r.sa_client_domain || !r.sa_family_id || !r.sa_method || !r.sa_observed_at ||
      !r.sa_mfa_source || !r.sa_expires_at
    ) {
      denyAssurance();
    }
    if (r.sa_parent_id || r.sa_derived_from_id || r.sa_method === 'sso') {
      return { handled: false };
    }
    const amr = r.sa_amr ?? [];
    const needsMailbox = r.sa_method === 'independent' && r.sa_mfa_source !== 'uoa_totp' && hasMailboxSource(amr);
    if (needsMailbox && r.u_email) {
      for (let i = 0; i < r.u_email.length; i += 1) {
        if (r.u_email.charCodeAt(i) > 0x7f) return { handled: false };
      }
      if (r.u_email.indexOf('@') !== r.u_email.lastIndexOf('@')) return { handled: false };
    }
    if (
      r.sa_user_id !== params.userId ||
      r.sa_client_domain !== normalizedDomain ||
      r.sa_credential_epoch !== params.tokenVersion ||
      r.sa_org_id !== (params.selectedOrgId ?? null) ||
      r.sa_team_id !== (params.selectedTeamId ?? null) ||
      r.sa_revoked_at ||
      r.sa_expires_at <= now ||
      r.sa_observed_at.getTime() > now.getTime() + 120_000 ||
      (r.sa_authenticated_at && r.sa_authenticated_at.getTime() > now.getTime() + 120_000) ||
      (r.sa_team_id && !r.sa_org_id) ||
      !r.sa_has_valid_family
    ) {
      denyAssurance();
    }
    if (r.sa_org_id) {
      if (r.sa_om_status !== 'ACTIVE' || r.sa_org_lifecycle !== 'ACTIVE') denyAssurance();
      if ((r.sa_osp_generation ?? 0) !== (r.sa_policy_generation ?? 0)) denyAssurance();
    }
    if (r.sa_team_id && !r.sa_has_team_authority) denyAssurance();
    if (needsMailbox && (r.sa_has_external_identity || r.sa_has_verified_email_domain)) {
      throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED');
    }
    proof = {
      id: r.sa_id,
      referenceHash: r.sa_reference_hash,
      userId: r.sa_user_id,
      credentialEpoch: r.sa_credential_epoch,
      clientDomain: r.sa_client_domain,
      orgId: r.sa_org_id,
      teamId: r.sa_team_id,
      familyId: r.sa_family_id,
      parentId: null,
      derivedFromId: null,
      connectionId: null,
      connectionRevision: null,
      connectionGeneration: null,
      externalIdentityId: null,
      method: r.sa_method,
      observedAt: r.sa_observed_at,
      authenticatedAt: r.sa_authenticated_at,
      mfaSource: r.sa_mfa_source,
      amr,
      acr: r.sa_acr,
      policyGeneration: r.sa_policy_generation ?? 0,
      expiresAt: r.sa_expires_at,
      revokedAt: null,
    };
  }

  // Fallback for cross-domain selected org or active SSO enforcement
  if (!r.org_id && params.selectedOrgId) return { handled: false };
  if (r.org_id && r.org_sso_enforcement && r.org_sso_enforcement !== 'off') return { handled: false };

  let orgResult: FastOrgMeResult['org'] = null;
  if (r.org_id && r.org_role && r.tenant_slug) {
    const unpaid = r.unpaid_team_ids ?? [];
    if (!unpaid.some((tid) => tid === null)) {
      const unpaidSet = unpaid.length > 0
        ? new Set(unpaid.filter((tid): tid is string => typeof tid === 'string'))
        : null;
      const teamRoles: Record<string, string> = {};
      const teams: string[] = [];
      for (const item of r.org_team_memberships ?? []) {
        if (unpaidSet?.has(item.teamId)) continue;
        teamRoles[item.teamId] = item.teamRole;
        teams.push(item.teamId);
      }
      const isManager = r.org_role === 'owner' || r.org_role === 'admin' || r.org_owner_id === params.userId;
      if (isManager) {
        const managerRole = r.org_owner_id === params.userId ? 'owner' : r.org_role;
        for (const tid of teams) {
          if (teamRoles[tid] === GUEST_ROLE) teamRoles[tid] = managerRole;
        }
        const existing = new Set(teams);
        for (const tid of r.org_managed_team_ids ?? []) {
          if (unpaidSet?.has(tid) || existing.has(tid)) continue;
          teams.push(tid);
          teamRoles[tid] = managerRole;
        }
        teams.sort();
      }
      const ctx: OrgContext = {
        org_id: r.org_id,
        tenant_slug: r.tenant_slug,
        org_role: r.org_role,
        teams,
        team_roles: teamRoles,
      };
      if (params.groupsEnabled) {
        const gm = r.org_group_memberships ?? [];
        const groups = gm.map((g) => g.groupId);
        const groupAdmins = gm.filter((g) => g.isAdmin).map((g) => g.groupId);
        if (groups.length > 0) ctx.groups = groups;
        if (groupAdmins.length > 0) ctx.group_admin = groupAdmins;
      }

      const avatarBase = avatarImageBaseUrl();
      const teamDirectory: TeamEntry[] = (r.sidebar_teams ?? [])
        .map((st) => ({
          teamId: st.team_id,
          orgId: st.org_id,
          name: st.name,
          slug: st.slug,
          orgName: st.org_name,
          orgSlug: st.org_slug,
          iconUrl: st.icon_url,
          avatarImageUrl: publicTeamAvatarImageUrl({
            baseUrl: avatarBase,
            teamId: st.team_id,
            updatedAt: st.updated_at ? new Date(st.updated_at) : new Date(0),
          }),
          role: st.role,
          ...(st.role === GUEST_ROLE
            ? {
                guestInvitation: st.guest_invite_id
                  ? { inviteId: st.guest_invite_id, clientReference: st.guest_client_reference }
                  : null,
              }
            : {}),
          lastLoginAt: st.last_login_at ? new Date(st.last_login_at) : null,
        }))
        .sort(compareTeamEntries);

      const pendingInvites: SidebarPendingInvite[] = (r.pending_invites ?? []).map((inv) => ({
        inviteId: inv.id,
        orgId: inv.org_id,
        orgName: inv.org_name,
        orgSlug: inv.org_slug,
        teamId: inv.team_id,
        teamName: inv.team_name,
        invitedBy: inv.invited_by_name?.trim() || inv.inviter_user_name?.trim() || null,
        expiresAt: inv.expires_at ? new Date(inv.expires_at) : null,
      }));

      orgResult = { ...ctx, team_directory: teamDirectory, pending_invites: pendingInvites };
    }
  }

  return {
    handled: true,
    result: {
      org: orgResult,
      self: {
        id: r.u_id,
        name: r.u_name,
        email: r.u_email,
        userKey: r.u_user_key,
        lifecycleStatus: r.u_lifecycle_status ?? 'ACTIVE',
      },
      systemAdmin: Boolean(r.is_platform_superuser),
      assurance:
        proof && r.domain_role
          ? { ...assuranceValidationAnswer(proof), org_id: proof.orgId, team_id: proof.teamId }
          : undefined,
    },
  };
}
