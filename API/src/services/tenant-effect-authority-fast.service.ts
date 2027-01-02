import { Prisma, type PrismaClient } from '@prisma/client';

import { digestDomainClientHash } from '../utils/client-hash.js';
import { normalizeDomain } from '../utils/domain.js';
import { AppError } from '../utils/errors.js';
import { assertDomainClientHash, secureEqualHex } from './domain-secret-verify.service.js';
import { isActiveLifecycle, isActiveUser } from './entity-lifecycle.service.js';

export type FastAuthorityParams = {
  userId?: string;
  tokenVersion?: number;
  isAdminClaims: boolean;
  adminDomain: string;
  contextDomain: string;
  normalizedContextDomain: string;
  contextOrgId: string | null;
  domainAuthClientId?: string;
  domainAuthClientDomainId?: string;
  selectedOrg?: string;
  selectedTeamId?: string;
  paramTeamId?: string;
  alreadyVerifiedOrg: boolean;
  alreadyVerifiedTeam: boolean;
  checkDomainOrgOwnership: boolean;
};

type FastAuthorityRow = {
  _fp: number;
  u_id: string | null;
  u_lifecycle_status: string | null;
  u_account_expires_at: Date | null;
  u_token_version: number | null;
  admin_domain_role: string | null;
  sel_team_id: string | null;
  sel_team_lifecycle: string | null;
  sel_team_org_id: string | null;
  sel_team_org_lifecycle: string | null;
  sel_org_id: string | null;
  sel_org_lifecycle: string | null;
  sel_om_status: string | null;
  sel_team_authority: boolean | null;
  dom_id: string | null;
  dom_status: string | null;
  dom_secret_digests: string[] | null;
  ctx_org_domain: string | null;
  tgt_team_id: string | null;
  tgt_team_lifecycle: string | null;
  tgt_team_org_id: string | null;
  tgt_team_org_lifecycle: string | null;
  tgt_org_id: string | null;
  tgt_org_lifecycle: string | null;
};

function deny(): never {
  throw new AppError('UNAUTHORIZED', 401, 'AUTHENTICATION_FAILED');
}

function denyAccess(): never {
  throw new AppError('FORBIDDEN', 403, 'ACCESS_DENIED');
}

/**
 * Single-SQL fast path for `assertTenantEffectAuthority` read checks.
 * Runs AFTER policy and user advisory locks are acquired, collapsing up to 8
 * sequential/parallel adminDb reads into one round trip.
 */
