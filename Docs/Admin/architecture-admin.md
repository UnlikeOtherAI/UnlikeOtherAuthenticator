# Admin Panel Architecture

This document defines the architecture for the React admin panel in `/Admin`.

Read this together with:

- `Docs/Admin/README.md` for the template baseline
- `Docs/techstack.md` for the overall repository stack
- `Docs/Requirements/roles-and-acl.md` for system-admin and `/internal/admin/*` auth requirements

## 1. Purpose

The admin panel is the authenticated operational frontend for UOA operators.

It is not a marketing site and it is not the auth popup UI.

It must be implemented as a React CSR app that translates the existing HTML templates in `Docs/Admin/` into reusable components.

## 2. Visual Baseline

The canonical visual baseline already exists:

- `Docs/Admin/template-login.html`
- `Docs/Admin/template-folder.html`
- `Docs/Admin/template-admin.html`

Do not rebuild the interface from scratch.

The implementation task is to convert these templates into reusable layouts, pages, and UI primitives while preserving the established information architecture and visual language.

## 3. Architecture Overview

Use a separate frontend application in `/Admin`.

Required stack:

- React
- TypeScript
- Vite
- React Router
- Tailwind CSS
- TanStack Query
- native `fetch` wrapped in a shared API client layer
- react-hook-form
- Zod
- Vitest

State model:

- TanStack Query for server state
- local component state for local-only concerns
- focused React Context for small shared UI state such as shell state, selected org context, and user preferences
- do not introduce Zustand unless the Context-based approach becomes materially insufficient

## 4. Module Boundaries

Use this structure (matches the current tree under `Admin/src/`):

```text
/Admin
  /src
    main.tsx                 — Vite entry, mounts <App /> with providers
    index.css                — Tailwind entry
    vite-env.d.ts            — Vite ambient types
    /app
      App.tsx                — Router and route tree (see §4.1)
      AppProviders.tsx       — Query client, router, and shared providers
    /layouts
      AdminLayout.tsx        — Authenticated shell composing Sidebar + Topbar + outlet
      Sidebar.tsx            — Shell sidebar
      Topbar.tsx             — Shell topbar
      navigation.ts          — Sidebar/topbar navigation model
    /pages                   — Route-level page components (one per route, see §4.1)
    /components
      /dialogs               — Shared dialog primitives (ConfirmDialog, UserDetailsModal, …)
      /icons                 — Inline SVG icon components (see §8.1)
      /search                — Shell-level search primitives (GlobalSearch)
      /sections              — Reusable page sections (e.g. DomainSigningKeysSection)
      /ui                    — Reusable presentational primitives (Button, Modal, Table, …)
    /features
      /admin                 — Admin-domain feature views, hooks, and orchestration
      /auth                  — Admin auth/session feature (admin-session, guards, callback flow)
      /shell                 — Shell-scoped feature state (e.g. AdminUiProvider)
    /services                — API clients and transport mapping
    /schemas                 — Frontend validation schemas and UI-facing contracts
    /config                  — Runtime config, env parsing, request-client setup
    /utils                   — Small generic helpers
```

Rules:

- `pages` own route composition only
- `layouts` own shell composition only — no feature components belong in `/layouts`
- `components` hold reusable UI pieces, organised by kind: `components/dialogs` for shared dialog primitives, `components/icons` for product-action icons (inline SVG), `components/search` for shell-level search primitives, `components/sections` for reusable page sections that aren't feature-owned, and `components/ui` for generic presentational primitives
- `features` hold feature-specific views, hooks, and orchestration; current subtrees are `admin`, `auth`, and `shell`
- `services` own API clients and transport mapping
- `config` owns runtime config, env parsing, and request-client setup
- `schemas` own frontend validation schemas and UI-facing contracts
- `utils` stay small and generic

## 4.1 Route Map

The React Router tree defined in `Admin/src/app/App.tsx` is:

Public (no session):

- `/login` — admin sign-in screen (`LoginPage`), styled from `template-login.html`
- `/auth/callback` — admin OAuth callback (`AdminAuthCallbackPage`); exchanges the authorization code with `POST /internal/admin/token`

Authenticated shell (`AdminSessionGuard` → `AdminUiProvider` → `AdminLayout`):

