export const configExample = {
  domain: 'client.example.com',
  redirect_urls: ['https://client.example.com/oauth/callback'],
  enabled_auth_methods: ['email_password', 'google'],
  ui_theme: {
    colors: {
      bg: '#f8fafc',
      surface: '#ffffff',
      text: '#0f172a',
      muted: '#475569',
      primary: '#2563eb',
      primary_text: '#ffffff',
      border: '#e2e8f0',
      danger: '#dc2626',
      danger_text: '#ffffff',
    },
    radii: {
      card: '16px',
      button: '12px',
      input: '12px',
    },
    density: 'comfortable',
    typography: {
      font_family: 'sans',
      base_text_size: 'md',
    },
    button: {
      style: 'solid',
    },
    card: {
      style: 'bordered',
    },
    logo: {
      url: '',
      alt: 'Client logo',
      rounded: true,
      text: 'Client',
      font_size: '24px',
      color: '#0f172a',
      style: {
        fontWeight: '800',
        letterSpacing: '0.02em',
      },
    },
  },
  language_config: 'en',
  debug_enabled: true,
  allow_registration: true,
  registration_mode: 'password_required',
  user_scope: 'global',
};

export const configJwtDocumentation = {
  description:
    'The config JWT is a signed JWT containing all client-specific settings. The payload is the config. The signature must be RS256 and the protected header must include kid.',
  signing: {
    algorithms: ['RS256'],
    key_selection:
      'The JWT protected header must include kid. The auth service resolves that kid from CONFIG_JWKS_URL and rejects tokens without kid.',
  },
  required_fields: {
    domain:
      'string — client service identity: a hostname, or hostname/lowercase-mount-path without a trailing slash for an independent subfolder service. The complete value owns its separate keys, credentials, roles and policies. Config and JWKS URLs must match the hostname and stay within the exact mount path. Legacy hostname clients are unchanged.',
    redirect_urls:
      'string[] — non-empty list of callback targets (RFC 8252): an https:// URL on any host, an http:// URL on loopback only (localhost/127.0.0.1/[::1]), or a native custom-scheme deep link (e.g. com.acme.app://callback). Non-loopback http and dangerous schemes (javascript:, data:, …) are rejected. The runtime redirect_url must match an entry byte-for-byte, including scheme, host, port, path, AND query string. No normalization, no prefix matching, no query wildcards. Do NOT append per-request state (?state=…) to the redirect — carry it out-of-band via sessionStorage or a first-party cookie.',
    enabled_auth_methods:
      'string[] — non-empty list. Supported values are email_password, google, facebook, github, linkedin, apple, x. Social provider names here are both enabled and allowed.',
    language_config:
      'string | string[] — either one language code or a non-empty array of language codes.',
    ui_theme: {
      description:
        'object — every auth page style comes from ui_theme. This object is required and the main source of integration mistakes.',
      required_sections: {
        colors: {
          required_keys: [
            'bg',
            'surface',
            'text',
            'muted',
            'primary',
            'primary_text',
            'border',
            'danger',
            'danger_text',
          ],
          value_format: 'hex color only (#RGB, #RGBA, #RRGGBB, #RRGGBBAA) or transparent',
        },
        radii: {
          required_keys: ['card', 'button', 'input'],
          value_format: 'CSS length string: px, rem, em, %, or 0',
        },
        density: 'compact | comfortable | spacious',
        typography: {
          required_keys: ['font_family', 'base_text_size'],
          font_family:
            'Preset values like sans, serif, mono are valid. Custom font names must match /^[A-Za-z0-9 _-]+$/.',
          base_text_size: 'sm | md | lg',
          font_import_url:
            'optional HTTPS stylesheet URL. The Auth UI silently drops font imports outside fonts.googleapis.com, fonts.gstatic.com, and fonts.bunny.net.',
        },
        button: {
          required_keys: ['style'],
          style: 'solid | outline | ghost',
        },
        card: {
          required_keys: ['style'],
          style: 'plain | bordered | shadow',
        },
        logo: {
          required_keys: ['url', 'alt'],
          url: 'HTTPS URL on the same host as config.domain, or empty string',
          alt: 'required non-empty string',
          rounded:
            'optional boolean (default true) — gives an image logo gently rounded corners using ui_theme.radii.button; set false to preserve square corners. Ignored for text logos.',
          text: 'optional text logo, max 100 chars, used when url is empty',
          font_size: 'optional CSS length string',
          color: 'optional hex color',
          style:
            'optional flat object. The Auth UI applies only color, fontSize, fontWeight, and letterSpacing.',
        },
      },
      optional_sections: {
        css_vars: 'Record<string, string> — optional advanced CSS variable overrides.',
      },
      common_failures: [
        'Missing one of the required ui_theme sections such as colors, radii, button, card, typography, or logo.',
        'Using non-hex colors like rgb(...), hsl(...), or named colors.',
        'Using bare numbers for radii/font sizes instead of CSS length strings like 12px or 1rem.',
        'Providing a text logo without logo.alt.',
        'Forgetting button.style or card.style.',
      ],
      example: configExample.ui_theme,
    },
  },
  optional_fields: {
    '2fa_enabled':
      'boolean (default false) — master gate for 2FA. When false or absent, effective 2FA policy is off regardless of Admin policy. When true, DB-backed ClientDomain and Organisation policies resolve strongest-wins: off < optional < required.',
    debug_enabled: 'boolean (default false)',
    user_scope: '"global" | "per_domain" (default "global")',
    allow_registration: 'boolean (default true)',
    existing_user_registration_behavior:
      '"email_login_link" | "inline_sign_in" (default "email_login_link") — opt-in override for clients that prefer an inline already-registered sign-in prompt over sending a login-link email during registration',
    registration_mode: '"password_required" | "passwordless" (default "password_required")',
    allowed_registration_domains: 'string[] — lowercase email domains allowed to register',
    registration_domain_mapping:
      'array of { email_domain, org_id, team_id? } — email-domain-based org/team placement',
    language: 'string — currently selected language override',
    login_flow: {
      team_interface: 'Optional family or work for registered products with a directory team-classification endpoint. Requires auto team selection and one signed callback. Filters memberships and invitations before display, and allows creation in the Authenticator when no eligible team exists and organisation creation is enabled.',
      organization_id: 'Optional exact UOA organisation ID for this hosted sign-in; narrows choices before auto-selection and forbids completing in a different organisation.',
      email_code_enabled: 'boolean (default false)',
      invitation_return_target:
        'boolean (default false) — after accepting a mail-bound invitation, append uoa_invite_org and uoa_invite_team to the exactly allowlisted HTTP(S) Continue URL. Public navigation hints only: the product must authenticate and verify current membership. Native and ordinary OAuth callbacks are unchanged.',
      team_redirect:
        'Optional { redirect_url, template }. redirect_url must be one of redirect_urls. template is an https URL holding {org} as the whole left-most host label directly under the redirect_url host, and optionally {team} as one whole path segment; no query, fragment or credentials. A sign-in that asks for exactly redirect_url and finishes inside a team whose address UOA resolves receives its authorization code at the template filled with that organisation and team slug, and must present that filled address as redirect_url at POST /auth/token. Any other sign-in, including one with no team or an ambiguous organisation label, receives redirect_url itself. Unknown members or an invalid template reject the config.',
      team_selection:
        '"off" | "auto" (default "off") — "auto" resolves team after identity verification. Legacy clients use ACTIVE org+team memberships on their own config domain. A server-recognized product domain (active ClientDomain plus one unambiguous active/current CUSTOMER_LIFECYCLE app-key service mapping with exact HTTPS actorIssuer) uses all exact ACTIVE org+team memberships; unknown/revoked/ambiguous mappings remain same-domain and pending invites are always same-domain. Exactly one eligible membership with no pending invite is selected server-side and bound through applicable 2FA to the authorization code/active claim; multiple teams, any invite, or zero teams with can_create_org preserve the chooser. "off" suppresses the chooser, but a recognized product still resolves one exact team (or required first placement) before 2FA and fails closed on ambiguity; only legacy non-product login remains unscoped. The exact selected Organisation policy participates in strongest-wins even across domains. The chooser login_token cryptographically binds the exact verified config URL+semantics, redirect, PKCE, remember-me, and access-request continuation and is consumed once with the final selection. An accepted email invite is already an explicit selection and carries its exact ACTIVE org/team through 2FA.',
    },
    avatars: {
      default_style:
        '"tiles" | "waves" | "rings" | "mono" (optional) — the domain default style for UOA-generated fallback avatars. Absent means a stable per-user pick derived from the user id. A `?style=` query parameter on the avatar GET endpoints overrides this. Any other value rejects the config.',
    },
    session: {
      remember_me_enabled: 'boolean (default true)',
      remember_me_default: 'boolean (default true)',
      short_refresh_token_ttl_hours: 'number (1-168, default 1)',
      long_refresh_token_ttl_days: 'number (1-90, default 30)',
      access_token_ttl_minutes: 'number (15-60)',
    },
    org_features: {
      enabled: 'boolean (default false)',
      groups_enabled: 'boolean (default false)',
      user_needs_team: 'boolean (default false)',
      auto_create_personal_org_on_first_login:
        'boolean (default false) — create a personal org + default team on first verified login when no mapping matches',
      allow_user_create_org:
        'boolean (default false) — permit end-users to call POST /org/organisations with their own access token (superusers bypass)',
      allow_user_create_team:
        'boolean (default false) — permit an ACTIVE org owner/admin to create a FURTHER team (team) in that organisation from the SSO chooser via POST /auth/create-team. Separate from allow_user_create_org (a new organisation): this writes into an existing tenant, so the domain opts in and the owner/admin role check still applies',
      backend_org_management:
        "boolean (default false) — permit this domain's product backend to call /org/* with NO X-UOA-Access-Token, authorised by the domain pairing (domain-hash bearer + this signed config) alone. There is then no acting user, so per-user org-role checks do not apply and every mutation is attributed to the backend in the org audit log",
      pending_invites_block_auto_create:
        'boolean (default true) — a pending invite for the user email suppresses auto_create_personal_org_on_first_login',
      max_teams_per_org: 'number (default 100, max 1000)',
      max_groups_per_org: 'number (default 20, max 200)',
      max_members_per_org: 'number (default 1000, max 10000)',
      max_members_per_team: 'number (default 200, max 5000)',
      max_members_per_group: 'number (default 500, max 5000)',
      max_team_memberships_per_user: 'number (default 50, max 200)',
      org_roles: 'string[] (default ["owner", "admin", "member"]). Must include "owner". May include the fixed role "guest" — then team_roles must name it too and org_roles must include "member". See team_roles.',
      team_roles:
        'string[] (default ["owner", "admin", "member"]). Must include "owner". The mirror of org_roles for team membership: team roles used to be fixed in code, and this makes them the domain\'s to name. Validated on every team-role write. "guest" is the second fixed role, opted into by naming it in both vocabularies: an external person admitted to the teams a members.manage holder invited them to by a single named invitation, and to nothing else. It holds no capability whatever role_grants says (naming it there, or in member_invitable_team_roles, is rejected at config load); no role editor, add-member call, invite link, bulk invitation or automatic join grants it; an org guest is refused by every /org/organisations/:orgId route; and guest memberships are visible only to the domain that owns the organisation, never to an all_active_memberships product on another domain. Any full team membership lifts an org guest to "member"',
      member_invitable_team_roles:
        'string[] (default []) — explicit non-owner team roles a non-manager may assign through a member-initiated invite. member_invites decides whether members may invite; this list decides the authority an invite can grant. Omitted teamRole selects the first configured role, so an empty list rejects member-initiated invites until the domain opts in.',
      capabilities:
        "string[] (optional) — the consuming product's declared capability catalogue, mirrored here so role_grants can be validated against it. UOA's own names (members.manage, teams.manage, organisation.manage) are always valid on top of this list",
      role_grants:
        'object (optional) — { "org": { <role>: <capability>[] }, "team": { <role>: <capability>[] } }. Which roles hold which capabilities; UOA gates its own org and team surfaces on capability names, never role strings. Its own catalogue: members.manage (roster mutation at either scope — add/remove/deactivate/reactivate an org member, add/remove/re-role a team member, invitations, invite links, the invited list), teams.manage (the team object: create, rename, re-slug, join policy, icon, delete), organisation.manage (the organisation object: rename, member-invites policy, icon; ORG SCOPE ONLY — those gates never read a team role, so a role_grants.team entry naming it is inert). Rules: "owner" (org or team) implicitly holds every capability and MUST NOT appear here; a role the table does not mention holds nothing (no coercion to "member"); a team answer is the union of the org-role and team-role grants, so an org grant of a team-scope capability reaches into every team. Deliberately not capabilities, because they are structural: organisation delete, ownership transfer, changing an org member role (the actor must BE Organisation.ownerId), granting or removing the "owner" role, and billing management (a UOA-computed verdict). Rejected at config load if a role is not in the matching vocabulary, a capability is undeclared, "owner" is named, or the scope key is unknown. Absent means the legacy default table: {"org":{"admin":["members.manage","teams.manage","organisation.manage"]},"team":{"admin":["members.manage","teams.manage"]}}',
      max_flags_per_app: 'number (default 100, max 500)',
      scim_override_retention: '"retain" | "clear" (default "retain")',
      global_missing_flag_default: '"enabled" | "disabled" (default "disabled")',
    },
    access_requests: {
      enabled: 'boolean (default false)',
      target_org_id: 'string (required when enabled=true)',
      target_team_id: 'string (required when enabled=true)',
      auto_grant_domains: 'string[]',
      notify_org_roles: 'string[] (default ["owner", "admin"])',
      admin_review_url: 'absolute URL',
    },
  },
  example_payload: configExample,
};

