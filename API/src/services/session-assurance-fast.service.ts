import { Prisma, type PrismaClient, type SessionAssurance } from '@prisma/client';

import { AppError } from '../utils/errors.js';
import { hasMailboxSource } from './credential-admission.service.js';
import { isActiveUser } from './entity-lifecycle.service.js';
import {
  hashAssuranceReference,
  type AccountRequirement,
  type AssuranceBinding,
  type AssuranceDb,
} from './session-assurance.service.js';

type FastAssuranceRow = {
  _fp: number;
  sa_id: string | null;
  sa_reference_hash: string | null;
  sa_user_id: string | null;
  sa_credential_epoch: number | null;
  sa_client_domain: string | null;
  sa_org_id: string | null;
  sa_team_id: string | null;
  sa_family_id: string | null;
  sa_parent_id: string | null;
  sa_derived_from_id: string | null;
  sa_connection_id: string | null;
  sa_connection_revision: number | null;
  sa_connection_generation: number | null;
  sa_external_identity_id: string | null;
  sa_method: string | null;
  sa_observed_at: Date | null;
  sa_authenticated_at: Date | null;
  sa_mfa_source: string | null;
  sa_amr: string[] | null;
  sa_acr: string | null;
  sa_policy_generation: number | null;
  sa_expires_at: Date | null;
  sa_revoked_at: Date | null;
  u_lifecycle_status: string | null;
  u_account_expires_at: Date | null;
  u_token_version: number | null;
  u_email: string | null;
  has_valid_family: boolean | null;
  om_status: string | null;
  org_lifecycle_status: string | null;
  osp_generation: number | null;
  has_team_authority: boolean | null;
  has_external_identity: boolean | null;
  has_verified_email_domain: boolean | null;
};

function reject(): never {
  throw new AppError('UNAUTHORIZED', 401, 'INVALID_SESSION_ASSURANCE');
}

/**
 * Single-SQL depth-0 fast path for `validateSessionAssurance`.
 * Handles non-SSO, non-parent, non-derived assurances in one round trip and
 * falls back cleanly for unit-test mock clients without `$queryRaw`, multi-hop
 * chains, SSO assurances, or non-ASCII email domains.
 */