- `/` — index route, renders `DashboardPage`
- `/dashboard` — dashboard/home inside the admin shell
- `/apps` — operator-managed public native sign-in apps: reverse-domain identifier, name, raster icon, colors, callback/scope allowlists, enabled methods, registration and disable controls. Separate from billing keys and feature flags; superuser bearer only.
- `/integrations` — integration requests (`IntegrationRequestsPage`)
- `/domains` — domains listing (`DirectoryDomainsPage`); the single entry point for registered client domains, showing client hash, secret age, and status
- `/domains/:domainId` — domain detail (`DomainDetailPage`); a flat tab bar (Overview · Organisations · Teams · Users · Access · Agreements · Signing keys · Email) that consolidates secret rotation and status, the editable friendly name, 2FA policy, the optional per-domain agreement-signature service, the §11 Domain Email and signing-keys sections, login-access whitelist, and allowed redirect URLs. The Agreements tab owns settings, versioned PDF lifecycle, evidence search/download/revocation, and signature audit history. The active tab is persisted in the `?tab=` query param. There is no separate Secrets page or domain-edit modal — both were merged here.
- `/organisations` — organisation listing and search (`OrganisationsPage`)
- `/organisations/:orgId` — organisation detail (`OrganisationDetailPage`), including organisation 2FA policy
- `/organisations/:orgId/teams/:teamId` — team detail under an organisation (`TeamDetailPage`)
- `/teams` — team listing across organisations (`TeamsPage`)
- `/users` — user listing and search (`UsersPage`)
- `/users/:userId` — user detail (`UserDetailPage`), including user 2FA status and reset action
- `/superusers` — admin-domain super-user management (`SuperUsersPage`)
- `/logs` — login logs and audit surfaces (`LogsPage`)
- `/connection-errors` — connection-error inspection (`ConnectionErrorsPage`)
- `/signup-funnel` — sign-up/sign-in funnel per service and UTC day range (`SignupFunnelPage`); aggregate counts only, read from `GET /internal/admin/auth-funnel` through `services/auth-funnel-service.ts` and `schemas/auth-funnel.ts`. See `Docs/Auth/signup-funnel-metrics.md`.
- `/feature-flags` — feature-flag apps listing (`FeatureFlagsPage`)
- `/feature-flags/:appId` — feature-flag detail for an app (`FeatureFlagDetailPage`)
- `/feature-flags/:appId/groups/:groupId` — audience-group detail under a feature flag (`FeatureAudienceGroupPage`)
- `/billing` — platform billing control plane (`BillingPage`) with two views.
  **Product billing** manages services, immutable tariff versions/defaults,
  organisation/team assignments, exact organisation/team add-ons and credits,
  purpose-bound product app keys with one-time secret reveal, Stripe catalog
  readiness, and test/live subscription projections. **Contracts & invoices**
  lets platform superusers create organisation contracts and version terms,
  activate exact monthly prices per service, manage explicit issuer and buyer
  profiles, calculate and inspect customer-safe invoice revisions, issue or
  void invoices, download verified PDFs, and append manual payment, refund, or
  write-off events.
- `/settings` — system-level settings (`SettingsPage`), including bans and audited confidential delegation mappings. The delegation surface lists policy only (source domain, product, exact HTTPS resource, scope allowlist, enabled state, and audit metadata); it never reads or renders browser tokens, domain credentials, or application secrets. Source domain and product are immutable after creation.

Catch-all:

- `*` — redirects to `/dashboard`

When a template demonstrates a section that does not yet have a route here, use this route map rather than inventing a new page tree. When a new route is added in `App.tsx`, this list must be updated in the same change.

## 5. Data and API Rules

- The admin app talks to the API over HTTP only
- Frontend code must not import Prisma, database models, or backend-only utilities
- API access must be centralized behind services/query hooks
- Components must not decode raw transport payloads ad hoc
- Shared API error handling should map backend responses into a consistent UI-facing shape
- Confidential delegation responses are parsed with a frontend Zod contract before rendering. Mutations use the same-origin admin bearer client; the UI must never extract or display that bearer or any product credential.
- Memory read and memory write are separate unchecked choices on a new mapping.
  Selecting one never selects the other; the exact recipient remains the resource
  boundary and no per-user memory-service credential is created.
- Billing responses are parsed by `schemas/billing.ts` and transported only
  through `services/billing-admin-service.ts` and the TanStack Query hooks in
  `features/admin/billing-admin-queries.ts`. App-key plaintext exists only in
  the immediate create response and one-time reveal dialog; lists retain only
  the masked prefix. A new service form defaults to the explicit safe
  `at_cost + collection_mode=none` plan. Commercial add-ons and credits remain
  exact minor-currency strings, are created through the same admin boundary,
  and are deactivated rather than deleted.
- Contract and invoice responses are parsed by
  `schemas/billing-contracts.ts`, transported through
  `services/billing-contract-admin-service.ts`, and orchestrated by
  `features/admin/billing-contract-queries.ts`. The Admin UI submits operator
  choices to UOA and renders UOA's customer-safe calculated prices and totals;
  it never derives invoice prices from Ledger usage, provider cost, markup, or
  margin data.