export const configValidationEndpointDocumentation = {
  path: '/config/validate',
  method: 'POST',
  description:
    'Production-safe configuration validation endpoint for raw config JSON, a signed config JWT, or a config_url fetch target. It reports schema, signature, config_url/domain, runtime-policy, and optional customization guidance.',
  auth: 'Public, IP rate limited. Uses the deployment CONFIG_JWKS_URL for config JWT signature verification.',
  body: {
    config:
      'object (optional) — raw config payload to schema-validate directly. This skips JWT signature checking unless config_jwt or config_url is also supplied instead.',
    config_jwt:
      'string (optional) — signed config JWT to decode, inspect, schema-validate, and verify with a JWKS.',
    config_url:
      'string (optional) — URL that should return the signed config JWT. The endpoint fetches it and then runs the same checks.',
  },
  source_priority: ['config', 'config_jwt', 'config_url'],
  response: {
    ok: 'boolean — true when every executed check passed',
    schema_valid: 'boolean',
    jwt_signature_valid: 'boolean | null — null when signature checking was skipped',
    domain_match:
      'boolean | null — null when config_url was not part of the request or schema parsing failed',
    checks:
      'object — per-stage results for source, fetch, decode, secret_scan, signature, schema, runtime_policy, and domain_match',
    issues: 'array — structured stage-specific failures and warnings',
    recommendations:
      'array — required next steps, operational notes, and optional customization guidance',
    config_summary:
      'object | null — safe summary of the parsed config when schema validation succeeds',
  },
};

