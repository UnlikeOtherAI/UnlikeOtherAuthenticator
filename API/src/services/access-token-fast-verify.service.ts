import { Prisma, type PrismaClient } from '@prisma/client';

import { getAdminAuthDomain, getEnv } from '../config/env.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { assertCredentialArtifactProof, type CredentialArtifactSource } from './credential-artifact.service.js';
import { hasMailboxSource, MAILBOX_SOURCES } from './credential-admission.service.js';
import { isActiveLifecycle, isActiveUser } from './entity-lifecycle.service.js';

export type FastAccessVerifyInput = {
  userId: string;
  clientDomain: string;
  credentialEpoch: number;
  artifact: CredentialArtifactSource;
  orgId?: string;
  teamId?: string;
  assuranceId?: string;
  requiresGlobal: boolean;
  requireAdminDomain?: string;
  includePendingIntegrationCount?: boolean;
};

export type FastAccessVerifyResult =
  | { handled: false }
  | {
      handled: true;
      adminDomainRole?: string | null;
      pendingIntegrationRequestsCount?: number;
    };

type FastVerifyRow = {
  _fp: number;
  u_id: string | null;
  u_lifecycle_status: string | null;
  u_account_expires_at: Date | null;
  u_token_version: number | null;
  u_email: string | null;
  scope_team_id: string | null;
  scope_team_lifecycle: string | null;
  scope_team_org_id: string | null;
  scope_team_org_lifecycle: string | null;
  scope_org_id: string | null;
  scope_org_lifecycle: string | null;
  participation_denied: boolean | null;
  min_assurance_ver: number | null;
  sa_id: string | null;
  sa_user_id: string | null;
  sa_credential_epoch: number | null;
  sa_client_domain: string | null;
  sa_org_id: string | null;
  sa_team_id: string | null;
  sa_parent_id: string | null;
  sa_derived_from_id: string | null;
  sa_connection_id: string | null;
  sa_method: string | null;
  sa_observed_at: Date | null;
  sa_authenticated_at: Date | null;
  sa_mfa_source: string | null;
  sa_amr: string[] | null;
  sa_policy_generation: number | null;
  sa_expires_at: Date | null;
  sa_revoked_at: Date | null;
  has_valid_family: boolean | null;
  sa_om_status: string | null;
  sa_org_lifecycle: string | null;
  sa_policy_gen: number | null;
  has_team_authority: boolean | null;
  has_external_identity: boolean | null;
  has_verified_email_domain: boolean | null;
  org_policy_enforcement: string | null;
  has_org_verified_email_domain: boolean | null;
  admin_domain_role: string | null;
  pending_integration_count: number | null;
};

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

function needsJsEmailDomainFallback(email: string | null): boolean {
  if (!email) return false;
  return hasNonAscii(email) || email.indexOf('@') !== email.lastIndexOf('@');
}

function rejectAssurance(): never {
  throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE');
}

function denyIndependentReauth(): never {
  throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED');
}

/**
 * Single-SQL fast path for standard session access-token verification.
 * Collapses user lifecycle/epoch, org/team lifecycle, product participation,
 * depth-0 session assurance, org SSO policy, and optional admin role + pending
 * integration count into one round trip. Falls back (`{ handled: false }`) for
 * unit-test mock clients without `$queryRaw`, multi-hop/SSO assurances, or
 * non-ASCII email domains.
 */