export async function tryFastAssertTenantEffectReads(
  adminDb: Partial<PrismaClient>,
  p: FastAuthorityParams,
): Promise<boolean> {
  if (typeof adminDb.$queryRaw !== 'function') return false;

  const hasClaims = Boolean(p.userId);
  const domainAuthToken = !p.isAdminClaims ? p.domainAuthClientId : undefined;
  const checkDomainAuth = Boolean(domainAuthToken);
  const clientHash = domainAuthToken ? assertDomainClientHash(domainAuthToken) : null;
  const domainDigest = clientHash ? digestDomainClientHash(clientHash) : null;
  const normalizedDomain = normalizeDomain(p.contextDomain);

  const checkSelectedAccess = hasClaims && !p.isAdminClaims && Boolean(p.selectedOrg || p.selectedTeamId);
  const checkSelectedTeam = hasClaims && !p.isAdminClaims && Boolean(p.selectedTeamId);
  const checkSelectedOrg = hasClaims && !p.isAdminClaims && Boolean(p.selectedOrg);
  const checkTargetAccess = !p.alreadyVerifiedOrg || !p.alreadyVerifiedTeam;
  const tgtTeamId = checkTargetAccess && !p.alreadyVerifiedTeam && p.paramTeamId ? p.paramTeamId : null;
  const tgtOrgId = checkTargetAccess && !tgtTeamId && p.contextOrgId ? p.contextOrgId : null;
  const now = new Date();

  const rows = await adminDb.$queryRaw<FastAuthorityRow[]>(Prisma.sql`
    WITH u AS (
      SELECT id, lifecycle_status::text AS lifecycle_status, account_expires_at, token_version
      FROM users WHERE ${hasClaims} AND id = ${p.userId ?? null} LIMIT 1
    ),
    dom AS (
      SELECT cd.id, cd.status,
             array_agg(cds.secret_digest) FILTER (WHERE cds.active = true) AS secret_digests
      FROM client_domains cd
      LEFT JOIN client_domain_secrets cds ON cds.domain_id = cd.id AND cds.active = true
      WHERE ${checkDomainAuth} AND cd.domain = ${normalizedDomain}
      GROUP BY cd.id, cd.status
    )
    SELECT
      1 AS _fp,
      u.id AS u_id,
      u.lifecycle_status AS u_lifecycle_status,
      u.account_expires_at AS u_account_expires_at,
      u.token_version AS u_token_version,
      CASE WHEN ${hasClaims && p.isAdminClaims}
        THEN (SELECT dr.role::text FROM domain_roles dr WHERE dr.domain = ${p.adminDomain} AND dr.user_id = ${p.userId ?? null} LIMIT 1)
        ELSE NULL
      END AS admin_domain_role,
      sel_t.id AS sel_team_id,
      sel_t.lifecycle_status::text AS sel_team_lifecycle,
      sel_t.org_id AS sel_team_org_id,
      sel_to.lifecycle_status::text AS sel_team_org_lifecycle,
      sel_o.id AS sel_org_id,
      sel_o.lifecycle_status::text AS sel_org_lifecycle,
      sel_om.status::text AS sel_om_status,
      CASE WHEN ${checkSelectedTeam}
        THEN EXISTS (
          SELECT 1 FROM teams t
          JOIN organisations o ON o.id = t.org_id
          JOIN org_members om ON om.org_id = o.id AND om.user_id = ${p.userId ?? null} AND om.status = 'ACTIVE'
          WHERE t.id = ${p.selectedTeamId ?? null}
            AND (${p.selectedOrg === undefined} OR t.org_id = ${p.selectedOrg ?? null})
            AND t.lifecycle_status = 'ACTIVE'
            AND o.lifecycle_status = 'ACTIVE'
            AND u.lifecycle_status = 'ACTIVE'
            AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
            AND (
              EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = ${p.userId ?? null} AND tm.status = 'ACTIVE')
              OR o.owner_id = ${p.userId ?? null}
              OR om.role IN ('owner', 'admin')
            )
        )
        ELSE NULL
      END AS sel_team_authority,
      dom.id AS dom_id,
      dom.status AS dom_status,
      dom.secret_digests AS dom_secret_digests,
      CASE WHEN ${p.checkDomainOrgOwnership && Boolean(p.contextOrgId)}
        THEN (SELECT o2.domain FROM organisations o2 WHERE o2.id = ${p.contextOrgId} LIMIT 1)
        ELSE NULL
      END AS ctx_org_domain,
      tgt_t.id AS tgt_team_id,
      tgt_t.lifecycle_status::text AS tgt_team_lifecycle,
      tgt_t.org_id AS tgt_team_org_id,
      tgt_to.lifecycle_status::text AS tgt_team_org_lifecycle,
      tgt_o.id AS tgt_org_id,
      tgt_o.lifecycle_status::text AS tgt_org_lifecycle
    FROM (SELECT 1) _one
    LEFT JOIN u ON TRUE
    LEFT JOIN dom ON TRUE
    LEFT JOIN teams sel_t ON ${checkSelectedAccess && Boolean(p.selectedTeamId)} AND sel_t.id = ${p.selectedTeamId ?? null}
    LEFT JOIN organisations sel_to ON sel_t.org_id IS NOT NULL AND sel_to.id = sel_t.org_id
    LEFT JOIN organisations sel_o ON ${checkSelectedAccess && !p.selectedTeamId && Boolean(p.selectedOrg)} AND sel_o.id = ${p.selectedOrg ?? null}
    LEFT JOIN org_members sel_om ON ${checkSelectedOrg} AND sel_om.org_id = ${p.selectedOrg ?? null} AND sel_om.user_id = ${p.userId ?? null}
    LEFT JOIN teams tgt_t ON ${tgtTeamId !== null} AND tgt_t.id = ${tgtTeamId}
    LEFT JOIN organisations tgt_to ON tgt_t.org_id IS NOT NULL AND tgt_to.id = tgt_t.org_id
    LEFT JOIN organisations tgt_o ON ${tgtOrgId !== null} AND tgt_o.id = ${tgtOrgId}
  `);

  const r = rows?.[0];
  if (!r || r._fp !== 1) return false;

  if (hasClaims) {
    if (
      !r.u_id ||
      !isActiveUser({ lifecycleStatus: r.u_lifecycle_status ?? undefined, accountExpiresAt: r.u_account_expires_at }, now) ||
      r.u_token_version !== p.tokenVersion
    ) {
      deny();
    }
    if (p.isAdminClaims) {
      if (r.admin_domain_role !== 'SUPERUSER') deny();
    } else {
      if (checkSelectedAccess) {
        if (p.selectedTeamId) {
          if (
            !r.sel_team_id ||
            !isActiveLifecycle(r.sel_team_lifecycle ?? undefined) ||
            (p.selectedOrg && p.selectedOrg !== r.sel_team_org_id) ||
            !isActiveLifecycle(r.sel_team_org_lifecycle ?? undefined)
          ) {
            denyAccess();
          }
        } else if (p.selectedOrg) {
          if (!r.sel_org_id || !isActiveLifecycle(r.sel_org_lifecycle ?? undefined)) denyAccess();
        }
      }
      if (checkSelectedOrg && r.sel_om_status !== 'ACTIVE') deny();
      if (checkSelectedTeam && !r.sel_team_authority) deny();
    }
  }

  if (checkDomainAuth && domainDigest) {
    if (!r.dom_id || r.dom_status === 'disabled' || !r.dom_secret_digests?.length) {
      throw new AppError('UNAUTHORIZED', 401);
    }
    const matched = r.dom_secret_digests.some((digest) => secureEqualHex(domainDigest, digest));
    if (!matched) throw new AppError('UNAUTHORIZED', 401);
    if (r.dom_id !== p.domainAuthClientDomainId) deny();
  }

  if (p.checkDomainOrgOwnership && p.contextOrgId) {
    if (!r.ctx_org_domain || normalizeDomain(r.ctx_org_domain) !== p.normalizedContextDomain) {
      throw new AppError('NOT_FOUND', 404);
    }
  }

  if (checkTargetAccess) {
    if (tgtTeamId) {
      if (
        !r.tgt_team_id ||
        !isActiveLifecycle(r.tgt_team_lifecycle ?? undefined) ||
        (p.contextOrgId && p.contextOrgId !== r.tgt_team_org_id) ||
        !isActiveLifecycle(r.tgt_team_org_lifecycle ?? undefined)
      ) {
        denyAccess();
      }
    } else if (tgtOrgId) {
      if (!r.tgt_org_id || !isActiveLifecycle(r.tgt_org_lifecycle ?? undefined)) denyAccess();
    }
  }

  return true;
}
