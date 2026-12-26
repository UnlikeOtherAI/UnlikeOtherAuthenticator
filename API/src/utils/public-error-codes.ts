import type { FastifyRequest } from 'fastify';

// Exact paths from BILLING_BROWSER_PATHS in @unlikeotherai/billing-statement-protocol.
// Kept inline so core error handling never eagerly loads the full billing protocol
// OpenAPI/schema/fixture barrel at startup (verified by unit test against BILLING_BROWSER_PATHS).
export const BROWSER_BILLING_PUBLIC_PATHS = [
  '/billing/v1/browser/tariff',
  '/billing/v1/browser/reservations',
  '/billing/v1/browser/reservations/read',
  '/billing/v1/browser/reservations/claim',
  '/billing/v1/browser/reservations/receipt',
  '/billing/v1/browser/reservations/release',
] as const;

// The only internal error codes that survive the production generic-body
// squash (`buildPublicErrorBody` / the error handler's debug gate). Everything
// else answers with the generic public error body so refusals cannot become an
// enumeration oracle. Add a code here only when a caller must branch on it and
// the code reveals nothing the caller is not already entitled to know.
export const PRODUCTION_PUBLIC_ERROR_CODES = new Set([
  'MACHINE_AUTHORITY_UNAVAILABLE',
  'MACHINE_REQUEST_CONFLICT',
  'MACHINE_REQUEST_EXPIRED',
  'MACHINE_CHALLENGE_EXPIRED',
  'MACHINE_OPERATION_SUPERSEDED',
  'MACHINE_RECOVERY_REQUIRED',
  'MACHINE_RECOVERY_PENDING',
  'MACHINE_NEW_GRANT_REQUIRED',
  'MACHINE_CURSOR_EXPIRED',
  'MACHINE_CONSUMER_REQUIRED',
  'MACHINE_PRODUCT_UNAVAILABLE',
  'MACHINE_LINEAGE_INVALID',
  // Authenticated billing display bindings require a new deliberate action, never a new login.
  'BILLING_CONTEXT_REQUIRED',
  'BILLING_CONTEXT_STALE',
  // Authenticated platform-admin step-up requirements (>5 min session) on sensitive billing actions.
  // Emitted only after requireAdminSuperuser succeeds so Admin can prompt for fresh auth without
  // mistakenly signing out a still-valid admin session.
  'BILLING_CREDIT_GRANT_FRESH_SESSION_REQUIRED',
  'PAID_EXCEPTION_FRESH_SESSION_REQUIRED',
  // Exact financial-manager invoice LIST needs a read-only recovery state, not an empty list.
  'BILLING_ADDON_HISTORY_RECONCILIATION_REQUIRED',
  'BILLING_ORGANISATION_OVERVIEW_REQUIRED',
  // Current exact actor authority/profile outcomes; no directory or financial data.
  'BILLING_MANAGER_REQUIRED',
  'BILLING_TEAM_ACCESS_REQUIRED',
  'BILLING_AUTHORITY_PROTOCOL_UNSUPPORTED',
  'BILLING_CONTEXT_INVALID',
  'BILLING_TEAM_MODE_CHANGED',
  'BILLING_TEAM_MODE_BLOCKED',
  'BILLING_HISTORICAL_WORK_PENDING',
  'BILLING_ORGANISATION_MODES_MIXED',
  // Returned only after the current password was verified under the user lock.
  'ACCOUNT_EXPIRED',
  // These owner-session outcomes reveal no membership directory or upstream identity.
  'SSO_MANAGEMENT_REAUTH_REQUIRED',
  'SSO_MANAGEMENT_ACCESS_WITHDRAWN',
  'SSO_REVISION_CONFLICT',
  'SSO_ACTIVATION_NOT_READY',
  'SSO_RECOVERY_NOT_READY',
  'SSO_IDENTITY_MIGRATION_REQUIRED',
  'PASSWORD_POLICY_VIOLATION',
  'MISSING_PASSWORD',
  'INVALID_TOKEN',
  'INVALID_TOKEN_TYPE',
  'INVALID_TOKEN_CONFIG_URL',
  'INVALID_TOKEN_USER',
  'TOKEN_EXPIRED',
  'TOKEN_ALREADY_USED',
  'TEAM_NOT_AVAILABLE',
  'INTERACTION_REQUIRED',
  'TEAM_SWITCH_CONFLICT',
  'KYC_REQUIRED',
  'KYC_PROVIDER_NOT_CONFIGURED',
  'KYC_RETURN_URL_INVALID',
  'CONTRACT_NOT_FOUND',
  'CONTRACT_VERSION_MISMATCH',
  'CONTRACT_ALREADY_SIGNED',
  // Invitation revoke (DELETE .../invitations/:inviteId): products branch on the 409's code, so it
  // must survive the production generic-body squash. Not an oracle â€” the caller was already
  // authorized for the exact invite.
  'INVITATION_ALREADY_ACCEPTED',
  // An authenticated platform superuser already knows the exact organisation. This code lets the
  // Admin UI distinguish durable billing/commercial FK protection from an otherwise generic 400.
  'ORG_HAS_PROTECTED_RECORDS',
  // These workflow decisions occur only after administrator or exact-product authentication.
  // Pre-authentication lifecycle/status failures still use the generic error body.
  'ENTITY_DELETION_WORKFLOW_REQUIRED',
  'LIFECYCLE_TEMPLATE_CHANGED',
  'ENTITY_TERMINAL',
  'LAST_ACTIVE_PLATFORM_ADMIN',
  'OWNERSHIP_TRANSFER_REQUIRED',
  'DELETION_PREVIEW_CHANGED',
  'DELETION_BLOCKED',
  'DELETION_RETRY_MISMATCH',
  'DELETION_PRODUCTS_PENDING',
  'DELETION_ALREADY_RUNNING',
  'DELETION_CANDIDATE_DEPENDENCY_CHANGED',
  'DELETION_ACK_MISMATCH',
  // Creating an organisation whose address is already held: the person is asked to pick another
  // name. Not an oracle â€” `/auth/slug-available` and `/domain/slug-available` already answer
  // "taken" for the same label.
  'ORG_SLUG_TAKEN',
  // Accepting an invitation for a person whose membership in that organisation or team is
  // DEACTIVATED (an administrative suspension an invitation must not lift). Not an oracle: the
  // backend-mode caller can already list `?status=DEACTIVATED`, and the invitee learns only their
  // own state. The hosted invitation page still renders the generic "This invitation canâ€™t be used".
  'MEMBERSHIP_DEACTIVATED',
  // A grant or invitation has already passed its own authorization checks;
  // this only says the purchased shared capacity cannot admit another seat.
  'SEAT_CAPACITY_EXCEEDED',
  'SEAT_PAYMENT_REQUIRED',
  // Confidential token exchange (`POST /auth/token`, RFC 8693 grant) refusing a subject because of
  // the person's own current state: a moved credential epoch, an unknown user, a lost
  // source-domain role, or a selected organisation/team no longer available to them. The caller
  // must branch on it to ask the person to sign in again. Not an oracle: it is reached only after
  // domain-hash authentication, every one of those reasons shares this one code, and the product's
  // own configuration refusals (TOKEN_EXCHANGE_TEAM_CONTEXT_*, TOKEN_EXCHANGE_DELEGATION_NOT_ALLOWED)
  // are decided before any subject lookup and stay generic.
  'TOKEN_EXCHANGE_SUBJECT_FORBIDDEN',
  // User settings writes over the per-value cap or the per-user quota (Docs/Auth/user-settings.md
  // Â§3): products branch on these to tell the user their storage is full. Not an oracle â€” the
  // caller is already authenticated as the user whose own store it is.
  'SETTING_VALUE_TOO_LARGE',
  'SETTINGS_QUOTA_EXCEEDED',
  // Product data APIs (`/org/*`, `/domain/*`, `/settings/*`, ...) refused by the per-instance
  // concurrency bulkhead (middleware/product-api-bulkhead.ts) after the wait budget or a full
  // queue. Products branch on it to back off and retry after `Retry-After`. Not an oracle: it
  // says nothing about any user, domain or record â€” only that this instance is busy.
  'PRODUCT_API_BUSY',
  // Key retrieval was temporarily unavailable, not a rejected user or signature.
  // Products retry without ending the session; no subject or key details are exposed.
  'INTEGRATION_JWKS_UNAVAILABLE',
  // Admin â€º SMS policies â€º Refresh and accept, reached only by an authenticated platform superuser:
  // the Admin says which manual review to open instead. Not an oracle â€” the operator already sees
  // the accepted rates these codes compare against.
  'BILLING_SMS_FX_BASELINE_REQUIRED',
  'BILLING_SMS_FX_OUTSIDE_BAND',
  // Add country, also superuser-only: the account's Pricing API currency is one the bound rule
  // does not document, so the Admin points to manual evidence for that route.
  'BILLING_SMS_ROUTE_RULE_UNSUPPORTED',
  // An organisation's one-time billing region: REQUIRED tells the product to ask an owner or admin
  // to choose it before SMS pricing, purchase or top-up; IMMUTABLE that it was already chosen. Both
  // follow fresh actor authentication and name nothing beyond the caller's own organisation.
  'BILLING_REGION_REQUIRED',
  'NESSIE_PREPAID_SETUP_REQUIRED', 'NESSIE_REGULAR_DEFAULT_REQUIRED', 'NESSIE_BILLING_SETUP_REQUIRED',
  'BILLING_REGION_IMMUTABLE',
  // A product's monthly SMS number quote for a country whose provider rental reaches the flat
  // price: the product says numbers there are not offered. It names no cost or margin.
  'BILLING_SMS_MONTHLY_PRICE_BELOW_COST',
  // A GBP or EUR credit top-up while the purchase rate cannot be read: the product says purchases
  // in that currency are briefly unavailable. It names no rate, source or account detail.
  'BILLING_CREDIT_FX_RATE_UNAVAILABLE',
  // Provider account resolution failed; callers retain identity and retry later,
  // without treating the unavailable balance as zero or admitting paid work.
  'BILLING_PAYMENT_PROVIDER_UNAVAILABLE',
  // A superuser's sign-up funnel period is malformed, reversed or too long: Admin asks for a valid
  // range. Only the superuser-only /internal/admin/auth-funnel route throws it.
  'INVALID_DATE_RANGE',
  // Admin › Billing tariff changes, refused: the Admin tells the superuser why (retired, somebody
  // still on it, pinned by a Stripe subscription, set by a contract, or not assignable there).
  // Retired also answers a product's Checkout for a version it can already read. None names a
  // customer or an amount.
  'BILLING_TARIFF_RETIRED',
  'BILLING_TARIFF_IN_USE',
  'STRIPE_TARIFF_PINNED',
  'BILLING_CONTRACT_ASSIGNMENT_LOCKED',
  'INVALID_TARIFF_ASSIGNMENT',
]);

const browserRefusalStatuses = new Map<string, number>([
  ['BILLING_SEAT_PAYMENT_REQUIRED', 402],
  ['BILLING_BROWSER_INSUFFICIENT_CREDITS', 402],
  ['BILLING_BROWSER_TARIFF_UNAVAILABLE', 503],
  ['BILLING_BROWSER_LIVE_CREDITS_REQUIRED', 403],
  ['BILLING_APP_KEY_PURPOSE_MISMATCH', 403],
  ['BILLING_APP_CREDENTIAL_REVOKED', 403],
  ['BUDGET_CREDITS_EXHAUSTED', 402],
  ['BUDGET_EVIDENCE_INCOMPLETE', 403],
]);
const browserRoutes = new Set<string>(BROWSER_BILLING_PUBLIC_PATHS);

/** Verified browser callers need recovery codes, without changing other auth contracts. */
export function isPublicBrowserBillingRefusal(request: FastifyRequest | undefined, code: string, status: number): boolean {
  return request?.method === 'POST' && Boolean(request.billingAppKey)
    && browserRoutes.has(request.routeOptions.url ?? '') && browserRefusalStatuses.get(code) === status;
}