export const accessTokenDocumentation = {
  description:
    'Authorization-code, refresh, and explicit team-switch grants at POST /auth/token return the legacy HS256 JWT signed with SHARED_SECRET. The confidential RFC 8693 token-exchange grant is separate: it returns a 5-minute, resource-bound RS256 token verified with GET /oauth/jwks.json. Never apply one profile’s verification rules to the other.',
  signing: {
    profile: 'legacy authorization-code, refresh-token, and team-switch grants only',
    algorithm: 'HS256',
    key: 'deployment-wide SHARED_SECRET (not exposed, no UOA-side public JWKS)',
    audience: 'uoa:access-token',
  },
  claims: {
    sub: 'string — stable external user id. Primary foreign key for the RP into the UOA user.',
    email:
      'string — user primary email. Advisory (user may change it); sub is the stable identity.',
    role: 'string — UOA platform role, "user" or "superuser". Gates UOA admin surfaces only. DO NOT use for RP authorization; honour firstLogin.memberships.orgs[].role (or GET /org/me) instead.',
    domain:
      'string — integration domain from the config JWT. Confirms which integration minted this token.',
    client_binding: 'Website tokens only. Lowercase hex HMAC-SHA256 keyed by the ASCII domain bearer over UTF-8 "uoa:access-client:v1:" followed by client_id. Never use as a bearer.',
    client_id:
      'string — non-secret ClientDomain record id (a cuid), stable across client-secret rotation. This is NOT SHA256(domain + clientSecret) and is never the domain-hash bearer credential.',
    org: 'object | absent — present when org_features.enabled and the user has a live org context. This is normally same-domain; an exact team-scoped session for a server-recognized all_active_memberships product carries its selected cross-domain org instead. Shape: { org_id, org_role, teams[], team_roles{}, groups?[], group_admin?[] }.',
    iss: 'string — UOA host (e.g. authentication.unlikeotherai.com).',
    aud: 'string — always "uoa:access-token".',
    iat: 'number — issued at, epoch seconds.',
    exp: 'number — expiry, epoch seconds.',
  },
  rp_guidance: [
    'Do NOT read response.user — there is no top-level user field. Decode access_token and read claims.sub.',
    'Do NOT verify access_token against the /.well-known/jwks.json JWKS; that JWKS is for RS256 config JWTs only.',
    'Do NOT use claims.role for RP authorization; it is the UOA platform role. Use firstLogin.memberships.orgs[].role (or GET /org/me).',
    'Do NOT fall back to a synthetic tenant when firstLogin.memberships.orgs is empty — branch on firstLogin.capabilities (can_create_org / can_accept_invite). See /llm Phase 4.5.',
    'Keep access_token server-side when possible. If forwarded to UOA-owned endpoints, use the X-UOA-Access-Token header.',
  ],
  original_assurance: 'New completed independent confidential authorization returns backend-only assurance_ref and assurance_expires_at even below the minimum floor. The access JWT carries only assurance_id/version. Refresh preserves the same original reference and absolute deadline; legacy refresh cannot fabricate provenance. Explicit configured encrypted custody is required; SSO/recovery activation stays gated.',
  response_envelope_casing:
    'The /auth/token response envelope is snake_case (access_token, refresh_token, expires_in, refresh_token_expires_in, token_type). The key firstLogin is camelCase; memberships.orgs[].orgId, memberships.teams[].teamId, memberships.teams[].orgId, and pending_invites[].inviteId/orgId/teamId/teamName are camelCase. pending_invites and capabilities.can_* remain snake_case.',
};

