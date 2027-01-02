// Website client_binding is documented alongside client_id in the token claims table.
// Org-manager-only finances and own-team read-only authority profiles are published by schema.billing-organisation, schema.billing-modes and /llm.
// Directory webhook consumption and exact-team avatar reads are documented in /llm and schema.ts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';

import { registerConfigValidateRoute } from './config-validate.js';
import { registerConfigVerifyRoute } from './config-verify.js';
import { registerLlmRoute } from './llm.js';
// Email-link approval continues only the original cookie-bound registration.
// Admin schema includes exact-user activity filters and canonical invitation history states.
import { readAdminIndexAssetUrls } from '../../services/admin-ui.service.js';
import { renderRootHoldingPage } from '../../services/root-page.service.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let version = 'unknown';
try {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../../package.json'), 'utf-8')) as {
    version: string;
  };
  version = pkg.version;
} catch {
  // Fallback if package.json is not co-located (e.g. Docker image without it).
}

let cachedApiPayload: Promise<{ body: Buffer; etag: string }> | undefined;

function getApiPayload(): Promise<{ body: Buffer; etag: string }> {
  cachedApiPayload ??= buildApiPayloadJson().then((json) => {
    const body = Buffer.from(json, 'utf-8');
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
    return { body, etag };
  });
  return cachedApiPayload;
}