## 6. Forms

- Use `react-hook-form` for non-trivial forms
- Use Zod schemas at the boundary
- Keep validation and normalization outside presentational components where possible
- Do not hand-roll inconsistent form state patterns per page

## 7. Auth Boundary

Production contract:

- Admin identity is first-party UOA identity.
- In production, the API service serves the Admin app from `/admin` on the same origin as the auth API.
- `/admin/login` starts the normal UOA auth flow with PKCE and the signed config served from `/internal/admin/config`.
- The first-party admin config must disable registration, require 2FA (`2fa_enabled: true`), and allow only Google and/or email + password (`enabled_auth_methods` is a non-empty subset of `["google", "email_password"]`, `allow_registration: false`). See "Admin password sign-in" below. The Admin domain resolves to REQUIRED regardless of the weaker default used by customer domains.
- Admin token exchange and every protected Admin route require the access token's `twofa` claim to be `true`, proving that interactive TOTP enrollment/challenge completed; a SUPERUSER role alone is insufficient.
- **Amended 2026-12-17: two-factor is off for Admin.** At the owner's request the first-party `ADMIN_AUTH_DOMAIN` resolves to Off. Admin sign-in (Google or email + password) no longer asks for TOTP setup or a code, Admin access tokens carry `twofa: false`, and Admin token exchange and protected Admin routes require only the current Admin-domain SUPERUSER role. The signed Admin config still carries `2fa_enabled: true`. Product domains keep their own policy. The REQUIRED and `twofa: true` rules in the two bullets above describe the earlier behaviour.
- `/admin/auth/callback` exchanges the returned authorization code with `POST /internal/admin/token`.
- Admin access tokens are issued by `POST /internal/admin/token` when the verified config domain is `ADMIN_AUTH_DOMAIN`.
- The admin token exchange accepts an authorization code and PKCE verifier, does not require browser code to know the domain-hash shared secret, and never returns refresh tokens.
- Admin access-token claims must not expose the domain-hash client identifier because browser code can decode JWT payloads.
- Admin access tokens are HS256-only with `ADMIN_ACCESS_TOKEN_SECRET`, an auth-service-only secret that is not shared with client backends. Relying-party RS256 keys are never accepted for Admin access.
- A user can access the admin only when their admin access token has `role: "superuser"` for the configured UOA admin domain.
- When the database is enabled, the API also verifies the token subject has a `SUPERUSER` `domain_roles` row for the admin domain.
- `/internal/admin/*` is the backend admin route family.
- `/internal/admin/*` accepts `Authorization: Bearer <access_token>` and validates it server-side.
- `ADMIN_AUTH_DOMAIN` is the domain allowed for admin superuser tokens; it defaults to the resolved auth service identifier, usually the `PUBLIC_BASE_URL` host.
- browser code must not use the domain-hash shared-secret mechanism directly

Frontend session interface:

- `Admin/src/features/auth/admin-session.ts` stores only the short-lived admin access token in `sessionStorage`.
- on load, call `/internal/admin/session` with `Authorization: Bearer <access_token>` before rendering protected pages
- any missing, expired, invalid, non-admin-domain, or non-superuser token must clear the session and kick the user back to `/admin/login`
- expose `useAdminSession(): { adminUser: { email: string } | null; isLoading: boolean; isAuthenticated: boolean }`
- expose an `AdminSessionGuard` component that blocks protected routes when `isAuthenticated` is false
- a development-only bypass may exist only behind `VITE_ADMIN_BYPASS_AUTH=true` and must not affect production builds

## 8. Reuse Rules

- If the same pattern appears more than once, extract it
- Do not duplicate shell markup across pages
- Prefer reusable table, filter, badge, dialog, and form primitives
- Keep feature-specific composition in `features`, not global primitives

## 8.1 Icons and UI States

- use one icon approach consistently for admin product-action icons: inline SVG components checked into the repo
- reserve `/assets` for UOA-owned branding assets such as app icons, favicons, and brand marks
- use consistent loading states: skeletons for tables/cards, inline spinners for short actions, and page-level empty/error states for failed queries
- keep query error presentation centralized rather than inventing per-page ad hoc patterns

## 9. Quality Gate

- ESLint must cover all `/Admin` source files
- TypeScript strictness must remain enabled
- Lint failures must fail the build
- Vitest must cover reusable logic and component behavior as the app grows
- Avoid `any`, dead code, and unused exports
- Keep components small and composable