export const teamSessionDocumentation = {
  endpoint: 'POST /auth/token?config_url=<verified config URL>',
  description:
    'Backend-only: issue a separate session for another team of the same person from the proof-bearing sign-in the product already holds, with no browser round trip. The presented family is validated and left untouched (no rotation, no rebinding), so the product can keep and return to it.',
  request: {
    grant_type: 'urn:unlikeotherai:params:oauth:grant-type:team-session',
    refresh_token: 'opaque current refresh token of a live proof-bearing family',
    organization_id: 'exact target organisation id',
    team_id: 'exact target team id within organization_id (not the source team)',
  },
  assurance:
    'UOA validates the source proof, then judges the exact target against the ORIGINAL sign-in that proof came from: ACTIVE organisation and team membership, server-owned product scope policy, target 2FA policy and the target organisation sign-in policy. An independent sign-in may be carried to any of the person’s teams; an enterprise SSO sign-in only inside its own organisation; recovery never. The new family carries a proof derived from that original with the same method, evidence and absolute deadline (never later). Validation walks every derived proof to its original on each use, so revoking, expiring or ending the original ends every derived session.',
  response:
    'The normal token-pair envelope scoped exactly to organization_id/team_id, with the new family’s backend-only assurance_ref and assurance_expires_at. refresh_token_expires_in never exceeds the original sign-in’s remaining lifetime.',
  errors: {
    INTERACTION_REQUIRED:
      '403. The original sign-in cannot open this team (another organisation’s required SSO, stronger 2FA, recovery or debug proof, a proof-free legacy family, or under five minutes left). Start target-bound interactive authorization.',
    TEAM_NOT_AVAILABLE: '403. The person has no active membership or product access in the exact target.',
    INVALID_REFRESH_TOKEN:
      '401 after client authentication. The source is no longer a live sign-in (expired, revoked, rotated or its proof ended). Sign in again.',
    INVALID_TOKEN_REQUEST: '400. The target is the source family’s own team.',
  },
};