export async function tryFastVerifyAccessToken(
  prisma: Partial<PrismaClient>,
  input: FastAccessVerifyInput,
): Promise<FastAccessVerifyResult> {
  if (typeof prisma.$queryRaw !== 'function') return { handled: false };

  const env = getEnv();
  const normalizedDomain = normalizeDomain(input.clientDomain);
  const sharedDomain =
    normalizedDomain === normalizeDomain(getAdminAuthDomain(env)) ||
    normalizedDomain === normalizeDomain(env.MCP_OAUTH_DOMAIN ?? '');
  const checkParticipation = Boolean(env.DATABASE_URL) && !sharedDomain;
  const now = new Date();
  const orgId = input.orgId ?? null;
  const teamId = input.teamId ?? null;
  const assuranceId = input.assuranceId ?? null;
  const adminDomain = input.requireAdminDomain ?? null;
  const checkOrgPolicy = Boolean(orgId && !input.requiresGlobal);
  const needMailboxCheckIfNoAssurance = Boolean(!assuranceId && input.artifact.method && MAILBOX_SOURCES.has(input.artifact.method));

  const rows = await prisma.$queryRaw<FastVerifyRow[]>(Prisma.sql`
    WITH u AS (
      SELECT id, lifecycle_status::text AS lifecycle_status, account_expires_at, token_version, email::text AS email
      FROM users WHERE id = ${input.userId} LIMIT 1
    ),
    sa AS (
      SELECT id, user_id, credential_epoch, client_domain, org_id, team_id, family_id,
             parent_id, derived_from_id, connection_id, method, observed_at, authenticated_at,
             mfa_source, amr, policy_generation, expires_at, revoked_at
      FROM session_assurances
      WHERE ${assuranceId !== null} AND id = ${assuranceId}
      LIMIT 1
    ),
    u_dom AS (
      SELECT CASE
        WHEN u.email IS NOT NULL AND POSITION('@' IN u.email) > 0
        THEN regexp_replace(lower(btrim(split_part(u.email, '@', 2))), '\.$', '')
        ELSE NULL
      END AS email_domain
      FROM u
    )
    SELECT
      1 AS _fp,
      u.id AS u_id,
      u.lifecycle_status AS u_lifecycle_status,
      u.account_expires_at AS u_account_expires_at,
      u.token_version AS u_token_version,
      u.email AS u_email,
      t_scope.id AS scope_team_id,
      t_scope.lifecycle_status::text AS scope_team_lifecycle,
      t_scope.org_id AS scope_team_org_id,
      to_scope.lifecycle_status::text AS scope_team_org_lifecycle,
      o_scope.id AS scope_org_id,
      o_scope.lifecycle_status::text AS scope_org_lifecycle,
      CASE WHEN ${checkParticipation}
        THEN (SELECT p.denied FROM product_erasure_admission(${input.userId}, ${normalizedDomain}, '') p LIMIT 1)
        ELSE false
      END AS participation_denied,
      CASE WHEN ${assuranceId === null}
        THEN (SELECT epr.minimum_assurance_version FROM enterprise_product_readiness epr WHERE epr.client_domain = ${input.clientDomain} LIMIT 1)
        ELSE NULL
      END AS min_assurance_ver,
      sa.id AS sa_id,
      sa.user_id AS sa_user_id,
      sa.credential_epoch AS sa_credential_epoch,
      sa.client_domain AS sa_client_domain,
      sa.org_id AS sa_org_id,
      sa.team_id AS sa_team_id,
      sa.parent_id AS sa_parent_id,
      sa.derived_from_id AS sa_derived_from_id,
      sa.connection_id AS sa_connection_id,
      sa.method AS sa_method,
      sa.observed_at AS sa_observed_at,
      sa.authenticated_at AS sa_authenticated_at,
      sa.mfa_source AS sa_mfa_source,
      sa.amr AS sa_amr,
      sa.policy_generation AS sa_policy_generation,
      sa.expires_at AS sa_expires_at,
      sa.revoked_at AS sa_revoked_at,
      CASE WHEN sa.id IS NOT NULL AND sa.parent_id IS NULL AND sa.derived_from_id IS NULL AND sa.method <> 'sso'
        THEN EXISTS (
          SELECT 1 FROM refresh_tokens rt
          WHERE rt.family_id = sa.family_id
            AND rt.user_id = sa.user_id
            AND rt.domain = sa.client_domain
            AND rt.org_id IS NOT DISTINCT FROM sa.org_id
            AND rt.team_id IS NOT DISTINCT FROM sa.team_id
            AND rt.revoked_at IS NULL
            AND rt.expires_at > ${now}
            AND rt.expires_at >= sa.expires_at
        )
        ELSE NULL
      END AS has_valid_family,
      sa_om.status::text AS sa_om_status,
      sa_org.lifecycle_status::text AS sa_org_lifecycle,
      sa_osp.generation AS sa_policy_gen,
      CASE WHEN sa.team_id IS NOT NULL AND sa.parent_id IS NULL AND sa.derived_from_id IS NULL AND sa.method <> 'sso'
        THEN EXISTS (
          SELECT 1 FROM teams t
          WHERE t.id = sa.team_id
            AND t.org_id = sa.org_id
            AND t.lifecycle_status = 'ACTIVE'
            AND sa_org.lifecycle_status = 'ACTIVE'
            AND sa_om.status = 'ACTIVE'
            AND u.lifecycle_status = 'ACTIVE'
            AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
            AND (
              EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = sa.user_id AND tm.status = 'ACTIVE')
              OR sa_org.owner_id = sa.user_id
              OR sa_om.role IN ('owner', 'admin')
            )
        )
        ELSE NULL
      END AS has_team_authority,
      CASE WHEN (sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp') OR ${needMailboxCheckIfNoAssurance}
        THEN EXISTS (SELECT 1 FROM external_identities ei WHERE ei.user_id = ${input.userId})
        ELSE false
      END AS has_external_identity,
      CASE WHEN ((sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp') OR ${needMailboxCheckIfNoAssurance})
                AND u_dom.email_domain IS NOT NULL
        THEN EXISTS (
          SELECT 1 FROM organisation_email_domains oed
          WHERE oed.email_domain = u_dom.email_domain AND oed.verified_at IS NOT NULL
        )
        ELSE false
      END AS has_verified_email_domain,
      req_osp.enforcement AS org_policy_enforcement,
      CASE WHEN ${checkOrgPolicy} AND req_osp.enforcement IS NOT NULL AND req_osp.enforcement <> 'off'
                AND req_osp.enforcement <> 'required_for_all_members' AND u_dom.email_domain IS NOT NULL
        THEN EXISTS (
          SELECT 1 FROM organisation_email_domains oed
          WHERE oed.client_domain = ${input.clientDomain}
            AND oed.org_id = ${orgId}
            AND oed.email_domain = u_dom.email_domain
            AND oed.verified_at IS NOT NULL
        )
        ELSE false
      END AS has_org_verified_email_domain,
      CASE WHEN ${adminDomain !== null}
        THEN (SELECT dr.role::text FROM domain_roles dr WHERE dr.domain = ${adminDomain} AND dr.user_id = ${input.userId} LIMIT 1)
        ELSE NULL
      END AS admin_domain_role,
      CASE WHEN ${Boolean(input.includePendingIntegrationCount)}
        THEN (SELECT COUNT(*)::int FROM client_domain_integration_requests WHERE status = 'PENDING')
        ELSE NULL
      END AS pending_integration_count
    FROM (SELECT 1) _one
    LEFT JOIN u ON TRUE
    LEFT JOIN u_dom ON TRUE
    LEFT JOIN sa ON TRUE
    LEFT JOIN teams t_scope ON ${teamId !== null} AND t_scope.id = ${teamId}
    LEFT JOIN organisations to_scope ON t_scope.org_id IS NOT NULL AND to_scope.id = t_scope.org_id
    LEFT JOIN organisations o_scope ON ${teamId === null && orgId !== null} AND o_scope.id = ${orgId}
    LEFT JOIN org_members sa_om ON sa.org_id IS NOT NULL AND sa_om.org_id = sa.org_id AND sa_om.user_id = sa.user_id
    LEFT JOIN organisations sa_org ON sa.org_id IS NOT NULL AND sa_org.id = sa.org_id
    LEFT JOIN org_sso_policies sa_osp ON sa.org_id IS NOT NULL AND sa_osp.client_domain = sa.client_domain AND sa_osp.org_id = sa.org_id
    LEFT JOIN org_sso_policies req_osp ON ${checkOrgPolicy} AND req_osp.client_domain = ${input.clientDomain} AND req_osp.org_id = ${orgId}
  `);

  const row = rows?.[0];
  if (!row || row._fp !== 1) return { handled: false };

  // 1. User active + credential epoch (matches verifyAccessToken lines 185-191)
  if (
    !row.u_id ||
    !isActiveUser({ lifecycleStatus: row.u_lifecycle_status ?? undefined, accountExpiresAt: row.u_account_expires_at }, now) ||
    row.u_token_version !== input.credentialEpoch
  ) {
    throw new AppError('UNAUTHORIZED', 401, 'INVALID_ACCESS_TOKEN');
  }

  // 2. Scope entity lifecycle (matches assertEntityAccess lines 57-68)
  if (teamId) {
    if (
      !row.scope_team_id ||
      !isActiveLifecycle(row.scope_team_lifecycle ?? undefined) ||
      (orgId && orgId !== row.scope_team_org_id) ||
      !isActiveLifecycle(row.scope_team_org_lifecycle ?? undefined)
    ) {
      throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
    }
  } else if (orgId) {
    if (!row.scope_org_id || !isActiveLifecycle(row.scope_org_lifecycle ?? undefined)) {
      throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
    }
  }

  // 3. Bail to multi-query path for non-depth-0 / SSO assurance or complex email domain
  if (assuranceId && row.sa_id && (row.sa_parent_id || row.sa_derived_from_id || row.sa_method === 'sso')) {
    return { handled: false };
  }
  const saAmr = row.sa_amr ?? [];
  const needsMailboxAdmission =
    (Boolean(row.sa_id) && row.sa_method === 'independent' && row.sa_mfa_source !== 'uoa_totp' && hasMailboxSource(saAmr)) ||
    needMailboxCheckIfNoAssurance;
  const needsOrgPolicyDomainCheck =
    checkOrgPolicy &&
    Boolean(row.org_policy_enforcement) &&
    row.org_policy_enforcement !== 'off' &&
    row.org_policy_enforcement !== 'required_for_all_members';
  if ((needsMailboxAdmission || needsOrgPolicyDomainCheck) && needsJsEmailDomainFallback(row.u_email)) {
    return { handled: false };
  }

  // 4. Product participation (matches assertProductParticipation)
  if (checkParticipation && row.participation_denied !== false) {
    throw new AppError('FORBIDDEN', 403, 'PRODUCT_ACCOUNT_DELETED');
  }

  // 5. Assurance / product readiness validation
  let source: { id: string; provenance: string; method: string; connectionId: string | null; amr: string[]; orgId: string | null; teamId: string | null } | null = null;
  if (assuranceId) {
    if (
      !row.sa_id ||
      row.sa_user_id !== input.userId ||
      row.sa_client_domain !== input.clientDomain ||
      row.sa_credential_epoch !== input.credentialEpoch ||
      row.sa_org_id !== orgId ||
      row.sa_team_id !== teamId ||
      row.sa_revoked_at ||
      !row.sa_expires_at ||
      row.sa_expires_at <= now ||
      !row.sa_observed_at ||
      row.sa_observed_at.getTime() > now.getTime() + 120_000 ||
      (row.sa_authenticated_at && row.sa_authenticated_at.getTime() > now.getTime() + 120_000) ||
      (row.sa_team_id && !row.sa_org_id) ||
      !row.has_valid_family
    ) {
      rejectAssurance();
    }
    if (row.sa_org_id) {
      if (row.sa_om_status !== 'ACTIVE' || row.sa_org_lifecycle !== 'ACTIVE') rejectAssurance();
      if ((row.sa_policy_gen ?? 0) !== (row.sa_policy_generation ?? 0)) rejectAssurance();
    }
    if (row.sa_team_id && !row.has_team_authority) rejectAssurance();
    if (row.sa_method === 'independent' && row.sa_mfa_source !== 'uoa_totp' && hasMailboxSource(saAmr)) {
      if (row.has_external_identity || row.has_verified_email_domain) denyIndependentReauth();
    }
    source = {
      id: row.sa_id,
      provenance: row.sa_method ?? '',
      method: row.sa_method ?? '',
      connectionId: row.sa_connection_id,
      amr: saAmr,
      orgId: row.sa_org_id,
      teamId: row.sa_team_id,
    };
  } else {
    if (row.min_assurance_ver) rejectAssurance();
    if (['sso', 'sso_recovery', 'recovery'].includes(input.artifact.method ?? '')) denyIndependentReauth();
    if (needMailboxCheckIfNoAssurance && (row.has_external_identity || row.has_verified_email_domain)) {
      denyIndependentReauth();
    }
  }

  // 6. Credential artifact proof & surface authority rules (matches credential-route-registry.service.ts lines 78-86)
  assertCredentialArtifactProof(input.artifact, source);
  if (source && input.requiresGlobal && source.provenance !== 'independent') denyIndependentReauth();
  if (
    source &&
    source.provenance !== 'independent' &&
    ((orgId && source.orgId !== orgId) || (teamId && source.teamId && source.teamId !== teamId))
  ) {
    denyIndependentReauth();
  }
  if (!input.requiresGlobal && !orgId) denyIndependentReauth();
  if (checkOrgPolicy && row.org_policy_enforcement && row.org_policy_enforcement !== 'off') {
    const governed =
      row.org_policy_enforcement === 'required_for_all_members' || Boolean(row.has_org_verified_email_domain);
    if (governed) {
      // Depth-0 fast path only handles non-SSO assurances; SSO already fell back above.
      throw new AppError('FORBIDDEN', 403, 'SSO_TEAM_REAUTH_REQUIRED');
    }
  }

  return {
    handled: true,
    ...(adminDomain !== null ? { adminDomainRole: row.admin_domain_role } : {}),
    ...(input.includePendingIntegrationCount
      ? { pendingIntegrationRequestsCount: row.pending_integration_count ?? 0 }
      : {}),
  };
}