async function buildApiPayloadJson(): Promise<string> {
  const [
    { machineCapabilities },
    { lifecycleDocumentation },
    {
      accessTokenDocumentation,
      confidentialTokenExchangeDocumentation,
      configJwtDocumentation,
      configValidationEndpointDocumentation,
      configVerificationEndpointDocumentation,
      teamSessionDocumentation,
      teamSwitchDocumentation,
    },
    { endpoints },
    { jobComputeContinuationEndpoint },
    { publicTeamLookupEndpoint },
    { registrationVerificationDocumentation },
  ] = await Promise.all([
    import('../../services/machine-contract.js'),
    import('./schema.lifecycle.js'),
    import('./config-docs.js'),
    import('./schema.js'),
    import('./schema.job-compute-continuation.js'),
    import('./schema.public-team-lookup.js'),
    import('./schema.registration.js'),
  ]);
  return JSON.stringify({
      name: 'UnlikeOtherAuthenticator',
      description:
        'Centralized OAuth and authentication service used by multiple products, including one-time first-hop assertions, audience-bound chained confidential exchange, paged organisation membership rosters, and consented Nessie team avatar uploads.',
      version,
      auth_rate_limits: {
        status: 429,
        retry_after: 'Retry-After gives whole seconds until the current limit resets. Do not retry automatically.',
        recovery: 'A generic acknowledgement does not confirm mailbox registration or delivery.',
      },
      machine_enrollment: machineCapabilities,
      nessie_usage_admission: {
        failure: '402 NESSIE_PREPAID_SETUP_REQUIRED',
        requirement: 'Regular paid default and prepaid funded reservation; free usage requires an explicit organisation/team assignment. Applies to new dispatch and replay; settlement remains available.',
      },
      repository: 'https://github.com/UnlikeOtherAI/UnlikeOtherAuthenticator',
      home: '/',
      docs: '/llm',
      api: '/api',
      team_redirect: { config: 'login_flow.team_redirect', description: 'Optional { redirect_url, template }: a sign-in that asks for that registered redirect URL and finishes inside a team receives its code at the team address the template names, a direct organisation subdomain of the registered host. The token exchange presents the address the code arrived at. No membership or access is granted.' },
      app_team_sign_in: { config: 'login_flow.team_interface', description: 'Optional family or work. Requires auto team selection and a single signed callback. The Authenticator filters teams and invitations and offers matching first-team creation when enabled.' },
      organization_sign_in: { config: 'login_flow.organization_id', description: 'Optional exact UOA organization for hosted sign-in choices and completion; no membership grant. Omit for all eligible organizations.' },
      browser_team_reauthorization: { entry: '/auth', hint: 'team_hint', preference_cookie: 'uoa_social_preference',
        description: 'A signed host-only non-authentication provider preference may skip choices for a new S256 browser team entry. It is consumed before the existing real provider flow and renewed only after completed social authorization. No prompt, native, enterprise, invitation, management or continuation request auto-launches. Original proof and refresh admission are unchanged.' },
      x_social_login: { entry: '/auth/social/x', callback: '/auth/callback/x',
        scopes: 'tweet.read users.read users.email',
        browser_binding: 'Short provider state is bound to a signed one-use HttpOnly browser cookie containing the signed UOA state and S256 verifier. Only X confirmed_email is accepted.' },
      registration_verification: registrationVerificationDocumentation,
      personal_telephone: { profile: '/apps/v1/nessie/phone-profile/read', lookup: '/apps/v1/nessie/phone-profile/lookup',
        call_proof: '/apps/v1/nessie/phone-profile/call-proof/start',
        sms_admission: '/apps/v1/nessie/phone-profile/sms-admission',
        personal_owner_membership: 'optional owner_subject in service assertion; exact-team ownerActive or owner_inactive',
        prepaid_delivery: '/apps/v1/nessie/phone-profile/call-proof/reserve', caller_id_authentication: false },
      settings_events: { path: '/oauth/me/settings/:namespace/:key/events', transport: 'WebSocket', scope: 'settings.read', protocol_version: 1, recovery: 'snapshot on reconnect; version-fenced splice or replace deltas' },
      account_deletion: { product_form: '/auth/delete-account?product=<policy-id>', product_confirmation: '/auth/delete-account/submit-product', rejoin: '/auth/delete-account?product=<policy-id>&action=rejoin', participation: '/domain/product-participation', product_jobs: '/domain/product-erasure-jobs', form: '/auth/delete-account', start: '/auth/delete-account/start', confirm: '/auth/delete-account/confirm',
        authority: 'browser-bound mailbox proof and enrolled TOTP; queues a global account request for administrator review' },
      native_apps: { admin: '/admin/apps', registration: '/oauth/register', public_identifier: 'app_id', client_secret_required: false },
      enterprise_sso: { version: 1, settings: '/auth/organisation-access',
        entry: '/sso/:connectionId/start', domain_discovery: false,
        fresh_independent_proof: 'New completed independent authorization issues original confidential proof before minimum-floor enrollment; legacy refresh never fabricates proof. Explicit encrypted custody is required; SSO/recovery activation gates remain.',
        proof_bound_team_switch: 'Validate original source and current target policy, then return non-consuming 403 INTERACTION_REQUIRED before rotation. Normal target-bound authorization creates a separate exact-target family/proof; original holders and deadlines remain unchanged.',
        status: '/org/organisations/:orgId/sso/status', assurance: '/org/assurance/validate', assurance_scope: 'exact original organisation/team or null-scope independent proof',
        revocations: '/domain/revocations', activation: 'Fail closed until authority, provenance, consumer and protocol readiness pass; enforcement also requires two independent custodians and a completed recovery drill.' },
      nessie_team_inference: { check: '/domain/teams/:id/nessie-inference',
        admin: '/internal/admin/organisations/:orgId/teams/:teamId/nessie-inference',
        default_allowed: false, positive_cache_allowed: false },
      deeptest_nessie_inference: { check: '/apps/v1/deeptest/nessie-inference-access',
        admin: '/internal/admin/users/:userId/deeptest-nessie-inference',
        default_allowed: false, positive_cache_allowed: false },
      embedded_kelpie: { issue: '/org/me/kelpie/session', account: '/embedded/kelpie/me', validate: '/embedded/kelpie/connect/validate', ttl_seconds: 120, original_proof_required: true },
      kelpie_connect: { issue: '/oauth/kelpie/connect', validate: '/oauth/kelpie/connect/validate', scope: 'kelpie.connect', app_id: 'com.unlikeotherai.kelpie', ticket_ttl_seconds: 120, configuration: 'KELPIE_CONNECT_RESOURCE; exact HTTPS /api/kelpie/connect gateway, absent disables' },
      kelpie_pair: { issue: '/oauth/kelpie/pair', validate: '/oauth/kelpie/pair/validate', scope: 'kelpie.connect', receiver_scope: 'profile', ticket_ttl_seconds: 120, same_subject_required: true },
      admin_onboarding: {
        authority: 'Current MFA-verified platform SUPERUSER. Private, no-store.',
        search: 'POST /internal/admin/onboarding/search {kind: organisation|team|service|owner, term, orgId? (team), domain? (owner)} returns {total, items}.',
        review: 'POST /internal/admin/onboarding/review {organisation: {id} or {name, domain, ownerId}, team: {id}, {default:true} for a new organisation or {name, description?}, people: [{email, role: member|admin, orgRole?: member|admin}]} returns rows and revision. Maximum 200 unique addresses.',
        apply: 'POST /internal/admin/onboarding/apply {draft, revision, requestId: UUID, confirmAdmins: boolean} returns {target, failed}. Recheck before changing roles, adding members or replacing invitations. No public registration.',
        status: 'POST /internal/admin/onboarding/status {requestId} returns {committed, target} for the same operator. Delivery is separate from commit.',
      },
      admin_team_membership: 'POST /internal/admin/users/:userId/teams atomically adds an existing user to the selected organisation/team through the admin superuser boundary; PATCH /internal/admin/organisations/:orgId/members/:userId updates an active member organisation role between member and admin (validated against the service org_roles); see endpoints for request and lifecycle rules.',
      admin_password_login: 'POST /auth/login, /auth/reset-password/request and /2fa/reset/request select the unique Admin-domain SUPERUSER for the email only with the verified first-party Admin password config. Mandatory TOTP and live role checks still apply.',
      admin_user_creation: 'POST /internal/admin/users creates a global email/password identity with optional accountExpiresAt. Expiry blocks new UOA sign-ins and token/refresh use; the password is never returned. Expired users verify email through POST /auth/account-renewal/start and /request; superusers review it on Admin Users > Security.',
      ledger_runtime_keys: 'Admin Billing > selected product > Ledger runtime keys; existing platform-superuser metadata/issue/revoke API, one-time plaintext only, no installation or bootstrap authority.',
      sms_pricing: 'UOA owns final mobile-number and SMS quotes at /billing/v1/sms/quotes and /verify. Provider configuration and accepted dated currency policy are required; customer payloads contain final prices only.',
      sms_policy_operators: 'Admin Billing > SMS policies provides fixed-source ECB refresh/XML import, dimensional route evidence review and immutable acceptance. Current platform SUPERUSER only; five-minute operator/epoch-bound previews, private/no-store. SMS runtime credentials are issued under the selected product App keys with purpose sms_runtime.',
      config_jwt: configJwtDocumentation,
      website_service_identity: 'Separate subfolder services use config.domain=hostname/mount-path (no trailing slash). Register each complete identity independently; credentials, signing keys, roles, allowlists and organisation origin scope never inherit from its parent hostname.',
      access_token: accessTokenDocumentation,
      team_switch: teamSwitchDocumentation,
      team_session: teamSessionDocumentation,
      confidential_token_exchange: confidentialTokenExchangeDocumentation,
      config_validation: configValidationEndpointDocumentation,
      config_verification: configVerificationEndpointDocumentation,
      endpoints: [...endpoints, jobComputeContinuationEndpoint, publicTeamLookupEndpoint],
      browser_billing: 'Server-only BROWSER_RUNTIME reserves and settles original-payer browser minutes at provider cost plus 10%; Nessie absorbs the fixed provider subscription. Platform superusers manage dated policies in Billing > Nessie > Cloud browsers. See /api endpoint schemas and /llm.',
      tariff_retirement: 'Tariff versions are never deleted. POST /internal/admin/billing/services/:serviceId/tariffs/:tariffId/retire and /restore (platform SUPERUSER) soft-retire one; serialised tariffs carry retired_at and retire_blocked_by, assignments effective_from_month and exact effective_at for immediate Admin changes. A retired version answers 409 BILLING_TARIFF_RETIRED for new business and still resolves for past months.',
      customer_invoices: 'Actual prepaid payment and monthly service charge invoices use the /billing/v1/invoices/* endpoints; their canonical JSON Schema and examples are at /schemas/billing-customer-invoices-v1.json.',
      // Includes explicit TEAM-only deletion and preserved empty-org recovery authority.
      lifecycle: lifecycleDocumentation,
      tenant_addresses: 'Hostname and id-to-address reads use the server-owned product team policy. Recognized products resolve unique active organisation labels across founding domains; ordinary clients remain domain-scoped. Ambiguous labels have no address. Resolution never grants access.',
      organisation_address_admission: 'New and changed organisation labels are globally unique across founding domains, enforced atomically in UOA. Existing ambiguous labels stay blocked without changing their owners. Availability reveals occupancy only; it grants no access.',
      debug_login: {
        issue: { method: 'POST', path: '/auth/debug-login/issue', auth: 'domain bearer plus source refresh_token',
          body: { refresh_token: 'string', previous_token: 'optional one-use token to invalidate' },
          response: { token: 'opaque one-use code', expires_in: 'positive seconds, at most 1800 and capped by source family and original proof expiry' } },
        redeem: { method: 'POST', path: '/auth/debug-login/redeem', auth: 'domain bearer',
          body: { token: 'opaque one-use code' },
          response: 'Independent access and refresh token pair; proof-bearing sessions include confidential assurance_ref and absolute assurance_expires_at, as on /auth/token'  },
        binding: 'Exact verified config_url, domain, client, source refresh family, credential epoch and selected team. Supported Nessie theme variants of the signed config URL are presentation-only; other query parameters retain their identity. Tokens travel only in POST bodies.',
      },
      admin_debug_login: {
        session_lifetime: 'Admin authorization-code exchange and debug redemption cap the refresh family to the short access lifetime, at JWT second precision, before issuing original or inherited proof. Cookie storage never changes that immutable deadline.',
        issue: { method: 'POST', path: '/internal/admin/debug-login/issue', auth: 'current admin bearer and exact bearer-bound HttpOnly source cookie; same-origin JSON POST',
          query: { config_url: 'exact first-party /internal/admin/config URL' }, body: { previous_token: 'optional previous code' },
          response: { url: 'canonical /admin/login URL', token: 'one-use code', expires_in: 'seconds, capped by source lifetime' } },
        redeem: { method: 'POST', path: '/internal/admin/debug-login/redeem', auth: 'one-use admin code; same-origin JSON POST',
          query: { config_url: 'exact first-party admin config URL' }, body: { token: 'one-use code' },
          response: { access_token: 'new short-lived admin bearer', expires_in: 'seconds', token_type: 'Bearer' } },
        logout: { method: 'POST', path: '/internal/admin/logout', auth: 'admin bearer; exact same-origin JSON POST',
          query: { config_url: 'exact first-party admin config URL' }, body: {}, response: { ok: true } },
        binding: 'Current ACTIVE canonical identity, SUPERUSER admin-domain role, credential epoch, exact config and source family. A new private cookie is set for the independent recipient family; refresh tokens never appear in JSON.',
      },
      product_api_concurrency:
        'Product data APIs â€” /org/*, /domain/*, /settings/*, /internal/org/*, /avatar/*, /email/* â€” share a small per-instance concurrency cap so sign-in always keeps database connections. An excess request waits briefly in FIFO order, then answers 503 with Retry-After: 1 and code PRODUCT_API_BUSY (the request had no effect). Retry after the delay with backoff and never fan out one UOA call per end-user request: resolve /org/me and settings once per session and cache them. Every answer carries Server-Timing: queue;dur=<ms> (the wait for a slot) and total;dur=<ms>. /auth/* (including /auth/token), /oauth/*, /2fa/*, /integrations/*, /internal/admin/*, /billing/* and discovery are never limited.',
      organisation_financial_history: 'Explicit financial_scope organisation on cycles/invoices reads spans products and teams, remains manager-only, and uses exactly one named account/mode. Preserve source download bodies and opaque scoped cursors. Unknown mode binding returns reconciliation; no historical records move.',
      billing_provider_unavailable:
        'Billing calls that cannot resolve the configured payment-provider account return 503 BILLING_PAYMENT_PROVIDER_UNAVAILABLE. Retain the user session, report billing temporarily unavailable and retry reads with backoff. Do not interpret this as zero credits, insufficient funds or permission to start paid work. Payment mutations retain their existing idempotency and reconciliation requirements.',
      org_me_subject_assertion:
          'GET /org/me accepts either a UOA access token or a one-minute product-signed subject assertion and returns freshly resolved org roles, never product capability verdicts. Temporary source-JWKS DNS EAI_AGAIN returns 503 INTEGRATION_JWKS_UNAVAILABLE before identity admission; retain the session and retry with backoff.',
      team_invitation_management:
        'Team invitation history, detail and resend require current members.manage for the exact target team with a user credential; credential-free backend mode requires explicit opt-in and origin-domain isolation.',
    });
}

export function registerRootRoute(app: FastifyInstance): void {
  registerLlmRoute(app);
  registerConfigValidateRoute(app);
  registerConfigVerifyRoute(app);

  app.get('/', async (_request, reply) => {
    const assets = await readAdminIndexAssetUrls();
    reply.header('Cache-Control', 'no-store, no-cache');
    reply.header('Pragma', 'no-cache');
    reply.type('text/html; charset=utf-8').send(renderRootHoldingPage(assets));
  });

  app.get('/api', async (request, reply) => {
    const { body, etag } = await getApiPayload();
    reply.header('ETag', etag);
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(etag)) {
      reply.status(304).send();
      return;
    }
    reply.type('application/json; charset=utf-8').send(body);
  });
}