## 10. Environment

The admin app must read configuration from Vite environment variables.

Current required frontend variables:

- `VITE_API_BASE_URL`
- `VITE_ADMIN_BYPASS_AUTH` for development-only auth bypass

Do not hardcode hosts or protocols in components.

## 11. Domain Email

Domain detail pages include a transactional email section. The section reads and writes `/internal/admin/domains/:domain/email`, registers SES sender identities, displays DNS records, refreshes verification/DKIM status, and only enables sending after both statuses are `Success`.

Super-users are managed from `/superusers`. This page lists current `ADMIN_AUTH_DOMAIN` super-users, searches eligible UOA users, grants access, and protects revocation with a confirmation dialog.

## 2026-10-03 approved navigation and interaction amendment

The user approved revising the historical template information architecture to declutter the
entire admin panel, link related records and preserve every working operation. This amendment
supersedes the navigation-preservation wording and the corresponding historical route
composition above for that approved scope. It does not change the CSR stack, module boundaries,
first-party admin authentication or server-side authorization requirements.

The implemented menu groups are Dashboard, Directory, Integrations, Billing, Security and
Activity. Directory contains Users, Organisations and Teams. Integrations contains Website
services, Native apps, Integration requests, Delegation policies and Feature flags. Billing has
one Products & invoices entry with Product billing and Contracts & invoices sections. Security
contains Administrators, Access bans and Automation API keys. Activity contains Login activity
and Connection errors. The complete route-to-screen table and operation inventory are maintained
in [the consolidated capability audit](admin-ui-refactor-audit.md).

Route additions and compatibility behavior:

- `/apps/:appId` is the canonical native app detail; `/apps` remains the list/register entry.
- `/bans` exposes all four supported ban kinds. `/delegations` exposes confidential mappings.
- `/settings` remains a compatibility redirect: `tab=delegations` opens `/delegations`; other
  old settings selections open `/bans`. The implementation-only System view is removed.
- `/feature-flags/:appId/groups/:groupId` remains a compatibility unavailable state with a
  return link. It no longer offers an editor that cannot persist an audience group.
- `/billing` retains one router route and uses query parameters for products, sections, selected
  records, contracts and invoices. It does not merge their underlying entity models.

Website service tabs separate Overview, directory relationships, Access, Credentials,
Agreements, Signing keys and Email. Organisation and team details open on members. User details
separate Memberships, Profile, Security and Activity. Profiles contain avatar controls; Access
contains login restrictions and applicable 2FA policy. Invitation history is labeled Invitations,
using the shared invitation state machine plus separate approval status, not fabricated
preapproval/claimed state. The compatibility transport property `preapprovedMembers` remains
until a separately versioned API change.

Record names are native links with keyboard/new-tab behavior. Related links identify the actual
entity; secondary actions must not trigger row navigation. URL state carries filters, tab,
pagination and selected detail where implemented. Return context is bounded and accepts only
known internal admin route roots. Multiple tables must have independent pagination keys.
Client tables and filters must state bounded response windows instead of implying complete
server-side search. The activity table explicitly states UTC and successful-login scope.

Shared dialogs trap focus, handle Escape, restore focus, guard dirty edits and prevent dismissing
pending work. Failed writes retain the form/confirmation for retry. Unsupported mutation controls
are removed instead of inventing authority or implying success. Safety copy about secrets,
revocation, retention, scope and immutable/monetary actions remains justified. Tables remain
horizontally scrollable where necessary and segmented tabs wrap in narrow layouts; rendered
mobile verification is still required by the final integration gate.

Capability evidence and remaining backend gaps are recorded in the
[directory](directory-refactor-checklist.md),
[integration](integrations-refactor-checklist.md), and
[billing](billing-refactor-checklist.md) checklists. A separate lifecycle project owns
suspension/deactivation and deletion-job contracts; this UI amendment does not certify that
work as complete or authorize a legacy delete bypass.


## 2026-10-06 First-party admin debug login

The Admin login screen now waits for the operator to choose Continue with Google
or the bottom-right Debug login button, preserving a reachable signed-out
importer. The authenticated shell uses that same button to create, copy and renew
a debug code. Clipboard JSON is exactly `{url,token}`; the importer also accepts
a bare code and refuses JSON naming another product or environment.

Admin debug routes are separate from confidential `/auth/debug-login/*`: browser
code never sees a domain secret. Issue/redeem/logout require the canonical
first-party config URL, exact service Origin and JSON POST before config lookup.
Issuance needs a current admin bearer plus its exact bearer-bound HttpOnly cookie.
Both issuance and redemption check ACTIVE canonical identity, credential epoch,
current admin-domain SUPERUSER and source-family validity under the existing
policy and session locks. Codes are cryptographically random, stored hashed,
single use, valid at most 30 minutes and additionally bounded by source expiry.
Renew invalidates the previous code; source logout/revocation blocks unused codes.

