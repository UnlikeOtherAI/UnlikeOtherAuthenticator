/**
 * Per-domain role → capability grants.
 *
 * Spec: `Docs/plans/2026-08-16-configurable-roles-and-capabilities.md` (wave 1, §1/§3/§7).
 *
 * The domain owns the role *vocabulary* (`org_roles`, `team_roles`) and the *binding* of roles to
 * capability names (`role_grants`); the product owns the capability names themselves, declared in
 * code. UOA is a consumer of that model rather than an exception to it: its own gates resolve a
 * capability instead of comparing a role string, so a role a domain invented can hold real
 * authority inside the authority.
 *
 * Three rules make the resolution small enough to state completely:
 *
 *  1. `owner` (org or team) implicitly holds every capability at the scope it stands in. That is
 *     structural, never configured — which is why `owner` is barred from the grant table: a domain
 *     must not be able to write a config that locks its own recovery role out.
 *  2. Any other role is looked up in `role_grants[scope]`. A missing role, a missing table entry,
 *     an unknown string: the empty set. There is no coercion and no default role.
 *  3. A team answer is the UNION of the org-role grants and the team-role grants. Union, not
 *     override — a scope with nothing to say adds nothing. An org-scope grant of a team-scope
 *     capability therefore means "in every team of the org", which is how the legacy default table
 *     reproduces today's org-manager reach-down.
 *
 * This module is pure: no Prisma, no config parsing. `team.service.base.ts` supplies the
 * membership lookups, `config-org-features.schema.ts` supplies the validation.
 */

/**
 * The capability names UOA's own gates check. Closed set, declared in code — a capability nobody's
 * code checks is a lie, so this list only grows when a real gate starts asking for one.
 *
 *  - `members.manage` — mutate a roster, at either scope: add/remove an ORG member and
 *    deactivate/reactivate their membership; add/remove members and change a member's team role in
 *    a TEAM; create/revoke invitations and invite links; read the PII-bearing invited list.
 *  - `teams.manage` — the team object itself: create, rename, re-slug, change join policy or icon,
 *    delete.
 *  - `organisation.manage` — the organisation object itself: rename (and with it the slug), the
 *    member-invites policy, the team icon. **Org scope only** — the gates that check it never
 *    consult team standing, because administering a team must not confer authority over the tenant
 *    containing it. A `role_grants.team` entry naming it is therefore inert, never an escalation.
 *
 * `teams.manage` and `organisation.manage` are one idea at two levels: the container object, as
 * opposed to who is in it. Deleting an organisation, transferring its ownership and changing an org
 * member's role are deliberately NOT here — they are checked against `Organisation.ownerId` or the
 * `owner` role itself, which are structural invariants rather than configurable authority.
 *
 * A domain's `org_features.capabilities` declares its *product's* catalogue on top of these; the
 * names below are always valid in a grant table because UOA compiled them in.
 */
export const UOA_CAPABILITIES = ['members.manage', 'teams.manage', 'organisation.manage'] as const;

export type UoaCapability = (typeof UOA_CAPABILITIES)[number];

/** The one fixed role: mandatory in every vocabulary, implicitly every capability, never granted. */
export const OWNER_ROLE = 'owner';

/**
 * The second fixed role, the opposite of `owner`: an external person admitted to the teams they were
 * invited to as a guest, and to nothing else in the organisation. A domain opts in by naming it in
 * BOTH `org_roles` and `team_roles`; validation refuses one without the other, and refuses it in
 * `role_grants` and `member_invitable_team_roles`, because its semantics are structural:
 *
 *  - it holds no capability at any scope, whatever the table says (`roleHoldsCapability`);
 *  - it is granted only by a manager's single, named team invitation — never by an invite link, a
 *    bulk or org-level invitation, a role editor or any automatic join;
 *  - the org role is `guest` exactly when the person joined the organisation through a guest
 *    invitation and has not since been given a full team membership, which raises it to `member`;
 *  - a guest membership is visible only to the product that issued the invitation, which need not
 *    be the organisation's own product; no other product's reader sees it (`guest-membership.ts`).
 *
 * `TeamMember.isGuest`, reserved by the earlier membership design (§4.8), is not used: a flag on
 * the team row alone would leave the org row saying `member`, and every product that reads only
 * the org role would treat the guest as a full member.
 */
export const GUEST_ROLE = 'guest';

