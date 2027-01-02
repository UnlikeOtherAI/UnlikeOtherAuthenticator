import { Prisma, type PrismaClient } from '@prisma/client';

const PRODUCT_TEAM_POLICY_LOCK = 'uoa:product-team-policy:v1';
const REFRESH_SESSION_USER_LOCK_NAMESPACE = 'uoa:refresh-session:user:v1';

export type FastOrgMeRow = {
  _fp: number;
  u_id: string | null;
  u_name: string | null;
  u_email: string | null;
  u_user_key: string | null;
  u_lifecycle_status: string | null;
  u_account_expires_at: Date | null;
  u_token_version: number | null;
  dom_id: string | null;
  dom_status: string | null;
  dom_secret_digests: string[] | null;
  sel_team_id: string | null;
  sel_team_lifecycle: string | null;
  sel_team_org_id: string | null;
  sel_team_org_lifecycle: string | null;
  sel_org_id: string | null;
  sel_org_lifecycle: string | null;
  sel_om_status: string | null;
  sel_team_authority: boolean | null;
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
  sa_method: string | null;
  sa_observed_at: Date | null;
  sa_authenticated_at: Date | null;
  sa_mfa_source: string | null;
  sa_amr: string[] | null;
  sa_acr: string | null;
  sa_policy_generation: number | null;
  sa_expires_at: Date | null;
  sa_revoked_at: Date | null;
  sa_has_valid_family: boolean | null;
  sa_om_status: string | null;
  sa_org_lifecycle: string | null;
  sa_osp_generation: number | null;
  sa_has_team_authority: boolean | null;
  sa_has_external_identity: boolean | null;
  sa_has_verified_email_domain: boolean | null;
  domain_role: string | null;
  is_platform_superuser: boolean;
  policy_all_active: boolean;
  org_id: string | null;
  org_role: string | null;
  tenant_slug: string | null;
  org_owner_id: string | null;
  org_sso_enforcement: string | null;
  unpaid_team_ids: Array<string | null> | null;
  org_team_memberships: Array<{ teamId: string; teamRole: string }> | null;
  org_managed_team_ids: string[] | null;
  org_group_memberships: Array<{ groupId: string; isAdmin: boolean }> | null;
  sidebar_teams: Array<{
    team_id: string;
    role: string;
    org_id: string;
    name: string;
    slug: string;
    icon_url: string | null;
    updated_at: string | null;
    org_name: string;
    org_slug: string;
    last_login_at: string | null;
    guest_invite_id: string | null;
    guest_client_reference: string | null;
  }> | null;
  pending_invites: Array<{
    id: string;
    org_id: string;
    team_id: string;
    team_name: string;
    org_name: string;
    org_slug: string;
    invited_by_name: string | null;
    inviter_user_name: string | null;
    expires_at: string | null;
  }> | null;
};

