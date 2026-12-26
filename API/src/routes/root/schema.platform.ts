import { IDENTITY_AVATAR_URL_NOTE } from './schema.avatars.js';
import type { EndpointSchema } from './schema.js';

export const baseEndpoints: EndpointSchema[] = [
  { method: 'GET', path: '/', description: 'Holding page linking to Admin, /llm, and /api' },
  { method: 'GET', path: '/api', description: 'API information and full endpoint schema' },
  {
    method: 'GET',
    path: '/llm',
    description: 'Markdown integration guide for LLMs and humans; links /api for JSON schema',
  },
  {
    method: 'GET',
    path: '/.well-known/jwks.json',
    description: 'Public JWKS used to verify RS256 config JWT signatures',
    auth: 'public',
    response: {
      keys: 'array — public RSA JWKs only; private key members are rejected at boot-time use',
    },
  },
  { method: 'GET', path: '/health', description: 'Health check' },
  {
    method: 'GET',
    path: '/admin/*',
    description: 'First-party UOA Admin CSR app served from the API origin',
    response: { 200: 'Admin HTML shell or static asset' },
  },
];

export const domainEndpoints: EndpointSchema[] = [
  {
    method: 'GET', path: '/domain/teams/:id/nessie-inference',
    description: 'Read the live team permission and generation for shared Nessie inference.',
    auth: 'Nessie product domain hash bearer token',
    query: { domain: 'string (required)', org_id: 'string (required)' },
    response: { allowed: 'boolean', grant: 'uuid or null' },
    notes: 'Private, no-store. Never cache positive results. Both parties still require live team membership.',
  },
  {
    method: 'GET',
    path: '/domain/teams/resolve',
    description:
      'Resolve a tenant hostname to ids. Hostnames are <team.slug>.<organisation.slug>.<product base domain>, so both labels are required: a team slug is unique only within its organisation and never identifies a tenant on its own.',
    auth: 'domain hash bearer token',
    query: {
      domain: 'string (required)',
      org: 'string (required) — the organisation slug, i.e. the tenant label',
      team: 'string (required) — the team slug, read relative to that organisation',
    },
    response: {
      org_id: 'string',
      org_name: 'string',
      org_slug: 'string',
      team_id: 'string',
      team_name: 'string',
      team_slug: 'string',
    },
    notes:
      'Domain-hash rather than /org/* deliberately: a product resolves a hostname before anyone has an active team, so there is no session to assert a subject from. Resolution uses the server-owned product team policy: ordinary clients stay domain-scoped; recognized products resolve active organisations across domains. Ambiguous labels return 404 in both forward and id-to-address reads. It grants no membership or session. An unknown organisation and a known organisation with an unknown team both answer the generic 404, so a tenant\'s team list is not readable from outside it.',
  },
  {
    method: 'GET',
    path: '/domain/organisations/resolve',
    description:
      "Resolve a tenant's own hostname label to its organisation, with the name and icon a branded landing page needs.",
    auth: 'domain hash bearer token',
    query: {
      domain: 'string (required)',
      org: 'string (required) — the organisation slug, i.e. the tenant label',
    },
    response: {
      org_id: 'string',
      org_name: 'string',
      org_slug: 'string',
      org_icon_url: 'string | null — the organisation mark, null when unset',
    },
    notes:
      'The organisation ONLY. Its teams are deliberately not listed: the label is guessable, and a product must not turn a guessable hostname into a directory of a customer\'s internal structure. Show a person the teams they belong to from their own membership, after they authenticate. Resolving still discloses that an organisation of this name exists on this domain, which is inherent in giving a tenant a public address.',
  },
  {
    method: 'GET',
    path: '/domain/organisations/:id/address',
    description:
      "An organisation's own hostname label, from its id — the inverse of /domain/organisations/resolve.",
    auth: 'domain hash bearer token',
    query: { domain: 'string (required)' },
    response: {
      org_id: 'string',
      org_name: 'string',
      org_slug: 'string',
      org_icon_url: 'string | null',
    },
    notes:
      'A product stores UOA ids and no slug of its own, because the slug belongs to UOA — so without this a product can route a hostname it was handed but cannot build one. Uses the same registered product namespace as forward resolution and refuses a label that would resolve to another organisation.',
  },
  {
    method: 'GET',
    path: '/domain/teams/:id/address',
    description:
      "Both labels of a team's address, from the team's id: the team slug and its organisation's.",
    auth: 'domain hash bearer token',
    query: { domain: 'string (required)' },
    response: {
      team_id: 'string',
      team_name: 'string',
      team_slug: 'string',
      org_id: 'string',
      org_name: 'string',
      org_slug: 'string',
    },
    notes:
      'Returns the pair in one read because a team hostname is <team.slug>.<organisation.slug>.<base domain> and a caller holds neither label — a picker that moves the address bar would otherwise make a request per row. Team ids are globally unique, so the read is confined by an organisation-domain predicate rather than by the id alone.',
  },
  {
    method: 'GET',
    path: '/domain/slug-available',
    description:
      'Whether a slug may be taken. Organisation address occupancy is global across founding domains; team labels are scoped to their organisation. This advisory check returns a reason; the database enforces concurrent claims.',
    auth: 'domain hash bearer token',
    query: {
      domain: 'string (required)',
      slug: 'string (required)',
      scope: '"organisation" | "team" (required)',
      org_id: 'string (required when scope=team) — availability is per organisation, never global',
      reserved:
        'string (optional) — comma-separated product hostnames to reserve on top of the base list',
    },
    response: {
      available: 'boolean',
      slug: 'string — the normalised label, present when available',
      reason:
        '"taken" | "too_short" | "too_long" | "charset" | "double_hyphen" | "all_digits" | "reserved" — present when unavailable',
    },
    notes:
      'Team scope is bounded by org_id so the check cannot be used to enumerate another customer\'s team names. An invalid label is answered without touching the database.',
  },
  {
    method: 'GET',
    path: '/domain/users',
    description: 'List users for a domain or resolve one exact UOA subject in that domain',
    auth: 'domain hash bearer token',
    query: {
      domain: 'string (required)',
      limit: 'number (optional)',
      user_id: 'string (optional): exact subject filter; domain visibility still required',
    },
    response: {
      'users[].avatar_url':
        'string | null — the external provider avatar URL, overwritten on every social login (unchanged)',
      'users[].avatar_source':
        '"uploaded" | "provider" | "generated" — which source GET /domain/users/:userId/avatar would serve from',
      'users[].avatar_image_url':
        'string — absolute URL that always resolves to this user\'s avatar image, fetchable with the same domain hash bearer',
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'GET',
    path: '/domain/logs',
    description: 'Login logs for a domain',
    auth: 'domain hash bearer token',
    query: {
      domain: 'string (required)',
      limit: 'number (optional)',
    },
    response: {
      'logs[].avatar_image_url':
        "string | null — the logged-in user's avatar image URL, fetchable with the same domain hash bearer; null on rows with no user_id",
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
  {
    method: 'GET',
    path: '/domain/debug',
    description: 'Debug info (requires debug_enabled in config)',
    auth: 'domain hash bearer token',
    query: { domain: 'string (required)' },
    response: {
      'superuser.avatar_image_url':
        "string — the calling superuser's avatar image URL, fetchable with the same domain hash bearer",
      client_id:
        "string — the ClientDomain record id (a cuid), stable across client-secret rotation; this is the same non-secret identifier carried as the client_id claim in access tokens and is NOT the domain-hash bearer credential",
    },
    notes: IDENTITY_AVATAR_URL_NOTE,
  },
];

export const appEndpoints: EndpointSchema[] = [
  {
    method: 'POST', path: '/apps/v1/deeptest/nessie-inference-access',
    description: 'Read the current operator-controlled permission to use Nessie executor inference in DeepTest',
    auth: 'DeepTest customer_lifecycle X-UOA-App-Key and an at-most-60-second credential-bound RS256 X-UOA-Actor with exact endpoint audience; no legacy audience',
    body: { product: 'deeptest', organisation_id: 'exact active UOA organisation',
      team_id: 'exact active UOA team in that organisation', user_id: 'exact actor subject' },
    response: { 200: '{ allowed: boolean }', '401/403': 'Generic refusal for invalid or stale authority' },
    notes: 'Default deny. Rechecks the live user credential epoch, lifecycle, membership and product key. Private/no-store; consumers must call before every inference dispatch and never positively cache the verdict. This permission grants neither source access nor provider consent.',
  },
  {
    method: 'GET',
    path: '/apps/startup',
    description:
      'Server-facing startup payload combining kill switch state and resolved feature flags',
    auth: 'signed RS256 config JWT fetched from config_url; optional X-UOA-Access-Token for the same domain required to activate userId/teamId targeting (otherwise defaults are returned)',
    query: {
      config_url: 'string (required) — HTTPS URL to fetch signed config JWT',
      appIdentifier: 'string (required) — registered app identifier, e.g. com.acme.ios',
      platform: 'string (required) — ios | android | web | macos | windows | other',
      versionName: 'string (optional) — semantic/display version',
      versionCode: 'string (optional) — Android numeric version code',
      buildNumber: 'string (optional) — iOS/macOS build number',
      userId: 'string (optional) — applied only when a verified X-UOA-Access-Token for this domain has sub === userId; otherwise anonymous defaults are returned',
      teamId: 'string (optional) — applied only with a verified X-UOA-Access-Token for this domain',
    },
    response: {
      killSwitch: 'object|null — matched kill-switch entry, or null when clear',
      flags: 'object — all resolved feature flags for the app as key:boolean',
      cacheTtl: 'number — seconds the caller may cache the response',
      serverTime: 'string — ISO timestamp',
      activatesIn: 'number (optional) — seconds until a pending kill switch activates',
    },
  },
  {
    method: 'GET',
    path: '/apps/:appId/flags',
    description:
      'Backend-only real-time feature flags for one active App, UOA user subject, and optional exact active team. Wrong/inactive app, domain, membership, or disabled flag service returns an empty map without enumeration.',
    auth: 'Authorization: Bearer SHA256(normalized config domain + full per-domain client secret)',
    query: {
      domain:
        'string (required) — exact config domain registered on the App; for DeepWater this is api.deepwater.live',
      userId: 'string (required) — stable UOA access-token sub / User.id',
      teamId: 'string (optional) — exact UOA Team.id; callers with an active team should supply it',
    },
    response: {
      200: 'flat object of resolved flag keys to booleans; Cache-Control: private, no-store',
      401: 'missing, invalid, inactive, or wrong-domain backend credential',
    },
  },
];

export const emailEndpoints: EndpointSchema[] = [
  {
    method: 'POST',
    path: '/email/send',
    description: 'Send a per-domain transactional email through UOA-managed email infrastructure',
    auth: 'Authorization: Bearer SHA256(normalized domain + full per-domain client secret) AND X-UOA-Config-JWT header containing a signed RS256 client config JWT for the same domain',
    body: {
      to: 'email address (required)',
      subject: 'string (required)',
      text: 'string (required)',
      html: 'string (optional)',
      reply_to: 'email address (optional; overrides the configured default reply-to)',
    },
    response: {
      202: '{ ok: true }',
      '401/403':
        'generic error for missing/invalid domain-hash bearer, invalid config JWT, or unconfigured/unverified domain email',
    },
  },
];