/**
 * The non-owner role the default vocabulary names for an administrator, and the preferred landing
 * role for a demoted owner — see `resolveDemotedOwnerRole`. Not reserved: a domain may omit it.
 */
export const DEFAULT_DEMOTED_OWNER_ROLE = 'admin';

export const DEFAULT_ORG_ROLES: readonly string[] = ['owner', 'admin', 'member'];
export const DEFAULT_TEAM_ROLES: readonly string[] = ['owner', 'admin', 'member'];

export const ROLE_GRANT_SCOPES = ['org', 'team'] as const;
export type RoleGrantScope = (typeof ROLE_GRANT_SCOPES)[number];

/** role name → capability names, per scope. Absent scope or absent role means "no capabilities". */
export type RoleGrantTable = {
  [scope in RoleGrantScope]?: Record<string, string[]>;
};

/**
 * What a domain gets when it has not written a `role_grants` table — i.e. every domain today.
 *
 * It reproduces the effective behaviour of the predicates it replaces (`isTeamManager`,
 * `isOrgOrTeamManager`, `requireOrgManagerActor` and the inline org `owner|admin` comparisons)
 * exactly: `admin` is a manager at both scopes, every other non-owner role holds nothing, and
 * because the ORG entry grants team-scope capabilities the org-manager reach-down survives
 * (§3 rule 4). Shipping this is therefore inert for an untouched config apart from the one
 * deliberate correction in `requireTeamCapability`'s call sites — a team owner/admin now has
 * standing over their own team, which `requireTeamManager` used to ignore.
 *
 * The two scopes are written out rather than spread from `UOA_CAPABILITIES` because they genuinely
 * differ: `organisation.manage` is org-scope only, and a team `admin` never had — and must not
 * gain — authority to rename the organisation containing their team.
 */
export const LEGACY_DEFAULT_ROLE_GRANTS: RoleGrantTable = Object.freeze({
  org: Object.freeze({ admin: ['members.manage', 'teams.manage', 'organisation.manage'] }),
  team: Object.freeze({ admin: ['members.manage', 'teams.manage'] }),
}) as RoleGrantTable;

/**
 * The shape this module needs out of a verified client config. Declared structurally rather than
 * imported so `config.service.ts` can depend on the validation that depends on this file without a
 * cycle; `ClientConfig` satisfies it.
 */
export type RoleGrantsConfig = {
  org_features?: {
    org_roles?: string[];
    team_roles?: string[];
    capabilities?: string[];
    role_grants?: RoleGrantTable;
  };
};

function withOwner(roles: string[] | undefined, fallback: readonly string[]): string[] {
  return roles && roles.length > 0 ? roles : [...fallback];
}

/** The domain's org-role vocabulary. `org_roles` has always been configurable; this is its reader. */
export function resolveOrgRoleVocabulary(config: RoleGrantsConfig): string[] {
  return withOwner(config.org_features?.org_roles, DEFAULT_ORG_ROLES);
}

/**
 * The domain's team-role vocabulary. New in this wave: `owner|admin|member` used to be the law
 * (`ALLOWED_TEAM_ROLES`), and is now only the default.
 */
export function resolveTeamRoleVocabulary(config: RoleGrantsConfig): string[] {
  return withOwner(config.org_features?.team_roles, DEFAULT_TEAM_ROLES);
}

export function resolveRoleVocabulary(config: RoleGrantsConfig, scope: RoleGrantScope): string[] {
  return scope === 'org' ? resolveOrgRoleVocabulary(config) : resolveTeamRoleVocabulary(config);
}

/**
 * The role an outgoing owner is left with when ownership transfers and the caller named none.
 *
 * Brief §24.3 step 4 used to be a literal `role: 'admin'` write, which was true while `admin` was in
 * every vocabulary and wrong the moment `org_roles` became per-domain: a domain configured
 * `["owner","member","registrar"]` got an `OrgMember.role` of `"admin"` — outside its own
 * vocabulary, unmentionable by `role_grants` (so the demoted owner held nothing), and rejected by
 * `ensureOrgRole` on every later write (so they could not be re-roled through a validated path
 * either).
 *
 * `admin` stays the answer wherever the vocabulary still contains it, at any position — that is
 * byte-identical to the old write for every domain that keeps the role, which is every domain
 * today. Otherwise the vocabulary's first non-owner entry stands in: the domain authored that
 * order, and in the default vocabulary the first non-owner entry *is* `admin`. A vocabulary of
 * nothing but `owner` has no answer at all — `null`, and the caller refuses the transfer rather
 * than inventing a role no config would accept back.
 */