export async function tryFastValidateDepth0Assurance(
  binding: AssuranceBinding & { reference?: string; id?: string; requirement?: AccountRequirement },
  db: AssuranceDb,
  now: Date,
): Promise<{ handled: false; preloadedRow?: SessionAssurance } | { handled: true; assurance: SessionAssurance }> {
  const rawDb = db as Partial<PrismaClient>;
  if (typeof rawDb.$queryRaw !== 'function') return { handled: false };

  const saWhere = binding.reference
    ? Prisma.sql`reference_hash = ${hashAssuranceReference(binding.reference)}`
    : Prisma.sql`id = ${binding.id}`;

  const rows = await rawDb.$queryRaw<FastAssuranceRow[]>(Prisma.sql`
    WITH sa AS (
      SELECT id, reference_hash, user_id, credential_epoch, client_domain, org_id, team_id,
             family_id, parent_id, derived_from_id, connection_id, connection_revision,
             connection_generation, external_identity_id, method, observed_at, authenticated_at,
             mfa_source, amr, acr, policy_generation, expires_at, revoked_at
      FROM session_assurances
      WHERE ${saWhere}
      LIMIT 1
    ),
    u AS (
      SELECT id, lifecycle_status::text AS lifecycle_status, account_expires_at, token_version, email::text AS email
      FROM users
      WHERE id = (SELECT user_id FROM sa)
      LIMIT 1
    )
    SELECT
      1 AS _fp,
      sa.id AS sa_id,
      sa.reference_hash AS sa_reference_hash,
      sa.user_id AS sa_user_id,
      sa.credential_epoch AS sa_credential_epoch,
      sa.client_domain AS sa_client_domain,
      sa.org_id AS sa_org_id,
      sa.team_id AS sa_team_id,
      sa.family_id AS sa_family_id,
      sa.parent_id AS sa_parent_id,
      sa.derived_from_id AS sa_derived_from_id,
      sa.connection_id AS sa_connection_id,
      sa.connection_revision AS sa_connection_revision,
      sa.connection_generation AS sa_connection_generation,
      sa.external_identity_id AS sa_external_identity_id,
      sa.method AS sa_method,
      sa.observed_at AS sa_observed_at,
      sa.authenticated_at AS sa_authenticated_at,
      sa.mfa_source AS sa_mfa_source,
      sa.amr AS sa_amr,
      sa.acr AS sa_acr,
      sa.policy_generation AS sa_policy_generation,
      sa.expires_at AS sa_expires_at,
      sa.revoked_at AS sa_revoked_at,
      u.lifecycle_status AS u_lifecycle_status,
      u.account_expires_at AS u_account_expires_at,
      u.token_version AS u_token_version,
      u.email AS u_email,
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
      om.status::text AS om_status,
      o.lifecycle_status::text AS org_lifecycle_status,
      osp.generation AS osp_generation,
      CASE WHEN sa.team_id IS NOT NULL AND sa.parent_id IS NULL AND sa.derived_from_id IS NULL AND sa.method <> 'sso'
        THEN EXISTS (
          SELECT 1 FROM teams t
          WHERE t.id = sa.team_id
            AND t.org_id = sa.org_id
            AND t.lifecycle_status = 'ACTIVE'
            AND o.lifecycle_status = 'ACTIVE'
            AND om.status = 'ACTIVE'
            AND u.lifecycle_status = 'ACTIVE'
            AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
            AND (
              EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = sa.user_id AND tm.status = 'ACTIVE')
              OR o.owner_id = sa.user_id
              OR om.role IN ('owner', 'admin')
            )
        )
        ELSE NULL
      END AS has_team_authority,
      CASE WHEN sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp'
        THEN EXISTS (SELECT 1 FROM external_identities ei WHERE ei.user_id = sa.user_id)
        ELSE false
      END AS has_external_identity,
      CASE WHEN sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp'
                AND u.email IS NOT NULL AND POSITION('@' IN u.email) > 0
        THEN EXISTS (
          SELECT 1 FROM organisation_email_domains oed
          WHERE oed.email_domain = regexp_replace(lower(btrim(split_part(u.email, '@', 2))), '\.$', '')
            AND oed.verified_at IS NOT NULL
        )
        ELSE false
      END AS has_verified_email_domain
    FROM (SELECT 1) _one
    LEFT JOIN sa ON TRUE
    LEFT JOIN u ON TRUE
    LEFT JOIN org_members om ON sa.org_id IS NOT NULL AND om.org_id = sa.org_id AND om.user_id = sa.user_id
    LEFT JOIN organisations o ON sa.org_id IS NOT NULL AND o.id = sa.org_id
    LEFT JOIN org_sso_policies osp ON sa.org_id IS NOT NULL AND osp.client_domain = sa.client_domain AND osp.org_id = sa.org_id
  `);

  const r = rows?.[0];
  if (!r || r._fp !== 1) return { handled: false };
  if (
    !r.sa_id ||
    !r.sa_reference_hash ||
    !r.sa_user_id ||
    r.sa_credential_epoch === null ||
    !r.sa_client_domain ||
    !r.sa_family_id ||
    !r.sa_method ||
    !r.sa_observed_at ||
    !r.sa_mfa_source ||
    !r.sa_expires_at
  ) {
    reject();
  }

  const assurance: SessionAssurance = {
    id: r.sa_id,
    referenceHash: r.sa_reference_hash,
    userId: r.sa_user_id,
    credentialEpoch: r.sa_credential_epoch,
    clientDomain: r.sa_client_domain,
    orgId: r.sa_org_id,
    teamId: r.sa_team_id,
    familyId: r.sa_family_id,
    parentId: r.sa_parent_id,
    derivedFromId: r.sa_derived_from_id,
    connectionId: r.sa_connection_id,
    connectionRevision: r.sa_connection_revision,
    connectionGeneration: r.sa_connection_generation,
    externalIdentityId: r.sa_external_identity_id,
    method: r.sa_method,
    observedAt: r.sa_observed_at,
    authenticatedAt: r.sa_authenticated_at,
    mfaSource: r.sa_mfa_source,
    amr: r.sa_amr ?? [],
    acr: r.sa_acr,
    policyGeneration: r.sa_policy_generation ?? 0,
    expiresAt: r.sa_expires_at,
    revokedAt: r.sa_revoked_at,
  };

  if (assurance.parentId || assurance.derivedFromId || assurance.method === 'sso') {
    return { handled: false, preloadedRow: assurance };
  }

  const needsMailbox = assurance.method === 'independent' && assurance.mfaSource !== 'uoa_totp' && hasMailboxSource(assurance.amr);
  if (needsMailbox && r.u_email) {
    let nonAscii = false;
    for (let i = 0; i < r.u_email.length; i += 1) {
      if (r.u_email.charCodeAt(i) > 0x7f) {
        nonAscii = true;
        break;
      }
    }
    if (nonAscii || r.u_email.indexOf('@') !== r.u_email.lastIndexOf('@')) {
      return { handled: false, preloadedRow: assurance };
    }
  }

  if (
    assurance.userId !== binding.userId ||
    assurance.clientDomain !== binding.clientDomain ||
    assurance.credentialEpoch !== binding.credentialEpoch ||
    assurance.orgId !== (binding.orgId ?? null) ||
    assurance.teamId !== (binding.teamId ?? null) ||
    assurance.revokedAt ||
    assurance.expiresAt <= now ||
    assurance.observedAt.getTime() > now.getTime() + 120_000 ||
    (assurance.authenticatedAt && assurance.authenticatedAt.getTime() > now.getTime() + 120_000) ||
    (assurance.teamId && !assurance.orgId)
  ) {
    reject();
  }

  if (
    !r.u_lifecycle_status ||
    !isActiveUser({ lifecycleStatus: r.u_lifecycle_status, accountExpiresAt: r.u_account_expires_at }, now) ||
    r.u_token_version !== assurance.credentialEpoch
  ) {
    reject();
  }
  if (!r.has_valid_family) reject();
  if (assurance.orgId) {
    if (r.om_status !== 'ACTIVE' || r.org_lifecycle_status !== 'ACTIVE') reject();
    if ((r.osp_generation ?? 0) !== assurance.policyGeneration) reject();
  }
  if (assurance.teamId && !r.has_team_authority) reject();
  if (needsMailbox && (r.has_external_identity || r.has_verified_email_domain)) {
    throw new AppError('FORBIDDEN', 403, 'INDEPENDENT_REAUTH_REQUIRED');
  }
  if (binding.requirement === 'global_account_control' && assurance.method !== 'independent') reject();
  if (binding.requirement === 'sso_recovery' && assurance.method !== 'recovery') reject();

  return { handled: true, assurance };
}
