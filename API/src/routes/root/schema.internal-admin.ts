import { internalAdminDebugLoginEndpoints } from './schema.internal-admin-debug-login.js';
import { IDENTITY_AVATAR_URL_NOTE } from './schema.avatars.js';
import type { EndpointSchema } from './schema.js';
import { buildInternalAdminAppEndpoints } from './schema.internal-admin-apps.js';
import { buildInternalAdminConfidentialDelegationEndpoints } from './schema.internal-admin-delegations.js';
import { buildInternalAdminSignatureEndpoints } from './schema.internal-admin-signatures.js';
import { buildInternalAdminSuperuserEndpoints } from './schema.internal-admin-superusers.js';
import { adminUserCreationEndpoint, adminUserRenewalEndpoints } from './schema.internal-admin-user-creation.js';
const adminAuth = 'Authorization: Bearer <access_token>; admin tokens must be signed with ADMIN_ACCESS_TOKEN_SECRET, token role must be superuser, domain must match ADMIN_AUTH_DOMAIN, and DB-backed deployments require a SUPERUSER domain_roles row';
const keyedAuth =
  'Superuser JWT (see adminAuth) OR an Admin API key sent as `X-API-Key: <key>` or `Authorization: Bearer uoa_ak_…`. The key is minted once by a superuser in the Admin panel and is scoped to exactly these routes (list apps + write feature flags + write kill switches); it cannot reach any other /internal/admin route or mint/list/revoke keys. When an API-key credential is present it is authoritative — an invalid/expired/revoked key returns 401 and never falls back to the JWT.';