export function resolveDemotedOwnerRole(config: RoleGrantsConfig): string | null {
  const vocabulary = resolveOrgRoleVocabulary(config);
  if (vocabulary.includes(DEFAULT_DEMOTED_OWNER_ROLE)) return DEFAULT_DEMOTED_OWNER_ROLE;
  return vocabulary.find((role) => role !== OWNER_ROLE && role !== GUEST_ROLE) ?? null;
}

/** Whether this domain opted into guests. Validation guarantees both vocabularies agree. */
export function domainAllowsGuests(config: RoleGrantsConfig): boolean {
  return (
    resolveOrgRoleVocabulary(config).includes(GUEST_ROLE) &&
    resolveTeamRoleVocabulary(config).includes(GUEST_ROLE)
  );
}

/**
 * The team role for someone who just created the team they are joining.
 *
 * Founding an organisation, or adding a team to one, makes you that
 * team's steward — so `owner` is the answer wherever the domain's
 * `team_roles` vocabulary contains it, which is every domain using the default
 * table. It is resolved rather than hard-written for the reason
 * `resolveDemotedOwnerRole` is: a domain that configured
 * `team_roles: ["lead","member"]` would otherwise get a stored `owner` outside
 * its own vocabulary — unmentionable by `role_grants`, so the creator would
 * hold nothing, and rejected by `normalizeTeamRole` on every later write.
 *
 * Falling back to the vocabulary's first entry keeps the creator at whatever
 * that domain considers most privileged, since a vocabulary is authored
 * most-privileged first.
 */
export function resolveTeamCreatorTeamRole(config: RoleGrantsConfig): string {
  const vocabulary = resolveTeamRoleVocabulary(config);
  return vocabulary.includes(OWNER_ROLE) ? OWNER_ROLE : vocabulary[0];
}

/** The domain's grant table, or the legacy default when it configured none. */
export function resolveRoleGrants(config: RoleGrantsConfig): RoleGrantTable {
  return config.org_features?.role_grants ?? LEGACY_DEFAULT_ROLE_GRANTS;
}

/**
 * Every capability name a grant table may legally reference for this domain: UOA's own catalogue
 * plus whatever the product declared. Used by config validation, so a table naming a verb nobody
 * implements is rejected at write time instead of failing open at request time.
 */
export function resolveKnownCapabilities(config: RoleGrantsConfig): Set<string> {
  return new Set<string>([...UOA_CAPABILITIES, ...(config.org_features?.capabilities ?? [])]);
}

/**
 * §3 rules 1 and 2, for ONE role at ONE scope. `owner` short-circuits; everything else is a set
 * membership test against the table, with absence meaning the empty set.
 *
 * The comparison is byte-exact — no trimming, no case folding. Roles are written through
 * `ensureOrgRole` / `normalizeTeamRole` against the domain's own vocabulary, so anything stored is
 * already a vocabulary entry; normalising here could only ever make a stored string match a grant
 * it is not, which is a widening nobody asked for.
 */
export function roleHoldsCapability(
  grants: RoleGrantTable,
  scope: RoleGrantScope,
  role: string | null | undefined,
  capability: string,
): boolean {
  if (!role || role === GUEST_ROLE) return false;
  if (role === OWNER_ROLE) return true;
  return grants[scope]?.[role]?.includes(capability) === true;
}

/** `roleHoldsCapability` against the domain's resolved table — the common one-shot form. */
export function configRoleHoldsCapability(
  config: RoleGrantsConfig,
  scope: RoleGrantScope,
  role: string | null | undefined,
  capability: string,
): boolean {
  return roleHoldsCapability(resolveRoleGrants(config), scope, role, capability);
}

/**
 * §3 rule 3: the team answer is the union of the two scopes. Passing `teamRole: null` is the
 * honest shape for an action that has no team to stand in yet (creating one), where only org-scope
 * grants can authorise.
 */
export function teamRolesHoldCapability(
  grants: RoleGrantTable,
  roles: { orgRole?: string | null; teamRole?: string | null },
  capability: string,
): boolean {
  return (
    roleHoldsCapability(grants, 'org', roles.orgRole, capability) ||
    roleHoldsCapability(grants, 'team', roles.teamRole, capability)
  );
}