export async function queryOrgMeFastRow(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  params: {
    userId: string;
    normalizedDomain: string;
    adminDomain: string;
    assuranceId?: string;
    selectedOrgId?: string;
    selectedTeamId?: string;
    claimOrgId?: string;
    groupsEnabled: boolean;
    now: Date;
  },
): Promise<FastOrgMeRow | undefined> {
  const userLockKey = JSON.stringify([REFRESH_SESSION_USER_LOCK_NAMESPACE, params.userId.trim()]);
  const hasAssurance = Boolean(params.assuranceId);
  const checkSelectedOrg = Boolean(params.selectedOrgId);
  const checkSelectedTeam = Boolean(params.selectedTeamId);
  const filterClaimOrg = Boolean(params.claimOrgId);
  const { normalizedDomain, adminDomain, now } = params;

  const rows = await prisma.$queryRaw<FastOrgMeRow[]>(Prisma.sql`
    WITH _l1 AS (
      SELECT pg_advisory_xact_lock_shared(hashtextextended(${PRODUCT_TEAM_POLICY_LOCK}, 0)) AS ok
    ),
    _l2 AS (
      SELECT pg_advisory_xact_lock_shared(hashtextextended(${userLockKey}, 0)) AS ok FROM _l1
    ),
    u AS (
      SELECT id, name, email::text AS email, user_key, lifecycle_status::text AS lifecycle_status,
             account_expires_at, token_version
      FROM users, _l2
      WHERE id = ${params.userId}
      LIMIT 1
    ),
    dom AS (
      SELECT cd.id, cd.status,
             array_agg(cds.secret_digest) FILTER (WHERE cds.active = true) AS secret_digests
      FROM client_domains cd
      LEFT JOIN client_domain_secrets cds ON cds.domain_id = cd.id AND cds.active = true
      WHERE cd.domain = ${normalizedDomain}
      GROUP BY cd.id, cd.status
    ),
    ptp AS (
      SELECT (
        (SELECT status FROM dom) = 'active'
        AND (
          SELECT COUNT(DISTINCT bs.id) = 1
          FROM billing_app_keys bak
          JOIN billing_services bs ON bs.id = bak.service_id AND bs.active = true
          WHERE bak.actor_issuer = ${`https://${normalizedDomain}`}
            AND bak.purpose = 'CUSTOMER_LIFECYCLE'
            AND bak.revoked_at IS NULL
            AND (bak.expires_at IS NULL OR bak.expires_at > ${now})
        )
      ) AS all_active
    ),
    sa AS (
      SELECT id, reference_hash, user_id, credential_epoch, client_domain, org_id, team_id,
             family_id, parent_id, derived_from_id, method, observed_at, authenticated_at,
             mfa_source, amr, acr, policy_generation, expires_at, revoked_at
      FROM session_assurances
      WHERE ${hasAssurance} AND id = ${params.assuranceId ?? null}
      LIMIT 1
    ),
    om AS (
      SELECT m.org_id, m.role, o.slug AS tenant_slug, o.owner_id
      FROM org_members m
      JOIN u ON u.lifecycle_status = 'ACTIVE' AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
      JOIN organisations o ON o.id = m.org_id AND o.lifecycle_status = 'ACTIVE' AND o.domain = ${normalizedDomain}
      WHERE m.user_id = ${params.userId}
        AND (${!filterClaimOrg} OR m.org_id = ${params.claimOrgId ?? null})
        AND m.status = 'ACTIVE'
        AND (
          m.role <> 'guest'
          OR EXISTS (
            SELECT 1 FROM teams t JOIN team_members tm ON tm.team_id = t.id
            WHERE t.org_id = o.id AND tm.user_id = ${params.userId} AND tm.status = 'ACTIVE'
              AND tm.team_role = 'guest' AND tm.guest_domain = ${normalizedDomain}
          )
        )
      LIMIT 1
    ),
    direct_teams AS (
      SELECT tm.team_id, tm.team_role AS role, 1 AS priority
      FROM team_members tm
      JOIN teams t ON t.id = tm.team_id AND t.lifecycle_status = 'ACTIVE'
      JOIN organisations o ON o.id = t.org_id AND o.lifecycle_status = 'ACTIVE'
        AND ((SELECT all_active FROM ptp) OR o.domain = ${normalizedDomain})
      JOIN org_members om2 ON om2.org_id = o.id AND om2.user_id = ${params.userId} AND om2.status = 'ACTIVE'
      WHERE (SELECT org_id FROM om) IS NOT NULL
        AND tm.user_id = ${params.userId} AND tm.status = 'ACTIVE'
        AND (tm.team_role <> 'guest' OR tm.guest_domain = ${normalizedDomain})
    ),
    managed_teams AS (
      SELECT t.id AS team_id,
             CASE WHEN o.owner_id = ${params.userId} THEN 'owner' ELSE om2.role END AS role,
             2 AS priority
      FROM teams t
      JOIN organisations o ON o.id = t.org_id AND o.lifecycle_status = 'ACTIVE'
        AND ((SELECT all_active FROM ptp) OR o.domain = ${normalizedDomain})
      JOIN org_members om2 ON om2.org_id = o.id AND om2.user_id = ${params.userId} AND om2.status = 'ACTIVE'
      JOIN u ON u.lifecycle_status = 'ACTIVE' AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
      WHERE (SELECT org_id FROM om) IS NOT NULL
        AND t.lifecycle_status = 'ACTIVE'
        AND (o.owner_id = ${params.userId} OR om2.role IN ('owner', 'admin'))
    ),
    combined_sidebar AS (
      SELECT DISTINCT ON (team_id) team_id, role
      FROM (SELECT * FROM direct_teams UNION ALL SELECT * FROM managed_teams) x
      ORDER BY team_id, priority DESC
    )
    SELECT
      1 AS _fp,
      u.id AS u_id, u.name AS u_name, u.email AS u_email, u.user_key AS u_user_key,
      u.lifecycle_status AS u_lifecycle_status, u.account_expires_at AS u_account_expires_at,
      u.token_version AS u_token_version,
      dom.id AS dom_id, dom.status AS dom_status, dom.secret_digests AS dom_secret_digests,
      sel_t.id AS sel_team_id, sel_t.lifecycle_status::text AS sel_team_lifecycle,
      sel_t.org_id AS sel_team_org_id, sel_to.lifecycle_status::text AS sel_team_org_lifecycle,
      sel_o.id AS sel_org_id, sel_o.lifecycle_status::text AS sel_org_lifecycle,
      sel_om.status::text AS sel_om_status,
      CASE WHEN ${checkSelectedTeam} THEN EXISTS (
        SELECT 1 FROM teams t
        JOIN organisations o ON o.id = t.org_id
        JOIN org_members om3 ON om3.org_id = o.id AND om3.user_id = ${params.userId} AND om3.status = 'ACTIVE'
        WHERE t.id = ${params.selectedTeamId ?? null}
          AND (${!checkSelectedOrg} OR t.org_id = ${params.selectedOrgId ?? null})
          AND t.lifecycle_status = 'ACTIVE' AND o.lifecycle_status = 'ACTIVE'
          AND u.lifecycle_status = 'ACTIVE' AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
          AND (
            EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = ${params.userId} AND tm.status = 'ACTIVE')
            OR o.owner_id = ${params.userId} OR om3.role IN ('owner', 'admin')
          )
      ) ELSE NULL END AS sel_team_authority,
      sa.id AS sa_id, sa.reference_hash AS sa_reference_hash, sa.user_id AS sa_user_id,
      sa.credential_epoch AS sa_credential_epoch, sa.client_domain AS sa_client_domain,
      sa.org_id AS sa_org_id, sa.team_id AS sa_team_id, sa.family_id AS sa_family_id,
      sa.parent_id AS sa_parent_id, sa.derived_from_id AS sa_derived_from_id,
      sa.method AS sa_method, sa.observed_at AS sa_observed_at, sa.authenticated_at AS sa_authenticated_at,
      sa.mfa_source AS sa_mfa_source, sa.amr AS sa_amr, sa.acr AS sa_acr,
      sa.policy_generation AS sa_policy_generation, sa.expires_at AS sa_expires_at, sa.revoked_at AS sa_revoked_at,
      CASE WHEN sa.id IS NOT NULL AND sa.parent_id IS NULL AND sa.derived_from_id IS NULL AND sa.method <> 'sso'
        THEN EXISTS (
          SELECT 1 FROM refresh_tokens rt
          WHERE rt.family_id = sa.family_id AND rt.user_id = sa.user_id AND rt.domain = sa.client_domain
            AND rt.org_id IS NOT DISTINCT FROM sa.org_id AND rt.team_id IS NOT DISTINCT FROM sa.team_id
            AND rt.revoked_at IS NULL AND rt.expires_at > ${now} AND rt.expires_at >= sa.expires_at
        ) ELSE NULL END AS sa_has_valid_family,
      sa_om.status::text AS sa_om_status,
      sa_o.lifecycle_status::text AS sa_org_lifecycle,
      sa_osp.generation AS sa_osp_generation,
      CASE WHEN sa.team_id IS NOT NULL AND sa.parent_id IS NULL AND sa.derived_from_id IS NULL AND sa.method <> 'sso'
        THEN EXISTS (
          SELECT 1 FROM teams t
          WHERE t.id = sa.team_id AND t.org_id = sa.org_id AND t.lifecycle_status = 'ACTIVE'
            AND sa_o.lifecycle_status = 'ACTIVE' AND sa_om.status = 'ACTIVE'
            AND u.lifecycle_status = 'ACTIVE' AND (u.account_expires_at IS NULL OR u.account_expires_at > ${now})
            AND (
              EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = sa.user_id AND tm.status = 'ACTIVE')
              OR sa_o.owner_id = sa.user_id OR sa_om.role IN ('owner', 'admin')
            )
        ) ELSE NULL END AS sa_has_team_authority,
      CASE WHEN sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp'
        THEN EXISTS (SELECT 1 FROM external_identities ei WHERE ei.user_id = sa.user_id)
        ELSE false END AS sa_has_external_identity,
      CASE WHEN sa.id IS NOT NULL AND sa.method = 'independent' AND sa.mfa_source <> 'uoa_totp'
                AND u.email IS NOT NULL AND POSITION('@' IN u.email) > 0
        THEN EXISTS (
          SELECT 1 FROM organisation_email_domains oed
          WHERE oed.email_domain = regexp_replace(lower(btrim(split_part(u.email, '@', 2))), '\.$', '')
            AND oed.verified_at IS NOT NULL
        ) ELSE false END AS sa_has_verified_email_domain,
      (SELECT dr.role::text FROM domain_roles dr WHERE dr.domain = ${normalizedDomain} AND dr.user_id = ${params.userId} LIMIT 1) AS domain_role,
      EXISTS (SELECT 1 FROM domain_roles dr WHERE dr.domain = ${adminDomain} AND dr.user_id = ${params.userId} AND dr.role = 'SUPERUSER') AS is_platform_superuser,
      (SELECT all_active FROM ptp) AS policy_all_active,
      om.org_id, om.role AS org_role, om.tenant_slug, om.owner_id AS org_owner_id,
      om_osp.enforcement AS org_sso_enforcement,
      CASE WHEN om.org_id IS NOT NULL THEN (
        SELECT COALESCE(json_agg(s.team_id), '[]'::json) FROM billing_pending_product_seats(om.org_id, ${params.userId}, ${normalizedDomain}) s
      ) ELSE NULL END AS unpaid_team_ids,
      CASE WHEN om.org_id IS NOT NULL THEN (
        SELECT COALESCE(json_agg(json_build_object('teamId', tm.team_id, 'teamRole', tm.team_role) ORDER BY tm.team_id ASC), '[]'::json)
        FROM team_members tm JOIN teams t ON t.id = tm.team_id
        WHERE tm.user_id = ${params.userId} AND tm.status = 'ACTIVE' AND t.org_id = om.org_id AND t.lifecycle_status = 'ACTIVE'
          AND (tm.team_role <> 'guest' OR tm.guest_domain = ${normalizedDomain})
      ) ELSE NULL END AS org_team_memberships,
      CASE WHEN om.org_id IS NOT NULL AND (om.role IN ('owner', 'admin') OR om.owner_id = ${params.userId}) THEN (
        SELECT COALESCE(array_agg(t.id ORDER BY t.id ASC), ARRAY[]::text[]) FROM teams t WHERE t.org_id = om.org_id AND t.lifecycle_status = 'ACTIVE'
      ) ELSE NULL END AS org_managed_team_ids,
      CASE WHEN om.org_id IS NOT NULL AND ${params.groupsEnabled} THEN (
        SELECT COALESCE(json_agg(json_build_object('groupId', gm.group_id, 'isAdmin', gm.is_admin) ORDER BY gm.group_id ASC), '[]'::json)
        FROM group_members gm JOIN groups g ON g.id = gm.group_id
        WHERE gm.user_id = ${params.userId} AND g.org_id = om.org_id
      ) ELSE NULL END AS org_group_memberships,
      CASE WHEN om.org_id IS NOT NULL THEN COALESCE((
        SELECT json_agg(json_build_object(
          'team_id', c.team_id, 'role', c.role, 'org_id', t.org_id, 'name', t.name, 'slug', t.slug,
          'icon_url', t.icon_url, 'updated_at', t.updated_at, 'org_name', o.name, 'org_slug', o.slug,
          'last_login_at', rl.last_login_at, 'guest_invite_id', gi.invite_id, 'guest_client_reference', gi.client_reference
        ))
        FROM combined_sidebar c
        JOIN teams t ON t.id = c.team_id
        JOIN organisations o ON o.id = t.org_id
        LEFT JOIN LATERAL (
          SELECT MAX(rt.created_at) AS last_login_at FROM refresh_tokens rt
          WHERE rt.user_id = ${params.userId} AND rt.domain = ${normalizedDomain} AND rt.team_id = c.team_id
        ) rl ON TRUE
        LEFT JOIN LATERAL (
          SELECT ti.id AS invite_id, ti.client_reference FROM team_invites ti
          WHERE c.role = 'guest' AND ti.team_id = c.team_id AND ti.accepted_user_id = ${params.userId} AND ti.accepted_at IS NOT NULL
          ORDER BY ti.accepted_at DESC, ti.id DESC LIMIT 1
        ) gi ON TRUE
      ), '[]'::json) ELSE NULL END AS sidebar_teams,
      CASE WHEN om.org_id IS NOT NULL AND u.email IS NOT NULL THEN COALESCE((
        SELECT json_agg(json_build_object(
          'id', ti.id, 'org_id', ti.org_id, 'team_id', ti.team_id,
          'team_name', t.name, 'org_name', o.name, 'org_slug', o.slug,
          'invited_by_name', ti.invited_by_name, 'inviter_user_name', u_inv.name, 'expires_at', ti.expires_at
        ) ORDER BY ti.created_at ASC, ti.id ASC)
        FROM team_invites ti
        JOIN teams t ON t.id = ti.team_id AND t.lifecycle_status = 'ACTIVE'
        JOIN organisations o ON o.id = ti.org_id AND o.lifecycle_status = 'ACTIVE'
        LEFT JOIN users u_inv ON ti.invited_by_user_id IS NOT NULL AND u_inv.id = ti.invited_by_user_id
        WHERE ti.email = lower(btrim(u.email))
          AND (ti.expected_user_key IS NULL OR (u.user_key IS NOT NULL AND ti.expected_user_key = u.user_key))
          AND ti.accepted_at IS NULL AND ti.declined_at IS NULL AND ti.revoked_at IS NULL
          AND ti.approval_status IN ('NOT_REQUIRED', 'APPROVED')
          AND (ti.expires_at IS NULL OR ti.expires_at > ${now})
          AND (ti.team_role <> 'guest' OR ti.issuer_domain = ${normalizedDomain})
          AND (o.domain = ${normalizedDomain} OR ((SELECT all_active FROM ptp) AND EXISTS (
            SELECT 1 FROM org_members om4 WHERE om4.org_id = o.id AND om4.user_id = ${params.userId} AND om4.status = 'ACTIVE'
          )))
      ), '[]'::json) ELSE '[]'::json END AS pending_invites
    FROM _l2
    LEFT JOIN u ON TRUE
    LEFT JOIN dom ON TRUE
    LEFT JOIN teams sel_t ON ${checkSelectedTeam} AND sel_t.id = ${params.selectedTeamId ?? null}
    LEFT JOIN organisations sel_to ON sel_t.org_id IS NOT NULL AND sel_to.id = sel_t.org_id
    LEFT JOIN organisations sel_o ON ${checkSelectedOrg && !checkSelectedTeam} AND sel_o.id = ${params.selectedOrgId ?? null}
    LEFT JOIN org_members sel_om ON ${checkSelectedOrg} AND sel_om.org_id = ${params.selectedOrgId ?? null} AND sel_om.user_id = ${params.userId}
    LEFT JOIN sa ON TRUE
    LEFT JOIN org_members sa_om ON sa.org_id IS NOT NULL AND sa_om.org_id = sa.org_id AND sa_om.user_id = sa.user_id
    LEFT JOIN organisations sa_o ON sa.org_id IS NOT NULL AND sa_o.id = sa.org_id
    LEFT JOIN org_sso_policies sa_osp ON sa.org_id IS NOT NULL AND sa_osp.client_domain = sa.client_domain AND sa_osp.org_id = sa.org_id
    LEFT JOIN om ON TRUE
    LEFT JOIN org_sso_policies om_osp ON om.org_id IS NOT NULL AND om_osp.client_domain = ${normalizedDomain} AND om_osp.org_id = om.org_id
  `);
  return rows?.[0];
}