const listLimit = { limit: 'number (optional, max 200)' };
const authFailures = '401 when bearer token is missing/invalid; 403 when token is not an admin-domain superuser';
export const internalAdminEndpoints: EndpointSchema[] = [
  {
    method: 'PATCH', path: '/internal/admin/organisations/:orgId/teams/:teamId/nessie-inference',
    description: 'Allow or revoke shared Nessie inference for this team. Defaults to off.', auth: adminAuth,
    body: { allowed: 'boolean (required)' }, response: { 200: '{ allowed: boolean }' },
  },
  {
    method: 'PATCH', path: '/internal/admin/users/:userId/deeptest-nessie-inference',
    description: 'Set the exact user permission for DeepTest Nessie executor inference', auth: adminAuth,
    body: { allowed: 'boolean (required); strict body' }, response: { 200: '{ allowed: boolean }' },
    notes: 'Available on User detail > Security. Current platform-superuser epoch is rechecked in the write transaction; permission and audit commit together. Existing and new users default to false; no organisation, role or product setting grants this permission.',
  },
  ...internalAdminDebugLoginEndpoints,
  {
    method: 'POST',
    path: '/internal/admin/users/:userId/teams',
    description: 'Atomically add an existing user to a team, including organisation and default-team membership when needed',
    auth: adminAuth,
    body: { orgId: 'string (required)', teamId: 'string (required, belongs to orgId)', teamRole: 'member | admin (required)' },
    response: { 200: '{ ok: true, userId, orgId, teamId, teamRole }', '401/403': authFailures },
    notes: 'Uses standard UOA membership limits. Exact retries are idempotent; existing active roles are preserved. Removed memberships may be re-added without restoring old privileges or sessions; deactivated memberships and owner changes are refused. Memberships and operator audit records commit together.',
  },
  {
    method: 'GET',
    path: '/internal/admin/config',
    description: 'Serve the signed first-party Admin config JWT used by /admin/login',
    auth: 'Public, no-store. The returned JWT must verify through CONFIG_JWKS_URL and contain the admin domain, enabled_auth_methods limited to "google" and/or "email_password", allow_registration=false and 2fa_enabled=true. Admin itself never prompts for TOTP (two-factor is off for the Admin domain). An omitted 2fa_enabled defaults to true for Admin only. Explicit false is rejected.',
    response: { 200: 'Signed RS256 config JWT as text/plain' },
  },
  {
    method: 'POST',
    path: '/internal/admin/token',
    description:
      'Browser-safe Admin UI authorization-code exchange; consumes the code and creates tokens in one BYPASSRLS transaction, and returns an admin access token only',
    auth: 'Exact first-party config_url, service Origin and JSON POST; verified domain matches ADMIN_AUTH_DOMAIN; one-time authorization code with PKCE. Does not use domain-hash bearer auth and does not return refresh tokens.',
    body: {
      code: 'string (required)',
      redirect_url: 'string (required)',
      code_verifier: 'string (optional; required when the authorization code used PKCE)',
    },
    query: { config_url: 'string (required)' },
    response: { 200: '{ access_token, expires_in, token_type, admin_user?, pending_integration_requests_count? }; HttpOnly SameSite=Strict exact-bearer private session cookie' },
    notes: 'Two-factor is off for the Admin domain: code issuance needs no TOTP enrollment or code, and the returned access token carries twofa=false. Token exchange and every protected Admin route require an Admin-domain SUPERUSER role.',
  },
  {
    method: 'GET',
    path: '/internal/admin/session',
    description: 'Validate the current admin session access token',
    auth: adminAuth,
    response: {
      200: '{ ok: true, adminUser: { id, email, domain, role, avatarImageUrl }, pendingIntegrationRequestsCount? }',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'GET',
    path: '/internal/admin/dashboard',
    description: 'Admin dashboard aggregate data',
    auth: adminAuth,
    response: { 200: '{ stats, domains, organisations, users, logs, handshakeErrors, bans, apps, pendingIntegrationRequestsCount? }', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/domains',
    description: 'List domains and per-domain secret status known from the domain registry, roles, organisations, and logs',
    auth: adminAuth,
    query: listLimit,
    response: { 200: 'Admin domain summary array', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/domains',
    description: 'Register a domain and create its first domain client secret',
    auth: adminAuth,
    body: {
      domain: 'string (required)',
      label: 'string (optional)',
      client_secret: 'string (optional, min 32); omitted means the API generates one',
    },
    response: { 200: '{ domain, client_secret, client_hash, client_hash_prefix }', '401/403': authFailures },
  },
  {
    method: 'PUT',
    path: '/internal/admin/domains/:domain',
    description:
      'Update domain label, active/disabled status, 2FA policy, login access whitelist, or allowed redirect URLs',
    auth: adminAuth,
    body: {
      label: 'string (optional)',
      status: 'active | disabled (optional)',
      twoFaPolicy: 'off | optional | required (optional)',
      allowed_email_domains: 'string[] (optional, max 50)',
      allowed_emails: 'string[] (optional, max 200)',
      allowed_redirect_urls:
        'string[] (optional, max 50) — redirect targets (https any host, http loopback-only, or native custom-scheme deep links) unioned into the domain config redirect_urls allowlist; empty clears the additions',
    },
    response: { 200: 'Updated domain registry row', '401/403': authFailures },
  },
  {
    method: 'PATCH',
    path: '/internal/admin/domains/:domain',
    description: 'Partially update domain label, active/disabled status, 2FA policy, login access whitelist, or allowed redirect URLs',
    auth: adminAuth,
    body: {
      label: 'string (optional)',
      status: 'active | disabled (optional)',
      twoFaPolicy: 'off | optional | required (optional)',
      allowed_email_domains: 'string[] (optional, max 50)',
      allowed_emails: 'string[] (optional, max 200)',
      allowed_redirect_urls:
        'string[] (optional, max 50) — redirect targets unioned into the domain config redirect_urls allowlist; empty clears the additions',
    },
    response: { 200: 'Updated domain registry row', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/domains/:domain',
    description: 'Get one domain with its organisations, teams, and users for directory browsing',
    auth: adminAuth,
    response: {
      200: '{ domain, organisations, teams, users } or null — each users[] entry carries avatarSource and avatarImageUrl',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'POST',
    path: '/internal/admin/domains/:domain/rotate-secret',
    description:
      'Rotate the domain client secret. deliveryMode=email (default) mints a 24h one-time claim link and emails it to the partner; the previous secret keeps working until the claim is consumed. deliveryMode=reveal returns the freshly minted credentials once in the response for out-of-band delivery and skips email. Self-supplied or generated secrets are prefixed with `uoa_sec_` and the hashing rule is still `sha256(domain + client_secret)` — prefix is part of the hashed input.',
    auth: adminAuth,
    body: {
      client_secret:
        'string (optional, min 32); omit to let the API generate one. Generated secrets start with `uoa_sec_`.',
      deliveryMode:
        '"email" (default) or "reveal" — reveal returns credentials once and skips email',
    },
    response: {
      200: '{ domain, contact_email, delivery_mode, email_dispatched, hash_prefix, credentials? }. credentials = { domain, client_secret, client_hash, hash_prefix } is only present when delivery_mode=reveal and will never appear again.',
      '401/403': authFailures,
    },
  },
  {
    method: 'GET',
    path: '/internal/admin/domains/:domain/jwks',
    description: 'List signing JWKs registered for a domain (active and deactivated)',
    auth: adminAuth,
    response: {
      200: 'Array of { id, kid, fingerprint, active, created_at, deactivated_at, created_by_email }',
      '401/403': authFailures,
    },
  },
  {
    method: 'POST',
    path: '/internal/admin/domains/:domain/jwks',
    description:
      'Add a public RSA JWK to a registered domain. Validator enforces kty=RSA, required kid/n/e, and rejects any private members.',
    auth: adminAuth,
    body: { jwk: 'object (required) — public RSA JWK with kty, kid, n, e' },
    response: {
      200: 'Inserted { id, kid, fingerprint, active, created_at, deactivated_at, created_by_email }',
      '401/403': authFailures,
    },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/domains/:domain/jwks/:kid',
    description: 'Soft-deactivate a domain JWK by kid. Config JWTs signed with this kid will stop verifying.',
    auth: adminAuth,
    response: {
      200: 'Deactivated { id, kid, fingerprint, active, created_at, deactivated_at, created_by_email }',
      '401/403': authFailures,
    },
  },
  {
    method: 'GET',
    path: '/internal/admin/domains/:domain/email',
    description: 'Read per-domain email sending configuration, live SES status, and DNS records',
    auth: adminAuth,
    response: { 200: '{ config, liveStatus, dnsRecords, adminCredentialsConfigured }', '401/403': authFailures },
  },
  {
    method: 'PUT',
    path: '/internal/admin/domains/:domain/email',
    description: 'Create or update per-domain sender settings without calling SES',
    auth: adminAuth,
    body: {
      mailingDomain: 'string (required)',
      fromAddress: 'email (required; must end with @mailingDomain)',
      fromName: 'string (optional)',
      replyToDefault: 'email (optional)',
    },
    response: { 200: '{ config }', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/domains/:domain/email/register',
    description: 'Register the configured mailing domain with SES and return TXT/DKIM DNS records',
    auth: adminAuth,
    response: { 200: '{ verification, dkim }', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/domains/:domain/email/refresh',
    description: 'Refresh SES verification and DKIM status for the configured mailing domain',
    auth: adminAuth,
    response: { 200: '{ verification, dkim, config }', '401/403': authFailures },
  },
  {
    method: 'PATCH',
    path: '/internal/admin/domains/:domain/email/enabled',
    description: 'Enable or disable per-domain email sending; enabling requires SES verification and DKIM Success',
    auth: adminAuth,
    body: { enabled: 'boolean (required)' },
    response: { 200: '{ config }', '401/403': authFailures },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/domains/:domain/email',
    description: 'Delete local per-domain email config without removing the SES identity',
    auth: adminAuth,
    response: { 204: 'No content', '401/403': authFailures },
  },
  ...buildInternalAdminConfidentialDelegationEndpoints({ adminAuth, authFailures }),
  ...buildInternalAdminSignatureEndpoints({ adminAuth, authFailures }),
  ...buildInternalAdminSuperuserEndpoints({ adminAuth, authFailures }),
  {
    method: 'GET',
    path: '/internal/admin/integration-requests',
    description:
      'List auto-onboarding integration requests captured when unknown partner domains called /auth with jwks_url + contact_email in their config JWT.',
    auth: adminAuth,
    query: {
      status: 'PENDING | ACCEPTED | DECLINED (optional)',
      limit: 'number (optional, max 200)',
    },
    response: { 200: 'Array of integration request summary rows', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/integration-requests/:id',
    description: 'Get one integration request including public_jwk, config_summary, and pre_validation_result',
    auth: adminAuth,
    response: { 200: 'Integration request detail object or null', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/integration-requests/:id/accept',
    description:
      'Approve a pending integration request. Creates the ClientDomain, the first ClientDomainJwk, and a ClientDomainSecret in one transaction, then either emails a 24h one-time claim link to contact_email (deliveryMode=email) or returns the freshly minted credentials once in the response (deliveryMode=reveal).',
    auth: adminAuth,
    body: {
      label: 'string (optional) — friendly label stored on the created ClientDomain',
      clientSecret: 'string (optional, min 32) — omit to let the API generate one',
      deliveryMode: '"email" (default) or "reveal" — email dispatches a claim link; reveal returns credentials once and skips email',
    },
    response: {
      200: 'Integration request detail (status=ACCEPTED) plus { delivery_mode, email_dispatched, credentials? }. credentials = { domain, client_secret, client_hash, hash_prefix } is only present when delivery_mode=reveal and will never appear again.',
      '401/403': authFailures,
    },
  },
  {
    method: 'POST',
    path: '/internal/admin/integration-requests/:id/decline',
    description: 'Decline a pending integration request with a required internal reason. The partner is NOT emailed.',
    auth: adminAuth,
    body: { reason: 'string (required, max 1000) — internal audit reason' },
    response: { 200: 'Updated integration request detail (status=DECLINED)', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/integration-requests/:id/resend-claim',
    description:
      'Generate a fresh 24h claim token for an ACCEPTED request. Old token is revoked. deliveryMode=email (default) re-emails the claim link; deliveryMode=reveal returns the claim credentials once without sending an email.',
    auth: adminAuth,
    body: {
      deliveryMode: '"email" (default) or "reveal"',
    },
    response: {
      200: 'Integration request detail plus { delivery_mode, email_dispatched, credentials? }. credentials = { domain, client_secret, client_hash, hash_prefix } is only present when delivery_mode=reveal and will never appear again.',
      '401/403': authFailures,
    },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/integration-requests/:id',
    description:
      'Remove an integration request row. Any created ClientDomain is NOT deleted; this only clears the request record.',
    auth: adminAuth,
    response: { 200: '{ ok: true }', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/organisations',
    description: 'List organisations with teams, members, and pre-approval rows',
    auth: adminAuth,
    query: {
      ...listLimit,
      q: 'optional case-insensitive server-side search matching name, slug, domain, or owner email/name',
      domain: 'optional exact service domain filter',
    },
    response: {
      200: 'Admin organisation summary array — owner and each members[] entry carry avatarImageUrl',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'POST',
    path: '/internal/admin/organisations',
    description: 'Create an organisation for an existing owner user; also creates the default General team',
    auth: adminAuth,
    body: {
      name: 'string (required, max 100)',
      domain: 'string (required)',
      owner_email: 'email (required; must match an existing user)',
      allowed_email_domains: 'string[] (optional, max 50)',
      allowed_emails: 'string[] (optional, max 200)',
    },
    response: { 200: 'Created admin organisation object', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/organisations/:orgId',
    description: 'Get one organisation with teams, members, and pre-approval rows',
    auth: adminAuth,
    response: {
      200: 'Admin organisation object or null — owner and each members[] entry carry avatarImageUrl',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'PATCH',
    path: '/internal/admin/organisations/:orgId',
    description: 'Replace organisation login access whitelist lists and/or 2FA policy',
    auth: adminAuth,
    body: {
      allowed_email_domains: 'string[] (optional, max 50)',
      allowed_emails: 'string[] (optional, max 200)',
      twoFaPolicy: 'inherit | off | optional | required (optional)',
    },
    response: { 200: 'Updated admin organisation object or null', '401/403': authFailures },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/organisations/:orgId',
    description:
      'Legacy direct deletion is refused; use the platform-admin lifecycle preview, confirmation, and durable job workflow',
    auth: adminAuth,
    response: {
      409: 'Generic error envelope with code ENTITY_DELETION_WORKFLOW_REQUIRED',
      '401/403': authFailures,
    },
  },
  {
    method: 'GET',
    path: '/internal/admin/organisations/:orgId/teams/:teamId',
    description: 'Get one team with its parent organisation',
    auth: adminAuth,
    response: { 200: '{ org, team } or null', '401/403': authFailures },
  },
  {
    method: 'PATCH',
    path: '/internal/admin/organisations/:orgId/members/:userId',
    description: 'Update a non-owner organisation member role (member or admin)',
    auth: adminAuth,
    body: {
      role: 'member | admin (required)',
    },
    response: { 200: 'Updated admin organisation object or null', '401/403': authFailures },
  },
  {
    method: 'PATCH',
    path: '/internal/admin/organisations/:orgId/teams/:teamId',
    description: 'Update team name, description, and/or login access whitelist lists',
    auth: adminAuth,
    body: {
      name: 'string (optional, max 100)',
      description: 'string | null (optional, max 500)',
      allowed_email_domains: 'string[] (optional, max 50)',
      allowed_emails: 'string[] (optional, max 200)',
    },
    response: { 200: '{ org, team } or null with updated team fields', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/teams',
    description: 'List all teams with organisation context',
    auth: adminAuth,
    query: listLimit,
    response: {
      200: 'Admin team summary array; each entry carries avatarImageUrl (/internal/admin/teams/:teamId/avatar), fetchable with the same admin bearer — Docs/Auth/avatars.md §11',
      '401/403': authFailures,
    },
  },
  {
    method: 'GET',
    path: '/internal/admin/users',
    description: 'List users with domains and latest login metadata, or list verified account deletion requests oldest first',
    auth: adminAuth,
    query: {
      ...listLimit,
      deletionRequested: 'optional true to list only users with pending deletion requests',
      q: 'optional case-insensitive server-side search matching name, email, id, scoped domain, or domain roles',
      domain: 'optional exact service domain filter (matches domain roles or scoped user domain)',
      status: 'optional lifecycle status filter (active, expired, banned, disabled) applied before limit',
    },
    response: {
      200: 'Admin user summary array with avatarSource, avatarImageUrl and accountDeletionRequestedAt',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  adminUserCreationEndpoint(adminAuth, authFailures),
  ...adminUserRenewalEndpoints(adminAuth, authFailures),
  {
    method: 'GET',
    path: '/internal/admin/users/:userId',
    description: 'Get one user summary',
    auth: adminAuth,
    response: {
      200: 'Admin user summary object or null — carries avatarSource and avatarImageUrl',
      '401/403': authFailures,
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'POST',
    path: '/internal/admin/users/:userId/2fa/disable',
    description: 'Admin reset of a user 2FA enrollment; clears secret/counter, revokes refresh tokens, and writes AdminAuditLog',
    auth: adminAuth,
    response: { 200: 'Admin user summary object or null', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/logs',
    description: 'List latest successful login events across domains or for one exact user ID; not a complete paginated history',
    auth: adminAuth,
    query: { limit: 'number (optional, default 100, max 500)', userId: 'string (optional, exact UOA subject)' },
    response: { 200: 'Login log array including userId (nullable), occurredAt (ISO UTC), legacy ts display, and result=ok', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/handshake-errors',
    description: 'List sanitized app handshake and config JWT errors, including redacted request/response context for config fetch failures',
    auth: adminAuth,
    query: { limit: 'number (optional, max 500)' },
    response: { 200: 'Sanitized handshake error log array with requestJson, responseJson, jwtHeader, jwtPayload, and redactions', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/bans',
    description: 'List all admin bans grouped by type (emails, patterns, ips, users)',
    auth: adminAuth,
    response: { 200: '{ emails, patterns, ips, users } of { id, value, label, bannedAt, reason? }', '401/403': authFailures },
  },
  {
    method: 'POST',
    path: '/internal/admin/bans',
    description: 'Create a ban. Scope is client-domain by default; supply org_id for an organisation ban or team_id for a team ban (the org/team must belong to domain). A ban overrides any allow-list and is enforced at login and registration.',
    auth: adminAuth,
    body: {
      type: "string (required) — 'email' | 'pattern' | 'ip' | 'user'",
      value: 'string (required) — email, glob pattern (e.g. *@evil.com), IP or CIDR, or userId',
      domain: 'string (required) — client domain the ban is scoped to',
      'org_id?': 'string — organisation ban (must belong to domain)',
      'team_id?': 'string — team ban (must belong to domain); takes precedence over org_id',
      'reason?': 'string (max 500) — audit note',
    },
    response: { 200: '{ id, value, label, bannedAt, reason? }', '401/403': authFailures },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/bans/:id',
    description: 'Remove a ban by id',
    auth: adminAuth,
    response: { 200: '{ id }', '401/403': authFailures },
  },
  {
    method: 'GET',
    path: '/internal/admin/api-keys',
    description: 'List Admin API keys (no secret material). Each key controls feature flags and kill switches from a terminal/CI; minting and revoking is superuser-only.',
    auth: adminAuth,
    response: {
      200: 'Array of { id, name, key_prefix, last_used_at, expires_at, revoked_at, created_by_email, created_at }',
      '401/403': authFailures,
    },
  },
  {
    method: 'POST',
    path: '/internal/admin/api-keys',
    description:
      'Mint an Admin API key. The plaintext key (uoa_ak_…) is returned exactly once in the response and never shown again; only an HMAC digest is stored. The key can list apps and write feature flags + kill switches via X-API-Key auth — nothing else.',
    auth: adminAuth,
    body: {
      name: 'string (required, max 120)',
      expires_at: 'string (optional, ISO-8601 datetime; null or omitted means the key never expires)',
    },
    response: {
      201: '{ id, name, key_prefix, last_used_at, expires_at, revoked_at, created_by_email, created_at, key } — key is the one-time plaintext secret',
      '401/403': authFailures,
    },
  },
  {
    method: 'DELETE',
    path: '/internal/admin/api-keys/:id',
    description: 'Revoke an Admin API key by id. The key stops authenticating immediately (sets revoked_at).',
    auth: adminAuth,
    response: { 204: 'No content', '401/403': authFailures },
  },
  ...buildInternalAdminAppEndpoints({ adminAuth, keyedAuth, authFailures }),
];