export const teamSwitchDocumentation = {
  endpoint: 'POST /auth/token?config_url=<verified config URL>',
  description:
    'Backend-only explicit rotation of one renewable legacy session to one exact currently authorized organisation/team. It is the only token grant that may change team scope; ordinary refresh is strictly scope-preserving.',
  request: {
    grant_type: 'urn:unlikeotherai:params:oauth:grant-type:team-switch',
    refresh_token: 'opaque current or in-grace predecessor refresh token',
    organization_id: 'exact target organisation id',
    team_id: 'exact target team id within organization_id',
  },
  operation_id:
    'Not accepted — deterministic predecessor/target binding is the operation identity.',
  assurance:
    'UOA rechecks the exact target ACTIVE organisation and team memberships, server-owned product scope policy, target effective 2FA policy, user enrollment, and signature policy before any rotation. RefreshToken.twoFaCompleted is copied from the one-time authorization code and remains immutable for the complete family; legacy rows default false. Ordinary refresh rotation (grant_type=refresh_token) also rechecks current effective 2FA policy and user enrollment before rotating, refusing insufficient families with 401 INVALID_REFRESH_TOKEN without consuming them.',
  response:
    'The normal access_token + refresh_token envelope, scoped exactly to organization_id/team_id, with no firstLogin block. Persist the pair atomically before using it.',
  replay:
    'For 120 seconds, an exact retry may recover the deterministic successor only while every descendant retains the requested target and its current policy still passes. A different grant/target or any later scope transition returns TEAM_SWITCH_CONFLICT without consuming or revoking a valid family. If the matching edge committed but its target policy is now unavailable or needs stronger assurance, UOA retires only that family and returns authenticated INVALID_REFRESH_TOKEN so a lost-response caller can clear its intent safely. Post-grace predecessor reuse always takes theft revocation. An ordinary refresh never returns a changed scope.',
  errors: {
    TEAM_NOT_AVAILABLE:
      '403 — the exact pair is unavailable or product policy denies it; intentionally does not distinguish why',
    INTERACTION_REQUIRED:
      '403 — the family lacks the target policy’s current interactive assurance; restart authorization',
    TEAM_SWITCH_CONFLICT:
      '409 — same-scope no-op or a valid deterministic successor belongs to another grant/target',
    INVALID_REFRESH_TOKEN:
      '401 — after domain-client authentication succeeds, invalid, expired, revoked, structurally corrupt, or post-grace reused source; the stable code is exposed but the underlying reason remains opaque',
  },
};