The normal OAuth exchange retains its existing generated refresh family only in a
private cookie, scoped to `/internal/admin`, HttpOnly, SameSite=Strict and Secure
on HTTPS. Its name hashes the exact admin bearer; random admin JWT `jti` values
keep simultaneous same-person sessions distinct. The cookie and family expire
no later than the short-lived access session. It is solely a source-ownership
handle: no admin refresh endpoint is added and no refresh credential is returned
in JSON or available to JavaScript. Older sessions must sign in again to issue.
Redemption creates an independent recipient family and a new bearer/cookie.
`POST /internal/admin/logout` revokes only the exact presented bearer's family;
other source/recipient sessions remain independent. UI logout awaits that write
and retains the session on transport/server failure. Invalid/expired authority
can clear local storage; failed sign-in uses local cleanup rather than logout.
The access-status diagnostic flag remains disabled by default and unrelated.

Admin authorization-code exchange and debug redemption establish the short
refresh-family deadline before issuing original or inherited authentication
proof. The deadline uses JWT whole-second precision. Cookie storage must never
shorten a family after proof issuance: live validation requires the family to
cover the proof's immutable expiry. Debug descendants retain the source proof's
ancestry and absolute deadline, including revocation when that source ends.

### Ledger runtime keys (2026-10-07)

The existing Billing product panel owns `tab=runtime-keys`. Typed metadata uses
`schemas/billing-ledger-runtime-keys.ts`, `services/billing-ledger-runtime-key-service.ts`
and `features/admin/billing-ledger-runtime-key-queries.ts`. Creation calls the service
directly from `BillingLedgerRuntimeKeyDialog`, holding the secret only in mounted
component state, never a TanStack mutation result. The product-keyed panel and
conditional tab mounting clear reveals on product/tab changes and auth-shell teardown.
The shared Modal supplies pending dismissal, dirty form and focus guards. Existing
server roles/endpoints remain authoritative. Browser checks use isolated synthetic
responses, not production credentials or proof of deployed issuance.


Browser tariffs live in Billing → product → Cloud browsers; unusual receipts reuse
Paid usage exceptions. Both require the platform superuser boundary. See
[browser billing](../Auth/browser-billing.md).

### Existing Google Admin configuration

The signed Google-only Admin configuration may predate `2fa_enabled`. For the Admin domain alone, UOA treats an omitted flag as true and requires TOTP. The original signed JWT stays unchanged. Explicit false still fails Admin configuration validation. Set true when issuing a replacement. Other products retain their existing defaults. Since 2026-12-17 the flag no longer turns on TOTP for Admin: two-factor is off for the Admin domain.


### Admin password sign-in (2026-12-16)

Admin sign-in is no longer Google-only. The signed Admin config may set
`enabled_auth_methods` to `["google"]`, `["email_password"]` or both; any other
method fails Admin configuration validation with
`ADMIN_CONFIG_AUTH_METHODS_INVALID`. Registration stays disabled and every method
still ends in mandatory TOTP and the admin-domain `SUPERUSER` role check, so a
password alone never reaches Admin (superseded 2026-12-17: Admin two-factor is
off, so the password and the `SUPERUSER` role are enough). This lets an operator create a user with
Admin → Create user, grant Administrators access, and have that person sign in
with the password they were given when they have no Google account. Deployments
that keep a Google-only config are unchanged. To enable passwords, add
`email_password` to the Admin config payload, re-sign it and redeploy.

`POST /auth/login` now refuses with 403 when the signed config does not list
`email_password`, matching `/oauth/login`. Before this, a direct POST could
password-authenticate against a config that offered only social sign-in. The
Admin login button now reads "Continue to sign in"; the UOA auth window shows the
methods the signed config enables.

### Admin password identity across account scopes

Only the verified first-party Admin password flow resolves an existing
`SUPERUSER` grant on the Admin domain before checking the password. When one
account has that grant for the submitted email, both credential reads use its
ID and user key, even if Admin uses `per_domain` and Create user made a global
account. With zero or multiple grants the configured scope still selects one
identity, preserving bootstrap and avoiding ambiguous credential retries.
Password and authenticator recovery use the same selection and bind each
one-use proof to that user ID, user key, credential version and config URL.
TOTP, account status, expiry and current Admin role checks still apply.
Product sign-in and workspace membership are unchanged.