export const confidentialTokenExchangeDocumentation = {
  description:
    'Confidential RFC 8693-style exchange on POST /auth/token. Every calling product authenticates with its own existing per-domain app credential and selects one enabled DB mapping bound to that ClientDomain, product, exact resource, and scope allowlist; there is no shared credential or singleton env fallback. A first hop supplies a short-lived source-signed JWT assertion. A later app-to-app hop may instead submit the already UOA-issued access token whose audience is exactly that authenticated next-hop app. Both profiles re-resolve current identity and membership before UOA issues a narrowed, resource-bound RS256 access token.',
  request: {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token:
      'Either a source-signed one-time RS256 JWT assertion carrying optional active team context, or a UOA-issued RS256 at+jwt access token already bound to the authenticated calling app with mandatory org/active context',
    subject_token_type:
      'urn:ietf:params:oauth:token-type:jwt for the first hop, or urn:ietf:params:oauth:token-type:access_token for a chained hop',
    product:
      'lowercase product identifier; must match the mapping bound to the authenticated ClientDomain',
    resource: 'exact HTTPS resource URI stored in that product mapping',
    scope:
      'space-delimited exact requested subset of ai.invoke, billing.read, token.provision, memory.read, and/or memory.write; token provisioning is never implied by ai.invoke and UOA rejects any scope outside the mapping allowlist',
  },
  application_binding: {
    authentication:
      'the normal domain-hash bearer for the immediate caller config domain; credential rotation preserves the ClientDomain-bound mapping',
    mapping:
      'DB-backed exact ClientDomain + product -> HTTPS resource + supported-scope allowlist; unknown, disabled, cross-domain, cross-product, wrong-resource, and widening requests fail closed',
    administration:
      'audited superuser CRUD at /internal/admin/confidential-delegations; responses never expose credential material',
  },
  subject_assertion_binding: {
    issuer: 'exact source config domain',
    audience: 'PUBLIC_BASE_URL + /auth/token',
    key_source: 'same-host jwks_url claim from the verified source config JWT',
    replay_protection:
      'A fresh unique jti is mandatory. After current identity and optional team validation, UOA atomically consumes source-domain+jti once in PostgreSQL through exp plus clock tolerance; exact/concurrent replay is rejected across instances.',
  },
  chained_access_token_binding: {
    authentication:
      'the immediate caller still presents only its own per-domain app credential; another product credential, a webhook secret, a user token, or a shared fallback is never accepted as caller authentication',
    verification:
      'the subject must be a UOA RS256 at+jwt with iss equal to UOA and aud exactly https://<authenticated caller config domain>; source_domain and azp must identify the same inbound source product domain',
    team: 'org and active are mandatory and internally consistent. UOA revalidates the inbound source-product mapping, then checks the stable user, source-domain role, ACTIVE organisation, and ACTIVE selected team under the ultimate signed origin at the tail of the act chain.',
    narrowing:
      'requested scope must be allowed by the immediate caller mapping and be a subset of the inbound token scope. The downstream expiry is capped to the remaining inbound lifetime.',
    reuse:
      'Unlike a source-signed JWT assertion, an audience-bound access-token subject is reusable until exp so concurrent multi-process calls do not turn a normal bearer token into a one-shot credential.',
  },
  errors: {
    TOKEN_EXCHANGE_SUBJECT_FORBIDDEN:
      '403 — public code; the subject cannot be exchanged now because of the person’s own current state: a moved credential epoch (`tv`), an unknown user, a lost source-domain role, or a selected organisation/team no longer available to them. Every reason shares this one code; ask the person to sign in again. The body is exactly {"error":"Request failed","code":"TOKEN_EXCHANGE_SUBJECT_FORBIDDEN"}',
    configuration:
      '403 with the generic body {"error":"Request failed"} and no code — the calling product’s own request or configuration was refused: no enabled delegation mapping for the product/resource/scope, scope widening, an assertion without team context where the product’s team policy requires one, or team context where the product supports none. These are decided before any subject lookup, so they are identical for every subject; treat them as an integration fault, not a sign-in problem.',
  },
  issued_access_token: {
    algorithm: 'RS256',
    lifetime: 'maximum 300 seconds; a chained result never outlives its inbound access token',
    jwks: 'GET /oauth/jwks.json',
    claims:
      'iss, aud, sub, email (advisory), source_domain, azp (immediate caller domain only), product, exact requested scope, jti, iat, exp; org and active are present together for a validated team and preserve the revalidated original tenancy. Chained tokens add an RFC 8693 act chain containing upstream source/product provenance.',
    forbidden_claims:
      'client_id and the 64-character domain-hash bearer credential are never copied into this token',
  },
  rate_limit:
    'Confidential exchange is isolated from the legacy 10/min/IP token bucket: 600/min per authenticated caller domain, plus 60/min per verified caller-domain user.',
  public_oauth_boundary:
    'The signing key publishes GET /oauth/jwks.json but does not enable public registration, authorize, login, or PKCE token routes. Those require MCP_OAUTH_PUBLIC_PROFILE_ENABLED=true.',
};

export const configVerificationEndpointDocumentation = {
  ...configValidationEndpointDocumentation,
  path: '/config/verify',
  description:
    'Non-production DEBUG_ENABLED-only debug endpoint that validates raw config JSON, a signed config JWT, or a config_url fetch target. It also accepts a jwks_url override for local setup debugging.',
  auth: 'Available only when DEBUG_ENABLED=true and NODE_ENV is not production; IP rate limited.',
  body: {
    ...configValidationEndpointDocumentation.body,
    jwks_url:
      'string (optional) — JWKS URL used to verify config_jwt or the JWT fetched from config_url. Defaults to CONFIG_JWKS_URL',
  },
};
