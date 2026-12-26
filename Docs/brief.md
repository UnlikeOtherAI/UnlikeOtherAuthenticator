# Central OAuth & Auth Service — Full Build Brief

## Cross-device continuation clarification (2026-10-22)

This clarification supersedes the code-after-link requirement in the earlier
registration section below. Confirming the secret email link on any device
approves the exact pending registration that sent it. Its original screen receives
the WebSocket notification, rechecks authoritative state with its original HttpOnly
cookie and immutable OAuth/config context, and advances without code entry.
The confirming browser only displays success; it receives no login, completion
credential or redirect. The six-character code is an alternative to the link.
The existing confirmation page makes approval of the initiating flow explicit and
asks users to confirm only registrations they requested. GET and link previews
have no effect. An explicit approval authorizes that original flow; it cannot
prove that the mailbox owner personally initiated it. Replay cannot transfer
approval to another flow. Existing expiry, attempt and completion gates remain.

**2026-12-26 existing-account addendum:** Cross-device link auto-authorization applies only to new-account registrations (`VerificationToken.userId` is null). When the pending flow targets an existing account (`LOGIN_LINK`, `userId` non-null), confirming the email link from a different device marks `emailVerifiedAt` and `linkUsedAt` only and leaves the initiating browser in `verified` state until either the same browser confirms with its registration cookie or the user enters the emailed six-character code.

## Browser-bound registration verification (2026-10-22)

The hosted email registration screen offers one verification link and a six-character
uppercase alphanumeric code. The secret link confirms the mailbox on any device and
shows an isolated success page without signing that device in. A link confirmed with
the original registration cookie can advance that exact flow. A cross-device click
does not authorize the initiating browser: it still needs the emailed code. This
prevents an attacker-initiated registration from acquiring credentials when the
mailbox owner clicks. No extra pairing code is sent. Codes work only in the requesting
browser's registration, expire after 15 minutes, and allow five persisted guesses.
Authenticated WebSocket hints and polling recheck database state; refresh retains
only public flow metadata. Existing epoch, scope, TOTP and agreement gates remain.
The complete contract is published by `/api` and `/llm` under `/auth/registration/*`.

## Enterprise connection authority (2026-10-17)

Enterprise organisation SSO is configured only in UOA and introduces no Nessie
billing/plan gate. Its write-only encrypted customer-IdP connection credentials
are a narrowly separate class from product-client OAuth secrets; the historical
"no per-client OAuth secrets" rule does not prohibit this class. Existing
consumer/social account resolution remains a separate migration. Enterprise
identity keys are exact connection/issuer/tenant/stable-subject tuples, never
email. Verified email or DNS control cannot link an existing global account,
change its profile, acquire platform authority or authorize global credentials.
Independent existing-account proof and explicit confirmation remain required.
Multiple UOA organisations and authorized cross-origin selection stay supported.
See [the backend integration guide](Auth/enterprise-sso.md) and the canonical
[enterprise plan](plans/2026-10-17-organisation-enterprise-sso.md). Live rollout
requires the complete authority/provenance/revocation gates; enforcement also
requires two independently authenticated recovery custodians and a successful
current recovery drill. The product owner delegated this design on 2026-10-18;
UOA retains one canonical owner and does not introduce backup codes. A chosen
design is not evidence of a tested drill or customer activation.

## Same-account Kelpie local pairing (2026-10-11)

Authorized same-subject account connections and LAN CLI/MCP pairing require no
additional Allow dialog. The LAN path uses a fresh device challenge and a
profile-free, challenge/client-bound UOA proof with its own token class, valid
at most120seconds. UOA checks both current native account authorities and exact
subject equality before admitting access; the receiver repeats live validation
before each request and holds only an expiring in-memory grant. Existing
kelpie.connect consent authorizes issuance; consent is never silently widened.
Invalid requester proof returns an inactive decision rather than signing out a
healthy receiver. Unauthenticated local callers keep ordinary manual pairing.
See [Kelpie account connectivity](Auth/kelpie-connect.md) for both endpoints.

## Public team display lookup (2026-11-08)

Ruling: a team id → display name is not a secret. `POST /public/teams/lookup` takes
`{teamIds}` (at most 50 exact UOA team ids) with no credential and returns, in request
order, `{teams:[{teamId, teamName, teamSlug, orgId, orgName, orgSlug, avatarUrl}]}`.
Only the ids asked for are read. Unknown ids, and teams whose team or organisation is
not ACTIVE, are omitted. Nothing about members, roles, domains, email policies or
settings is returned. `avatarUrl` is the public team image URL (Docs/Auth/avatars.md
§11.3–§11.4). The caller is a product server (Nessie naming a computer's teams without
a person's session), so the limit is 1,200 requests per minute per IP plus a global
ceiling of 6,000 per minute per instance. The result is display data, never an
authority: membership and access still come from `/org/*` and token claims.

## Product action verification (2026-09-24)

Products can request fresh verification for an exact sensitive action through
`POST /auth/action-verification/start` and `/verify`. Both require the domain
pairing and an authenticated person (UOA access token or the existing one-minute
subject assertion); backend-only authority cannot stand in for that person.
UOA emails its canonical account address a five-minute, single-use code bound
to the person, product domain, credential epoch and product action digest.
Five failed guesses exhaust a challenge; resending invalidates the previous
code for that action. Issuance is limited to 20 per person per 15 minutes across
instances. Enrolled users must also provide a fresh TOTP; required enrollment
is never bypassed. Verification is serialized with credential revocation.
The authenticated response is for the requesting backend, which must apply
only the bound action after checking its current authorization and terms.
These are machine-only APIs: the relying product owns the review and code-entry
surface (Nessie uses its existing machine-access confirmation dialog).

## 1. Purpose

Build a **centralized OAuth / authentication service** used by multiple products (4–5+), providing:

- Unified login across products
- Configurable branding, UI, and languages per client
- Multiple auth methods (email/password + social)
- Optional 2FA
- Secure, tamper-proof configuration
- Zero admin UI requirement for client onboarding

This service is **stateless where possible**, standards-based, and API-first.

> **Tech Stack:** For technology choices and project structure, see [techstack.md](./techstack.md).

---

## 2. Core Principles

- **Email is the canonical user identifier**
- **One user = one email**, regardless of login method
- **No email enumeration**
- **No public secrets**
- **All client config is signed and verified**
- **Everything UI-related is templated**
- **Everything is configurable externally**
- **OAuth server holds minimal state**
- **No avatars stored locally**
- **Tailwind-only UI**

---

## 3. Architecture Overview

### Components

1. **OAuth/Auth Server (Central)**
   - Issues tokens
   - Renders auth UI
   - Verifies config integrity
   - Handles users, passwords, 2FA

2. **Client Applications**
   - Generate signed config
   - Open OAuth popup
   - Receive auth result

3. **Email Service**
   - Verification
   - Password reset
   - Login/registration flow

4. **AI Translation Service**
   - Fallback for missing translations
   - Cached permanently after generation

---

## 4. Client Identification & Trust Model

### Client Identity

- Each client is identified by a **verified domain**
- The **hash of (domain + shared secret)** is the **client ID**
- First user on a new domain becomes **superuser**

### Shared Secret

- One **shared secret**
- Stored as:
  - Client backend environment variable
  - OAuth server environment variable

- Never exposed publicly

### 2026-04 Admin Update: Domain Client Secrets

- Domain-scoped backend auth now uses **per-domain client secrets** managed in Admin > Domains & Secrets.
- The domain bearer token is still derived as `SHA256(domain + domain_client_secret)`, but the auth server stores only a server-peppered digest of that derived hash plus a short display prefix.
- The legacy global `SHARED_SECRET` is **not accepted** as customer/domain bearer auth.
- `SHARED_SECRET` remains a server-internal/self-login secret until token signing, email-token hashing, social state, 2FA, and refresh-token hashing are split onto dedicated keys.

---

## 5. Config Delivery & Integrity

### Config Format

- Config is delivered as a **JWT**
- Payload contains **all configuration**
- JWT is signed using the shared secret

### Why JWT

- Payload = config
- Signature = tamper protection
- No separate hash field required

> **2026-04 config-signing update:** The original shared-secret config-signing text is superseded. Config JWTs are signed with RS256, include a `kid`, and are verified with the auth service's configured JWKS. Config trust is based on the verified signature plus exact `domain` / `config_url` hostname match.

### Verification Flow

1. Client generates JWT config
2. OAuth server verifies JWT signature
3. If invalid → request rejected
4. If valid → config trusted

---

## 6. Config Contents (JWT Payload)

### Required

- `domain`
- `redirect_urls`
- `enabled_auth_methods`
- `ui_theme`
- `language_config`

### Optional

- `2fa_enabled`
- `debug_enabled`
- `user_scope` — `"global"` (default) or `"per_domain"`
- `org_features` — feature-gated organisations/teams/groups configuration (default: disabled)

`allowed_social_providers` has been merged into `enabled_auth_methods`. Social provider names in `enabled_auth_methods` are both enabled and allowed; clients must not send a separate `allowed_social_providers` field.

---

## 7. UI & Theming

### Rendering

- OAuth UI is rendered server-side
- Fully Tailwind-based
- Login and registration show enabled social providers above the form as logo-only rounded square buttons, three per row with any incomplete final row centered. Buttons retain translated accessible names and use the client's theme colors and button radius.

### Customizable

- Colors
- Corner radii
- Button styles
- Card styles
- Typography
- Logo — image URL **or** text with configurable font size, color, and custom CSS styles
- Layout density

### Theming Source

- All UI properties come **only from config**
- No hardcoded client styles

---

## 8. Language & i18n

### Language Config

- Either:
  - Single language (no selector)
  - Array of languages (dropdown enabled)

### Language Selection

- Defaults to language selected on client website
- Dropdown shown only if multiple languages provided
- Client passes the selected language via optional config claim: `language` (must be one of `language_config` when `language_config` is an array)

### Translation Fallback

1. Missing translation detected
2. Translation file sent to AI
3. AI returns translated version
4. Translation cached permanently
5. Used for all future requests

---

## 9. Authentication Methods

### Supported

- Email + Password
- Google
- Apple
- Facebook
- GitHub
- LinkedIn

### Enablement

- Controlled per-client via config
- Any combination allowed

### Account Unification

- All providers resolve to **email**
- Same email = same user
- Logging in via different providers merges automatically

---

## 10. Email & Password Auth

### Email

- Email is the username
- Always required

### Password Rules

> **Decision 2026-06-18 (HUGO-147):** Length is the primary strength criterion. A special
> character is **NOT required** (previously it was). This supersedes the earlier rule that
> mandated 1 special character.

- Minimum 8 characters (length is what matters most — longer is stronger)
- Recommended (encouraged, **not** enforced as hard blockers): uppercase, lowercase, number
- Special characters are **allowed but never required**
- A strong alphanumeric-only password (e.g. a 15-char random string) MUST be accepted

### Password UX & Error Transparency (HUGO-147)

The user must always know **why** they can't proceed and **how** to fix it:

- **On set-password / reset-password:** show the requirements live, so the user sees in real
  time whether their password meets them before submitting.
- **On login:** a valid password must never be rejected ("don't harass the user"). If sign-in
  fails, tell the user the real reason in a clear, localized message — never a generic or
  misleading one (e.g. "Something went wrong. The link may have expired." must not be shown
  for a password-policy or credentials failure).
- This requires the API to surface a machine-readable, distinguishable error code (not a single
  generic body) so the UI can map it to a specific message.

### Password Storage

- Standard secure hashing
- No plaintext ever stored

---

## 11. Registration & Enumeration Protection

### No Email Existence Checks

- API never reveals:
  - Whether email exists
  - Whether account is registered

### Registration Flow

- User submits email
- Always respond:

  > "We sent instructions to your email"

- Email determines next step:
  - Existing user → login link
  - New user → verification + set password

- **Email copy must remain generic**: subjects and body text must not explicitly indicate whether an account already exists (even though the backend sends different links depending on state)

### Product-Specific Existing-Account UX Opt-In

The default remains strict no-enumeration: existing users receive the same generic registration response and a neutral login-link email. A consuming product may explicitly opt into the tradeoff with signed config claim `existing_user_registration_behavior: "inline_sign_in"`. In that mode, `POST /auth/register` returns a generic public error envelope with machine code `EMAIL_ALREADY_REGISTERED` for an existing user, sends no login-link email, and the Auth UI shows localized copy routing the user to sign in or reset their password. Use this only where the product has accepted the account-enumeration tradeoff.

---

## 12. Email Verification & Password Reset

### Tokens

- One-time
- Time-limited
- Stored hashed
- Every capability issued for an existing user (password reset, 2FA reset, login code, login link,
  existing-user verification/invite link) stores both the exact `userId` and the user's
  issue-time `tokenVersion`. Consumption takes the canonical user-global lock and requires that
  immutable pair to match the live user before any credential, invite, or authentication side
  effect. A credential reset therefore invalidates every sibling capability issued in the prior
  epoch. Legacy existing-user rows with a null epoch fail closed; the migration deliberately does
  not backfill them because their true issue epoch cannot be reconstructed.
- Both `userId` and `tokenVersion` may be null only for a genuine pre-user registration token, and
  that token remains eligible only while its exact `userKey` is still absent. Mixed/null legacy
  bindings are invalid.
- A landing-page check is read-only. Every consuming mutation checks expiry again from a fresh
  clock after acquiring its serialization locks, so a token that expires while waiting cannot
  authenticate, mutate credentials, accept/decline an invite, or create a session.

### Flows

- Email verification
- Password reset
- Both use secure token validation

---

## 13. Two-Factor Authentication (Optional)

### Enablement

- Controlled via config (JWT)
- Config must be signed

### Method

- TOTP (Authenticator apps)

### Setup Flow

1. Generate user-specific secret
2. Generate `otpauth://` URI
3. Render QR code
4. User scans with Authenticator
5. Verify initial code
6. Mark 2FA enabled

### Clarification: Policy and Self-Service Enrollment

- `2fa_enabled` in the signed config JWT is the master gate. If it is false or absent, effective 2FA is off regardless of Admin policy.
- When `2fa_enabled` is true, the effective login policy is resolved from the Service/domain policy, the user's same-domain Organisation policies, and the exact selected Organisation even when a recognized product selected it across domains. The strongest policy wins: `off < optional < required`.
- Recognized products resolve their server-owned exact team before 2FA on password, social, email-code, and email-link paths even when `team_selection: "off"`; off suppresses only the chooser. Authorization codes persist whether TOTP completed, and exchange rechecks current exact-team policy/enrollment transactionally before creating a token family.
- Authorization codes and signature continuations also persist the originating locked
  `User.tokenVersion`. Code redemption and continuation completion require exact equality under the
  canonical user-global lock, so password/2FA reset cannot turn pre-reset TOTP or signature proof
  into a renewable post-reset session. Historical null epoch rows fail closed and are not backfilled.
- A team chooser is an authorization continuation, never an authentication method. Its signed login-session capability preserves the verified identity method through team selection, 2FA/signature continuations, AuthIdentity updates, and login logging; Google/social sign-ins must not be relabelled as email merely because the user selected a team.
- Email-link and verify-email continuations run team choices/placement, exact policy finalization, and immediate code issuance in one admin transaction. Its per-user first-placement lock remains held through commit, so concurrent first use from two products binds one canonical team; code-issuance failure rolls placement and code back while the already-consumed one-time email token stays consumed.
- Service/domain policy supports Off, Optional, and Required. Organisation policy supports Inherit, Optional, and Required in Admin; inherited policy does not weaken the domain policy.
- The first-party `ADMIN_AUTH_DOMAIN` is always Required when its signed config enables 2FA, and that config must enable it. Unenrolled operators must complete setup before code issuance. Admin access tokens carry the completed interactive TOTP verdict as `twofa`; Admin token exchange and every protected Admin route require `twofa: true` in addition to the current SUPERUSER role.
  - **Amended 2026-12-17: two-factor is off for Admin.** At the owner's request the first-party `ADMIN_AUTH_DOMAIN` resolves to Off. Admin sign-in (Google or email + password) no longer asks for TOTP setup or a code, Admin access tokens carry `twofa: false`, and Admin token exchange and protected Admin routes require only the current Admin-domain SUPERUSER role. The signed Admin config still carries `2fa_enabled: true`. Product domains keep their own policy.
- Optional policy lets users self-enroll and requires TOTP verification only for enrolled users. Required policy forces an unenrolled user to complete setup before an OAuth code is granted.
- Self-service setup returns an `otpauth://` URI, a self-contained logo QR, and a short-lived setup token. Enrollment trusts the encrypted secret in the setup token, not any client-submitted plaintext secret.
- Users may disable 2FA only when the effective policy is not Required. Admins may reset a user's 2FA enrollment but cannot view secrets or enroll on the user's behalf.

---

## 14. Tokens & OAuth Output

### Returned to Client

- OAuth access token (JWT)
- OAuth refresh token (opaque, returned to the client backend only)

### Token Contains

- User ID
- Email
- Domain/client ID
- Role (superuser or normal)
- Expiry
- Claims

### Stateless

- No session storage required
- Token verification via signature

### Short-Lived

- Access tokens must be **short-lived** (see **22.10 Token Lifetimes**; e.g. 15–60 minutes)
- Refresh tokens are supported for **client backends only** and must be rotated on every use
- Browser clients must never receive or persist refresh tokens directly

---

## 15. User Model

### Fields

- `id`
- `email`
- `password_hash` (nullable for social-only)
- `name`
- `pronouns_preset` (nullable enum: `he_him`, `she_her`, `they_them`, `any_pronouns`, `ask_me`, `prefer_not_to_say`, `custom`)
- `pronouns_custom` (nullable string, required when `pronouns_preset = custom`)
- `role` (superuser / user)
- `2fa_enabled`
- `2fa_secret` (encrypted)
- `created_at`

### Pronouns

- Pronouns support both **preset values** and a **custom free-text fallback**
- `pronouns_preset` should be used for common values and filtering/UI consistency
- `pronouns_custom` is used only when `pronouns_preset = custom`
- If `pronouns_preset` is not `custom`, `pronouns_custom` should be `null`
- Pronouns are part of the user profile and follow the same user scope rules as the rest of the user record

### Avatar

- **No avatar storage**
- Store only external avatar URL
- Update avatar URL on every login

### Settings

- Optional namespaced per-user settings are stored in a separate table, not on the user
  record — see the 2026-09-25 addendum and [User Settings](./Auth/user-settings.md)

### Operator permission for shared inference in Nessie

Only an active platform superuser can allow shared inference for a specific team
in Team detail → Access. The switch starts off. Changes are audited. Nessie reads
the current generation through its authenticated domain on each assignment and
dispatch. Re-enabling the switch issues a fresh generation. This grants no
machine, membership or account access. In an allowed team an agent's owner may put
that one agent on their own Codex sign-in, after confirming it in Nessie. Every other
personal subscription remains private.

### Operator permission for DeepTest Nessie inference

`User.deeptestNessieInferenceAllowed` defaults to false for all accounts. Only a
current platform superuser may set it, through User detail → Security or audited
`PATCH /internal/admin/users/:userId/deeptest-nessie-inference` with `{allowed:boolean}`.
It is not a self-service setting, organisation flag or role grant. Identity deletion clears it.
DeepTest checks `POST /apps/v1/deeptest/nessie-inference-access` before every dispatch
with its own `customer_lifecycle` app key and a fresh exact-endpoint RS256 actor
containing its exact subject, organisation, team and credential epoch. The response
is only `{allowed:boolean}`, private/no-store; the live epoch, active identity,
memberships and key/service are rechecked. Legacy audiences and positive caching
are forbidden. This permission does not grant source access, inference-material
consent or active-testing authorization.

---

## 16. Login Logging & Auditing

### Log Fields

- User ID
- Email
- Domain
- Timestamp
- Auth method
- IP (optional)
- User agent (optional)

### Access

- API endpoint
- Requires **domain hash token**

---

## 17. Domain-Scoped APIs

### Protected APIs

- List users for domain
- Get login logs
- Debug endpoints

### Authorization

- Requires token = hash(domain + secret)
- Verified server-side

---

## 18. Superuser Rules

- First user on a domain becomes superuser
- Superuser gets:
  - Debug access
  - Domain-level visibility

- No global admin UI required

---

## 19. Security Summary

- Shared secret never exposed
- All configs signed (JWT)
- Domain verification required
- No enumeration vectors
- Stateless tokens
- Short-lived secrets
- Standard crypto primitives only

---

## 20. Non-Goals (Explicit)

- No admin dashboard
- No local avatar storage
- No per-client OAuth secrets
- No user-visible error specificity
- No unsigned configs accepted

---

## 21. Output of This System

- Reusable OAuth popup
- One auth backend for all products
- Config-driven UI + security
- Minimal operational overhead
- Scales horizontally

---

## 22. Clarifications & Constraints

The following tighten ambiguities in the brief to prevent misinterpretation during implementation.

---

### 22.1 Config URL Fetching & Trust Boundary

- The OAuth entrypoint **always starts with a config URL fetch**
- The client provides a URL pointing to the signed JWT config
- The auth server fetches the config from that URL, verifies it, then proceeds
- Config is **never** POSTed directly, embedded in query params, or stored centrally on the auth server

---

### 22.2 JWT Audience / Issuer Expectations

- The config JWT is used for **config delivery only** — it is not a user token
- The config JWT does **not** require an `aud` claim
- `exp` is **optional** on config JWTs (configs are verified on every request, not cached by trust)
- Config trust is based on the verified JWT signature and exact `domain` / `config_url` hostname match
- Do not reuse user-token validation rules for config JWTs — they are separate concerns

---

### 22.3 Shared Secret Scope

- There is a **single global shared secret** for all clients
- There are **no per-client secrets**
- There is **no secret rotation UI**
- There are **no storage tables for secrets**
- The secret lives exclusively in environment variables on both the client backend and the auth server
- Superseded for domain-scoped bearer auth by the 2026-04 Admin Update above. Keep this historical scope in mind for remaining internal token/signing uses only.

---

### 22.4 Domain Verification Timing

- Domain verification is **deterministic and repeatable**
- It happens **on each auth initiation** — not once, not async, not cached
- There is no persistence of "verified domains"
- There is no retry logic or admin approval flow
- The domain is verified by checking the JWT config signature and matching the `domain` claim

---

### 22.5 Superuser Race Condition

- The first **successfully created** user row for a domain wins superuser status
- Race conditions are resolved at the **DB constraint level** (unique constraint, first insert wins)
- No locking, queues, or moderation flows
- Superuser assignment applies regardless of whether the first login is via social or email/password

#### Admin-domain bootstrap allowlist (optional)

- No allowlist is required. By default the **first** successful login on `ADMIN_AUTH_DOMAIN` bootstraps the initial `SUPERUSER` (the chicken-and-egg exception that lets a registration-disabled Admin panel gain its first operator).
- An **optional** allowlist is supported via the `ADMIN_BOOTSTRAP_EMAILS` env var (comma-separated emails):
  - **Unset / empty** — any first admin-domain login is accepted as superuser (default behaviour above).
  - **Set** — only a listed email may bootstrap the initial superuser; every other first login on the admin domain is blocked.
- The allowlist only gates the **initial** bootstrap on `ADMIN_AUTH_DOMAIN`. Once a `SUPERUSER` exists, the normal registration policy applies and the allowlist is irrelevant. Customer domains are never affected.

---

### 22.6 Social Login Email Trust

- Only **provider-verified emails** are accepted from social login providers
- If a social provider returns an unverified email, the login is **rejected**
- Facebook is the explicit exception when it supplies an email without a reliable verified-email signal: UOA sends a one-time code to that mailbox, completes the login only after the code is verified in the initiating browser, and binds Facebook's stable subject to the resulting UOA account. Later Facebook logins may use that binding only while the subject and UOA account match; a changed or unbound email requires fresh UOA mailbox proof. Facebook's email claim alone never authorizes an account merge.
- X sign-in is supported as an opt-in method (`x`) with OAuth 2.0 authorization code and S256 PKCE. UOA accepts only X's `confirmed_email` response. A missing confirmed address is rejected. The provider-visible state is a short nonce bound to signed, one-use browser cookies that retain the UOA state and PKCE verifier.
- This prevents account takeover via unverified email claims
- A product adding a **second account** for someone already signed in may send
  `prompt=select_account` on `GET /auth`. The social buttons forward it and Google then shows its
  account chooser instead of silently reusing the Google account the browser is signed into. It
  only selects a provider screen: every check above still applies, and an ordinary sign-in without
  it is unchanged. (Added 2026-09-28 for Nessie's multiple signed-in accounts.)

---

### 22.7 Avatar Update Policy

- The stored avatar URL is **overwritten on every login** with the latest from the provider
- No avatar history is kept
- No fallback storage
- No caching policy — the URL is simply stored and served as-is

---

### 22.8 Login Logs Retention

- Login log retention is **implementation-defined, but must be finite**
- No infinite retention
- No GDPR deletion workflows required at this stage
- A reasonable default (e.g. 90 days) should be configured and documented

---

### 22.9 2FA Recovery / Reset

- There are **no backup codes**
- There are **no admin overrides** for 2FA
- There are **no support workflows** for lost devices
- The only recovery path is **email-based 2FA reset**: user verifies email ownership, then 2FA is disabled so they can re-enroll
- **2026-12-26 enterprise clarification:** Managed enterprise identities (accounts linked to an external IdP identity or under a verified corporate email domain) cannot use mailbox-based 2FA reset (`Docs/Auth/enterprise-sso.md`); issuance is silently suppressed and consumption fails closed with `INDEPENDENT_REAUTH_REQUIRED`. Managed identities recover through the platform-admin disable endpoint (`POST /internal/admin/users/:userId/2fa/disable`).

---

### 22.10 Token Lifetimes

- Access token TTL: **implementation-defined, short-lived** (e.g. 15–60 minutes)
- Refresh token TTL: **implementation-defined, bounded** (1–90 days; default 30 days)
- Login-session chooser JWTs and 2FA challenge/setup JWTs are verified once for routing, then
  verified again with a fresh clock after the product-policy and user-epoch locks that guard their
  consuming action. Expiry while waiting on a lock must fail before chooser reads, invite changes,
  secret decryption, TOTP verification/enrollment, or authorization-code issuance.
- Silent reauth is allowed **server-side only** via the refresh-token grant
- Refresh tokens must be **opaque, hashed at rest, and rotated on every use**
- A just-rotated predecessor may recover the exact deterministic live successor
  for 120 seconds only when the product re-authenticates and supplies the exact
  original client context; policy is re-run and no new row is created
- Reuse after that response-loss window must revoke the entire token family and increment the
  user's access-token version. A corrupt successor chain whose family boundary cannot be trusted
  must fail closed by revoking all refresh state for that user and incrementing the same version.

---

### 22.11 Error Handling Philosophy

- **All auth failures return generic user-facing errors**
- The system must never leak:
  - "2FA failed"
  - "Wrong provider"
  - "Email already exists"
  - "Invalid password"
  - Or any other specific failure reason
- Internal logs may contain specifics; user-facing responses must not
- A single generic message such as "Authentication failed" is used for all error cases

---

### 22.12 User Scope

- The `user_scope` config property controls whether users are **global** or **per-domain**
- Default: `"global"`
- **Global** (`"global"`):
  - One user = one email across all domains
  - Password, 2FA, and profile are shared
  - Roles (superuser / user) are **per-domain** — a user can be superuser on domain A and normal on domain B
  - Logging into a new domain with an existing email reuses the same account
- **Per-domain** (`"per_domain"`):
  - Users are scoped to the domain they registered on
  - The same email on two different domains creates two separate user records
  - Password, 2FA, and profile are independent per domain
  - No cross-domain account sharing

---

### 22.13 OAuth Flow Type

- The OAuth flow uses the **authorization code flow**
- The popup redirects back to the client with a **code**
- The client backend exchanges the code for an access token (JWT)
- This is the standard, more secure approach
- The token is **never** returned directly to the frontend via the popup
- Clients must have a backend callback endpoint to complete the exchange
- The code exchange endpoint must require backend-only authorization (derived from the shared secret)
- The flow accepts an optional opaque **`state`** on the call that begins it and
  echoes it verbatim beside `code` on the final redirect, and beside `error` on a
  failed social callback. UOA never interprets the value. It is bound to the login
  for the whole flow — the `login_token` chooser capability, the 2FA challenge and
  enrolment bridges, the signed social state, and the signing continuation all
  carry it — and a later hop that presents a *different* value is refused, so no
  mid-flow step can retarget which `state` the callback will echo. `state` is
  optional and a request without it behaves exactly as before. **PKCE and `state`
  are not substitutes**: PKCE protects the code exchange, `state` protects the
  redirect binding against login-CSRF. Integrator instructions live in the `/llm`
  guide, §3.1 "Carrying CSRF state across the callback".

---

### 22.14 Public-client / MCP OAuth profile (2026-05 addition)

A second, **opt-in** OAuth profile is added alongside the config-JWT flow above, so
that standards-based public clients — in particular Model Context Protocol (MCP)
clients such as IDE/desktop/mobile AI assistants — can authenticate users without a
client-supplied config URL or a shared secret. It is served under a distinct
`/oauth/*` path family and **does not change the existing config-JWT flow** (§4, §5,
§22.1–§22.13), which remains the default. The config-JWT flow stays the only way to
reach the existing `/auth/*` endpoints.

**Explicit public-profile gate.** The public profile is disabled by default and
requires `MCP_OAUTH_PUBLIC_PROFILE_ENABLED=true`. A configured RS256 access-token
signing key by itself only enables token signing and `GET /oauth/jwks.json`; it
MUST NOT enable discovery, dynamic registration, authorize, login, or the public
PKCE token endpoint. Enabling the public flag also requires the signing key and
dedicated `MCP_OAUTH_DOMAIN`; invalid or incomplete configuration fails closed.

This profile **qualifies** specific rules above, scoped to `/oauth/*` only:

- **Config source (qualifies §22.1).** There is no client-supplied `config_url`.
  `/oauth/*` uses a single **first-party config** supplied to the auth service via
  environment (`MCP_OAUTH_*`): its `domain`, `enabled_auth_methods`, `ui_theme` and
  `language_config`. No config is fetched, POSTed, or trusted from the client. The
  config-JWT trust boundary (§22.1, §22.4) is untouched for `/auth/*`.
- **Registered public clients (qualifies §29 "minimal state" / §22.1 "never stored
  centrally").** Clients self-register via RFC 7591 Dynamic Client Registration
  (`POST /oauth/register`) and are stored as **`OAuthClient`** rows holding only a
  random public `client_id`, `redirect_uris`, and a label. There are **still no
  per-client secrets** (§22.3 preserved) — these are PKCE public clients
  (`token_endpoint_auth_method: none`). The only new central state is the
  redirect-URI allow-list per public client, which is the minimum required to make
  the redirect step safe.
- **Public token endpoint (qualifies §22.13).** `POST /oauth/token` performs the
  authorization-code (and refresh-token) grant with **PKCE only and no shared-secret
  / domain-hash authorization**, because public clients cannot hold a secret. PKCE
  S256 is mandatory (as it already is for code issuance). The shared-secret-gated
  `/auth/token` authorization-code and refresh-token grants are unchanged; §22.15
  adds one confidential, domain-authenticated grant alongside them.
- **Resource-bound RS256 access tokens (qualifies §14, §22.3).** Tokens issued by
  this profile are signed **RS256** with a dedicated auth-service access-token key
  (`MCP_OAUTH_ACCESS_TOKEN_*`) and carry an **`aud`** equal to the RFC 8707
  `resource` the client requested, so any resource server can validate them
  statelessly via the published access-token JWKS (`GET /oauth/jwks.json`) without
  the shared secret. This is **separate** from the HS256 client-domain tokens (§14)
  and from config-JWT verification (§22.2); the existing tokens and `/.well-known/jwks.json`
  (config keys) are unchanged. Discovery metadata is served per RFC 8414 at
  `GET /.well-known/oauth-authorization-server`.

Everything else (short-lived access tokens §22.10, opaque rotated refresh tokens,
generic error philosophy §22.11, 2FA, social login, user scope §22.12) applies to
this profile unchanged.

**Dedicated profile domain (security hardening).** `MCP_OAUTH_DOMAIN` is **required**
whenever this profile is enabled. It MUST be a dedicated first-party domain that is
**distinct from `ADMIN_AUTH_DOMAIN`** and from any customer domain. The auth service
**fails closed** (the whole `/oauth/*` flow errors) if `MCP_OAUTH_DOMAIN` is unset or
equals the admin domain — there is no fall back to the admin domain. This prevents an
MCP login from bootstrapping a `SUPERUSER` domain-role on the admin domain (which would
bypass the `ADMIN_BOOTSTRAP_EMAILS` control that only guards the Google social path).

**Resource allowlist (RFC 8707, confused-deputy mitigation).** The client-supplied
`resource` becomes the token `aud`, so it is validated against an optional allowlist
`MCP_OAUTH_RESOURCES_SUPPORTED` (comma-separated, case-sensitive resource-server URIs).
When a client supplies `resource`, it MUST exactly match one of the allowlisted values;
otherwise the request is rejected with `invalid_target` (HTTP 400). When the client
supplies no `resource`, the token `aud` falls back to the issuer as before. The
allowlist (when configured) is advertised in the RFC 8414 discovery metadata; when
unset, no unconstrained resource support is advertised.

### 22.15 Confidential subject-token exchange (2026-07 addition)

`POST /auth/token` also accepts a narrowly configured RFC 8693-style confidential
exchange. It exists for a trusted product backend to turn a short-lived,
source-signed UOA user assertion, optionally scoped to a team, into a
resource-bound RS256 access token. Nessie, DeepWater, DeepSignal, DeepTest, and
future products each authenticate this request with their own existing
per-domain app credential; a shared cross-product credential is forbidden. The
credential authenticates the app while the signed assertion carries user and
optional organisation/team context. This grant does not replace or alter the
authorization-code and refresh-token grants.

The caller must pass the normal verified `config_url` and per-domain hash bearer,
plus:

```json
{
  "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
  "subject_token": "<RS256 JWT>",
  "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
  "product": "nessie",
  "resource": "https://ledger.unlikeotherai.com",
  "scope": "ai.invoke billing.read"
}
```

The subject assertion is verified against the `jwks_url` published by the
already-verified source config JWT. That JWKS URL must use HTTPS, remain on the
source config domain, pass the public-destination SSRF checks, and contain the
assertion's RS256 `kid`. The assertion has an exact source-domain `iss` and
`source_domain`, exact `aud = PUBLIC_BASE_URL + "/auth/token"`, stable UOA `sub`,
non-empty `jti`, mandatory nonnegative integer `tv` (including epoch zero), and
`iat`/`exp` no more than 60 seconds apart. UOA locks the exact user and requires
`tv` to equal the live credential epoch; omission never defaults to zero. `active` is
optional so first-time or team-less product users can still be delegated.
When present it must be exactly `{ orgId, teamId }`, with both identifiers
non-empty; partial, null, or extra-field team objects are invalid.

An app-to-app chain uses the same endpoint without sharing app credentials. For
example, when Nessie has already obtained a UOA token whose audience is exactly
the DeepSignal API origin, DeepSignal authenticates the next exchange with
DeepSignal's own config and per-domain app credential and sends:

```json
{
  "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
  "subject_token": "<UOA-issued Nessie delegation for DeepSignal>",
  "subject_token_type": "urn:ietf:params:oauth:token-type:access_token",
  "product": "deepsignal",
  "resource": "https://ledger.unlikeotherai.com",
  "scope": "ai.invoke"
}
```

For this chained profile, UOA verifies its own RS256 `at+jwt` signature, exact
UOA issuer and expiry, and exact `aud = https://<authenticated DeepSignal config
domain>`. The inbound `source_domain` and `azp` must agree. `org` and `active`
are mandatory, must select the same organisation and team, and are never
replaced with DeepSignal-local tenancy. UOA revalidates the inbound source
product mapping and, for a nested chain, checks stable user/source-domain role,
ACTIVE organisation, and ACTIVE selected team under the ultimate signed origin
at the tail of `act`. It also resolves the immediate caller's separate mapping.
The requested scope must be allowed by that caller mapping and be a subset of
the inbound scope. The inbound token must also carry an explicit nonnegative
integer `tv`, including zero; UOA compares it with the locked live user epoch
and propagates that exact epoch into the narrowed token.

Delegation policy is DB-backed, not process configuration. Each mapping binds
one registered `ClientDomain` plus lowercase product identifier to one exact
HTTPS resource and a non-empty allowlist containing only `ai.invoke`,
`billing.read`, and/or `token.provision`. Token provisioning is a distinct,
explicit app capability and is never implied by `ai.invoke`.

`token.provision` authorises token provisioning against the product's own
HTTPS `resource`. It does not reach UOA's own `/org/*` surface; that surface
authenticates the domain pairing directly (§24.8) and accepts no resource
token. The domain-hash middleware retains the authenticated
`ClientDomain.id`, so another product's credential cannot select this mapping;
secret rotation remains valid because policy does not bind plaintext,
client-hash, digest, or an individual secret row. The request must name the
product, resource, and exact space-delimited scope subset. Unknown or disabled
mappings, disabled source domains, cross-domain/cross-product credentials,
inexact resources, duplicate/unsupported scopes, and scope widening all fail
closed. There is no singleton env fallback.

Superusers manage this allowlist through audited
`/internal/admin/confidential-delegations` list/create/update/delete endpoints.
Source domain and product are immutable after creation (delete and recreate to
rebind); resource, scope allowlist, and enabled state are mutable. API responses
and audit metadata contain policy only and never expose domain credential
material.

A source domain and product may hold one mapping per exact resource (the
unique key is source domain + product + resource), so one product can reach
several resources — for example Nessie reaching both Ledger and DeepCRM — each
under its own audited scope allowlist. The exchange resolves the mapping for
the exact requested resource and never borrows another resource's scopes.

The authenticated Admin panel exposes this policy under Settings → Delegation
mappings. It uses the existing same-origin admin session internally and never
asks an operator to copy, decode, or reveal a browser token. The visible
controls cover list, create, mutable-field update, enable/disable, and guarded
delete; domain/product immutability is explained in the edit form.

Before every issue, UOA re-resolves the current user and source-domain role.
When `active` is present, UOA additionally re-resolves the requested ACTIVE org
and team memberships. Unknown users, missing domain roles, and
removed/deactivated or cross-tenant selected teams fail closed.

**Refusal codes (2026-09 clarification).** The calling product must be able to
tell the person's problem from its own. A refusal caused by the subject's own
current state — a credential epoch (`tv`) that no longer matches, an unknown
user, a missing source-domain role, or a selected organisation/team no longer
available to them — is `403 TOKEN_EXCHANGE_SUBJECT_FORBIDDEN`, one code for all
of those reasons, and it is a production public error code: the body is exactly
`{"error":"Request failed","code":"TOKEN_EXCHANGE_SUBJECT_FORBIDDEN"}` and says
nothing about which reason applied, so the product can only ask the person to
sign in again. A refusal decided by the calling product's own request and
configuration — no enabled delegation mapping, scope widening, an assertion
without `active` where the product's team policy requires a team
(`TOKEN_EXCHANGE_TEAM_CONTEXT_REQUIRED`), or an `active` team where the product
supports none (`TOKEN_EXCHANGE_TEAM_CONTEXT_UNSUPPORTED`) — keeps the generic
production body. UOA decides these configuration refusals before any subject
lookup, so they are identical for every subject and cannot reveal whether a
user exists or what their epoch is. This is consistent with §22.11: the code
reaches only the domain-hash-authenticated product backend, never an end user.

Each verified source-signed JWT assertion is one-time. After the current user, source-domain role,
and any selected team pass validation, UOA atomically claims the
source-domain + `jti` in PostgreSQL before signing. Concurrent or later reuse of
that assertion is rejected, including across service instances. The replay row
retains only a SHA-256 digest of the source-bound `jti` through `exp` plus the
accepted clock tolerance, after which it is eligible for pruning. A source must
mint a fresh, unique `jti` for every exchange.

An access-token subject is instead reusable until its `exp`. This is required
for normal concurrent and multi-process MCP/API calls and does not weaken the
binding: only the app authenticated for the token's exact audience may exchange
it, and neither scope nor lifetime can widen.

The result is an at-most-five-minute RS256 access token using the §22.14 access-token
signing key and `GET /oauth/jwks.json`. It contains `iss`, resource `aud`, stable
`sub`, advisory `email`, `source_domain`, non-secret `azp` (immediate caller domain),
`product`, the exact requested `scope`, `jti`, `iat`, and `exp`. The issued scope
is never widened to the mapping's full allowlist. When a team was selected
it also contains the current `org` and selected `active`; both claims are
omitted together for an identity-only exchange.
For a chained exchange, the token never outlives the inbound token and includes
an RFC 8693 `act` chain preserving upstream source/product provenance (the first
Nessie→DeepSignal hop is
`{ "sub": "api.nessie.works", "product": "nessie" }`).
It deliberately contains no `client_id` and never copies the 64-character
domain-hash bearer credential. This grant issues no refresh token.

Confidential exchange does not use the legacy shared 10/minute/IP `/auth/token`
bucket. After domain-hash authentication it is limited to 600 exchanges per
source domain per minute; after the assertion signature is verified it is also
limited to 60 exchanges per source-domain user per minute. Invalid assertions
still consume the authenticated domain bucket.

---

**This brief is the single source of truth for implementation.**

---

## 24. Organisations, Teams & Groups

### 24.1 Feature Gate & Configuration

Organisation, team, and group behaviour is opt-in via the config JWT claim `org_features`.

The claim is optional and defaults to disabled. The object shape and defaults are:

```json
"org_features": {
  "enabled": false,
  "groups_enabled": false,
  "user_needs_team": false,
  "auto_create_personal_org_on_first_login": false,
  "allow_user_create_org": false,
  "backend_org_management": false,
  "pending_invites_block_auto_create": true,
  "max_teams_per_org": 100,
  "max_groups_per_org": 20,
  "max_members_per_org": 1000,
  "max_members_per_team": 200,
  "max_members_per_group": 500,
  "max_team_memberships_per_user": 50,
  "org_roles": ["owner", "admin", "member"],
  "team_roles": ["owner", "admin", "member"],
  "max_flags_per_app": 100,
  "scim_override_retention": "retain",
  "global_missing_flag_default": "disabled"
}
```

| Field                                     | Type                        | Default                        | Description                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                 | boolean                     | `false`                        | Whether org/team features are enabled for this domain                                                                                                                                                                                                                                                                                         |
| `groups_enabled`                          | boolean                     | `false`                        | Whether groups are enabled (requires `enabled: true`)                                                                                                                                                                                                                                                                                         |
| `user_needs_team`                         | boolean                     | `false`                        | On successful auth, ensure the user ends up in a team. Existing org members with zero teams get a personal team; users with no org get a new personal org plus default team.                                                                                                                                                                  |
| `auto_create_personal_org_on_first_login` | boolean                     | `false`                        | On **first** verified login only, if the user ends up without an org after invite/mapping resolution, create a personal org with them as owner (plus default team per 24.3). One-shot, not a self-heal. See 24.14.                                                                                                                            |
| `allow_user_create_org`                   | boolean                     | `false`                        | Whether end-users may create an organisation with their own access token or through eligible hosted SSO. `false` means org creation is admin-only (via Internal API or domain-hash). See 24.14.                                                                                                                                               |
| `backend_org_management`                  | boolean                     | `false`                        | Whether this domain's product backend may call `/org/*` with **no** `X-UOA-Access-Token`, authorised by the domain pairing alone (24.8). There is no acting user in that mode, so per-user org-role checks do not apply; every mutation is attributed to the backend in the org audit log. Leave `false` unless a backend genuinely needs it. |
| `pending_invites_block_auto_create`       | boolean                     | `true`                         | When `true`, a pending invite matching the user's email suppresses `auto_create_personal_org_on_first_login` so the user is offered the invite choice instead of being force-placed into a fresh org.                                                                                                                                         |
| `max_teams_per_org`                       | integer                     | `100`                          | Maximum teams per organisation (max 1000)                                                                                                                                                                                                                                                                                                     |
| `max_groups_per_org`                      | integer                     | `20`                           | Maximum groups per organisation (max 200)                                                                                                                                                                                                                                                                                                     |
| `max_members_per_org`                     | integer                     | `1000`                         | Maximum members per organisation (max 10000)                                                                                                                                                                                                                                                                                                  |
| `max_members_per_team`                    | integer                     | `200`                          | Maximum members per team (max 5000)                                                                                                                                                                                                                                                                                                           |
| `max_members_per_group`                   | integer                     | `500`                          | Maximum members per group (max 5000)                                                                                                                                                                                                                                                                                                          |
| `max_team_memberships_per_user`           | integer                     | `50`                           | Maximum teams a single user can belong to — also caps JWT size (max 200)                                                                                                                                                                                                                                                                      |
| `org_roles`                               | string[]                    | `["owner", "admin", "member"]` | Allowed org-level roles. Must always contain `"owner"`.                                                                                                                                                                                                                                                                                       |
| `team_roles`                              | string[]                    | `["owner", "admin", "member"]` | Allowed team-level roles — the mirror of `org_roles`, must always contain `"owner"`. Before this existed the three canonical roles were fixed in code; they are now only the default.                                                                                                                                                          |
| `member_invitable_team_roles`              | string[]                    | `[]`                              | Explicit non-owner team roles a non-manager may assign through a member-initiated invitation. `member_invites` decides whether the member may invite; this list independently decides the authority that invitation may grant. The omitted invitation role selects the first configured entry. Empty means a non-manager cannot create an invitation. |
| `capabilities`                            | string[]                    | absent                         | The consuming product's declared capability catalogue, mirrored here so `role_grants` can be validated against it. UOA's own names (`members.manage`, `teams.manage`, `organisation.manage`) are always valid on top of this list.                                                                                                                                    |
| `role_grants`                             | object                      | absent                         | `{ "org": { role: capability[] }, "team": { role: capability[] } }` — which roles hold which capabilities. Absent means the legacy default table (see below), which reproduces the pre-`role_grants` behaviour exactly.                                                                                                                        |
| `max_flags_per_app`                       | integer                     | `100`                          | Maximum feature flag definitions per App (max 500). Enforced at creation; existing flags unaffected if cap is lowered.                                                                                                                                                                                                                        |
| `scim_override_retention`                 | `"retain"` \| `"clear"`     | `"retain"`                     | Controls per-user flag override retention on SCIM hard-delete (`DELETE /scim/v2/Users/:id?hardDelete=true`). `"retain"` keeps overrides; `"clear"` deletes them. Soft-deprovision always retains overrides regardless of this setting.                                                                                                        |
| `global_missing_flag_default`             | `"enabled"` \| `"disabled"` | `"disabled"`                   | Default response when a flag key is queried but not defined in the App at all. Consuming apps always get a boolean — never an error.                                                                                                                                                                                                          |

- `enabled = false` (or omitted): all `/org/*` and `/internal/org/*` endpoints return `404`, access tokens omit `org` claims.
- `groups_enabled = false`: group read/write paths return `404`.
- `org_roles` and `team_roles` **must include `"owner"`** — Zod validation rejects configs without it.
- `max_*` values are enforced on write paths; invalid values reject the config.
- `role_grants` is validated at config load and fails loud: every role key must be in the matching
  vocabulary (`org_roles` / `team_roles`), every capability name must be in `capabilities` or in
  UOA's own catalogue, `"owner"` may not appear at all, and an unrecognised scope key is rejected.
  Nothing is partially applied — an invalid table rejects the whole config.

Follow the same Zod pattern as `2fa_enabled` and `user_scope` in `ClientConfigSchema` — an optional field with defaults:

```typescript
org_features: z.object({
  enabled: z.boolean().default(false),
  groups_enabled: z.boolean().default(false),
  user_needs_team: z.boolean().default(false),
  auto_create_personal_org_on_first_login: z.boolean().default(false),
  allow_user_create_org: z.boolean().default(false),
  backend_org_management: z.boolean().default(false),
  pending_invites_block_auto_create: z.boolean().default(true),
  max_teams_per_org: z.number().int().positive().max(1000).default(100),
  max_groups_per_org: z.number().int().positive().max(200).default(20),
  max_members_per_org: z.number().int().positive().max(10000).default(1000),
  max_members_per_team: z.number().int().positive().max(5000).default(200),
  max_members_per_group: z.number().int().positive().max(5000).default(500),
  max_team_memberships_per_user: z.number().int().positive().max(200).default(50),
  org_roles: z
    .array(z.string().min(1).max(50))
    .refine((roles) => roles.includes('owner'), { message: 'org_roles must include "owner"' })
    .default(['owner', 'admin', 'member']),
  team_roles: z
    .array(z.string().min(1).max(50))
    .refine((roles) => roles.includes('owner'), { message: 'team_roles must include "owner"' })
    .default(['owner', 'admin', 'member']),
  capabilities: z.array(z.string().trim().min(1).max(100)).optional(),
  role_grants: z
    .object({
      org: z.record(z.string().min(1).max(50), z.array(z.string().trim().min(1).max(100))).optional(),
      team: z.record(z.string().min(1).max(50), z.array(z.string().trim().min(1).max(100))).optional(),
    })
    .strict()
    .optional(),
  max_flags_per_app: z.number().int().positive().max(500).default(100),
  scim_override_retention: z.enum(['retain', 'clear']).default('retain'),
  global_missing_flag_default: z.enum(['enabled', 'disabled']).default('disabled'),
})
  .optional()
  .default({
    enabled: false,
    groups_enabled: false,
    user_needs_team: false,
    auto_create_personal_org_on_first_login: false,
    allow_user_create_org: false,
    backend_org_management: false,
    pending_invites_block_auto_create: true,
    max_teams_per_org: 100,
    max_groups_per_org: 20,
    max_members_per_org: 1000,
    max_members_per_team: 200,
    max_members_per_group: 500,
    max_team_memberships_per_user: 50,
    org_roles: ['owner', 'admin', 'member'],
    team_roles: ['owner', 'admin', 'member'],
    max_flags_per_app: 100,
    scim_override_retention: 'retain',
    global_missing_flag_default: 'disabled',
  });
```

#### Reserved Role: `"owner"`

The `"owner"` role has system-level semantics: only owners can delete organisations, transfer ownership, and change member roles. The `org_roles` array must always include `"owner"`.

`"owner"` and `"admin"` are the only system-interpreted roles for service-level permissions. All other role strings in `org_roles` are product-defined — stored and included in JWTs but carry no system-level permissions.

> **Superseded for UOA's own gates by `role_grants` (24.1a).** Since wave 1 of
> `Docs/plans/2026-08-16-configurable-roles-and-capabilities.md`, `"admin"` is not hard-coded
> anywhere in UOA's team/roster gates: it is simply the one non-owner role the *default* grant
> table happens to name. A domain that grants a custom role `members.manage` gives it real
> authority inside UOA; a domain that grants `"admin"` nothing takes it away. `"owner"` remains
> genuinely reserved — mandatory in both vocabularies, structurally holding every capability, and
> barred from the grant table so a config can never lock its own recovery role out.

#### 24.1a Capabilities and the grant table

UOA gates its own team surfaces on **capability names**, not role strings. Its catalogue is closed
and compiled in (`API/src/services/role-grants.ts`):

| Capability | Scope | What it gates |
| --- | --- | --- |
| `members.manage` | org + team | Roster mutation. **Org:** add a member, remove one, deactivate and reactivate a membership. **Team:** add/remove members, change a member's team role, create/revoke invitations and invite links, read the PII-bearing invited list. |
| `teams.manage` | org + team | The team object itself: create, rename, re-slug, change join policy or icon, upload/remove the team avatar, delete. |
| `organisation.manage` | **org only** | The organisation object itself: rename (and with it the slug), the member-invites policy, the team icon. The gates that check it never read a `TeamMember` row, because administering a team must not confer authority over the tenant containing it — a `role_grants.team` entry naming it is inert, never an escalation. |

**What is deliberately not a capability.** A short list stays structural, so no configured table can
reach it: deleting an organisation, transferring its ownership and changing an org member's role
require the acting user to **be** `Organisation.ownerId`; granting or removing the `"owner"` role
requires the actor to hold it (`owner` is the one fixed role); and billing management is an
*authority verdict* UOA computes from state only UOA holds — `BillingOrgResponsibility` and the
assignment scope — never a grant. See §4 of the plan document for the verdict/grant split.

Resolution, in full:

1. `"owner"` — org or team — holds every capability at the scope it stands in. Structural, not
   configured.
2. Any other role is looked up in `role_grants[scope]`. Missing role, missing table, unknown
   string: **the empty set**. There is no default role and no coercion to `member`.
3. A team answer is the **union** of the org-role grants and the team-role grants. An
   org-scope grant of a team-scope capability therefore reaches down into every team of the org.
4. An action with no team to stand in — creating one — can only be authorised by an org-scope
   grant.

**The legacy default table**, used whenever `role_grants` is absent (i.e. every domain that has
not opted in):

```json
{ "org": { "admin": ["members.manage", "teams.manage", "organisation.manage"] },
  "team": { "admin": ["members.manage", "teams.manage"] } }
```

The two scopes differ by one entry on purpose: `organisation.manage` is org-scope only, and a team
`admin` never had — and must not gain — authority to rename the organisation containing their team.

That reproduces the effective behaviour of the predicates it replaced. The one deliberate
difference is stated in 24.1b.

#### 24.1b Behaviour change: a team admin administers their own team

Before wave 1, the roster/team-mutation gate read the **org** membership and nothing else, so a
team `owner` or `admin` could not add, remove or re-role members of the very team they
administered, nor rename or delete it — only an org owner/admin could. That contradicted the
design intent that a team admin is self-sufficient for its own members, and it is now corrected:
these gates resolve the capability over the union of org- and team-scope standing.

For a domain with no `role_grants`, this is the **only** observable change. Everything else —
org owner/admin reach-down, plain members refused, backend mode (`X-UOA-Access-Token` omitted)
holding every capability — answers exactly as before. Team creation stays org-scoped, because
there is no team to stand in yet.

#### 24.1c The org-scope gates (follow-up, no behaviour change)

Wave 1 moved the **team** gates onto the table and left three org-scope services still comparing
`role === 'owner' || role === 'admin'`, because they did not receive the domain config at all. They
now resolve capabilities too: `members.manage` for the org roster
(`POST/DELETE /org/organisations/{orgId}/members/{userId}` and the `deactivate`/`reactivate`
lifecycle) and `organisation.manage` for `PUT /org/organisations/{orgId}`.

`config` is threaded from the routes into `removeOrganisationMember`,
`deactivateOrganisationMember` and `reactivateOrganisationMember`, which did not take it. Every one
of these gates reuses the ACTIVE membership row it had already loaded for its own reasons, so the
new resolution costs no extra query and cannot disagree with the row the service then acts on.

**Nothing observable changes for any domain**, with or without a `role_grants` table: the legacy
default gives org `admin` all three capabilities, and the owner-only invariants listed in 24.1a
(delete, ownership transfer, member-role change, granting/removing `owner`) never moved. Equivalence
is pinned exhaustively — every role × scope × capability in `API/tests/unit/role-grants.test.ts`, and
every role × gate in `API/tests/unit/organisation.service.capabilities.test.ts`.

#### 24.1d Guests (2026-12-17)

A **guest** is an external person admitted to chosen teams of one organisation and to nothing else
in it. It is the second fixed role beside `owner` (`role-grants.ts` `GUEST_ROLE`), and a domain opts
in by naming `guest` in **both** `org_roles` and `team_roles`. Config load refuses `guest` on one side
only, without `member` in `org_roles`, in `role_grants` or in `member_invitable_team_roles`.

- **Granted by a manager's named invitation only.** `teamRole: "guest"` is accepted on the single
  member-initiated `POST .../teams/{teamId}/invitations` from a `members.manage` holder. Bulk
  invitations, invite links, role editors, add-member calls, access requests and automatic joins
  are refused it (`normalizeTeamRole` / `ensureOrgRole`).
- **Org standing.** Accepting gives a new or re-admitted org membership the org role `guest`; an
  ACTIVE org membership keeps its role. Any full team membership lifts an org guest to `member`,
  held once in the database by trigger `team_member_lifts_org_guest` rather than restated on the
  ~15 paths that write team memberships. A full invitation accepted by an ACTIVE guest of that team
  upgrades the team role. Nothing lowers anyone to guest. Removing a person's last full team
  membership leaves their org role unchanged; dropping it to `guest` is deliberately not automatic
  (open follow-up).
- **Reach.** A guest holds no capability at any scope, whatever the table says. An org guest is
  refused by every `/org/organisations/{orgId}` route (`org-role-guard.ts`) and every team service
  (`resolveAndAuthorizeTeamOrg`), and may not invite others. Org owners and admins keep their
  org-derived role in a team where they also hold a guest row.
- **What it may read: named people.** A guest works with people, so its product has to be able to
  show who they are. `GET .../teams/{teamId}/members?subject_ids=` answers an org guest for a team
  the calling product invited it to, while that membership is ACTIVE, with the named people only: no
  email, no telephone number, and a `total` of the named ones (`requireOrgRoleOrNamedRosterGuest`,
  `assertNamedGuestRosterRead`). `GET .../teams/{teamId}/people/{userId}/avatar` answers it with one
  such person's picture on the same terms. Which people it names is the product's decision. Without
  `subject_ids` it stays a 403, so a guest never learns who else is in the team. Backend mode is no
  substitute: it stops at organisations the calling product created.
- **Issuing product only.** Every invitation records the product that created it
  (`team_invites.issuer_domain`), and acceptance copies it onto a guest membership
  (`team_members.guest_domain`). Guest memberships and guest invitations are visible only to that
  product, same-domain or `all_active_memberships`, and to no other, the organisation's own product
  included: org context, first login, the hosted chooser, the team directory, team-scope checks and
  pending invitations (`guest-membership.ts`). The issuing product need not own the organisation; a
  resend keeps the original issuer. A product that never asked for guests never sees one. (Until
  2026-12-20 the anchor was the organisation's own domain, so a guest invited by a product serving
  another product's organisation could accept but never sign in. Migration
  `20261220230000_guest_issuing_product` adds the columns without a backfill, so a guest row from
  before it is visible to no product until the person is invited again.)
- **Recognising the standing.** Invitations take an optional `clientReference` (unique per team
  among actionable invitations; a repeat create with it is a no-op; carried onto a resend). `GET
  /org/me` reports `guestInvitation: { inviteId, clientReference }` on a guest's `team_directory`
  entry: the newest invitation the person accepted into that team.
- **Supersedes §4.8 of `Docs/plans/2026-07-07-slack-style-login-and-membership.md`.** That design
  reserved `TeamMember.isGuest`. A flag on the team row alone would leave the org row saying
  `member`, so every product reading only the org role would treat the guest as a full member; the
  role carries the standing at both scopes instead, and the column stays unused.

Also fixed on the way: both invitation create paths treated a REMOVED team membership as "already a
member" and silently created no invitation, contradicting acceptance, which re-admits REMOVED rows.

---

### 24.2 Database Schema

> **Note:** The `Organisation.domain` field described below has been superseded. See `Docs/Research/api-changes-rebac.md §1` — the `domain` field is removed in the ReBAC model; orgs are no longer tied to a single client domain. Auto-enrolment is handled via `OrgEmailDomainRule` instead.

Add the following models to `API/prisma/schema.prisma`. Follow existing conventions: `cuid()` IDs, `snake_case` table/column mapping, `@@map()` on all models, `createdAt`/`updatedAt` timestamps.

#### Organisation

```prisma
model Organisation {
  id        String   @id @default(cuid())
  domain    String
  name      String   @db.VarChar(100)
  slug      String   @db.VarChar(120)
  ownerId   String   @map("owner_id")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  owner   User         @relation("OrgOwner", fields: [ownerId], references: [id], onDelete: Restrict)
  members OrgMember[]
  teams   Team[]
  groups  Group[]

  @@unique([domain, slug])
  @@index([domain])
  @@index([ownerId])
  @@map("organisations")
}
```

- `ownerId` is a direct reference to the owning user. `onDelete: Restrict` prevents deleting a user who owns an org — ownership must be transferred first.
- `slug` is URL-safe, unique per domain (see 24.4).

#### OrgMember

```prisma
model OrgMember {
  id        String   @id @default(cuid())
  orgId     String   @map("org_id")
  userId    String   @map("user_id")
  role      String   @default("member")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  org  Organisation @relation(fields: [orgId], references: [id], onDelete: Cascade)
  user User         @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([orgId, userId])
  @@index([userId])
  @@map("org_members")
}
```

- `role` is validated against `org_roles` config on write only. On read, return whatever is stored.
- `updatedAt` tracks role change timestamps.

#### Team

```prisma
model Team {
  id          String   @id @default(cuid())
  orgId       String   @map("org_id")
  groupId     String?  @map("group_id")
  name        String   @db.VarChar(100)
  description String?  @db.VarChar(500)
  isDefault   Boolean  @default(false) @map("is_default")
  createdAt   DateTime @default(now()) @map("created_at")
  updatedAt   DateTime @updatedAt @map("updated_at")

  org     Organisation @relation(fields: [orgId], references: [id], onDelete: Cascade)
  group   Group?       @relation(fields: [groupId], references: [id], onDelete: SetNull)
  members TeamMember[]

  @@unique([orgId, name])
  @@index([orgId])
  @@index([groupId])
  @@map("teams")
}
```

- If a group is deleted, its teams become ungrouped (`onDelete: SetNull`).
- `isDefault` marks the auto-created default team. One per org.

#### TeamMember

```prisma
model TeamMember {
  id        String   @id @default(cuid())
  teamId    String   @map("team_id")
  userId    String   @map("user_id")
  teamRole  String   @default("member") @map("team_role")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  team Team @relation(fields: [teamId], references: [id], onDelete: Cascade)
  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([teamId, userId])
  @@index([userId])
  @@map("team_members")
}
```

- `teamRole`: `lead` or `member`. Validated at application layer. **⚠ SUPERSEDED:** `api-changes-rebac.md §1` replaces this with `TeamRole` enum (`owner | admin | member`); `lead` is removed and migrated to `admin`.

#### Group

```prisma
model Group {
  id          String   @id @default(cuid())
  orgId       String   @map("org_id")
  name        String   @db.VarChar(100)
  description String?  @db.VarChar(500)
  createdAt   DateTime @default(now()) @map("created_at")
  updatedAt   DateTime @updatedAt @map("updated_at")

  org     Organisation  @relation(fields: [orgId], references: [id], onDelete: Cascade)
  teams   Team[]
  members GroupMember[]

  @@unique([orgId, name])
  @@index([orgId])
  @@map("groups")
}
```

#### GroupMember

```prisma
model GroupMember {
  id        String   @id @default(cuid())
  groupId   String   @map("group_id")
  userId    String   @map("user_id")
  isAdmin   Boolean  @default(false) @map("is_admin")
  createdAt DateTime @default(now()) @map("created_at")
  updatedAt DateTime @updatedAt @map("updated_at")

  group Group @relation(fields: [groupId], references: [id], onDelete: Cascade)
  user  User  @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([groupId, userId])
  @@index([userId])
  @@map("group_members")
}
```

#### User Model Changes

Add relations to the existing `User` model:

```prisma
ownedOrgs     Organisation[] @relation("OrgOwner")
orgMembers    OrgMember[]
teamMembers   TeamMember[]
groupMembers  GroupMember[]
```

---

### 24.3 Organisation

> **Note:** The "one org per domain" constraint and domain-based org scoping below predates the ReBAC model. `api-changes-rebac.md §1` removes `Organisation.domain` — orgs are no longer tied to a single client domain. Auto-enrolment via `OrgEmailDomainRule` replaces domain-scoped org membership. Implementers should follow `api-changes-rebac.md §1–3` for the current model.

> **Shipped step (2026-08-17):** `Organisation.domain` still exists, but it is now the **origin** domain — the product that created the org — and no longer scopes who may manage it. On `/org/organisations/:orgId/**` a user-token call resolves the org by id and is gated by the token's `org` claim plus live membership, so one organisation is usable from every UOA-integrated product. Backend / domain-hash-only calls remain scoped to the origin domain. See the clarification under §24.8.

- An organisation belongs to a **domain** and is the top-level tenant concept.
- A domain can have **multiple organisations**.
- A user belongs to **exactly one organisation** per domain (with global `user_scope`, the same person could belong to different orgs on different domains).
- The user who creates an organisation becomes its **owner** (tracked via `ownerId`).
- Every organisation has a **default team** created automatically at org creation time (see 24.5).
- Creating an org: in one transaction, create the org, add the creator as owner (`OrgMember` with role `"owner"`), and create the default team — named after the organisation — with `isDefault: true`.

#### Owner-Only Operations

- Delete the organisation
- Transfer ownership (`POST /org/organisations/:orgId/transfer-ownership`)
- Change a member's org role

#### Ownership Transfer

`POST /org/organisations/:orgId/transfer-ownership` accepts
`{ newOwnerId: string, previousOwnerRole?: string }`. In a transaction:

1. Verify `newOwnerId` is an existing org member.
2. Set `Organisation.ownerId` to the new owner.
3. Set the new owner's `OrgMember.role` to `"owner"`.
4. Set the old owner's `OrgMember.role` to the demotion target resolved below.

> **The demotion target follows `org_roles` (24.1a).** Step 4 was a literal `"admin"` write, which
> was true while `admin` was in every vocabulary and wrong once `org_roles` became per-domain: a
> domain configured `["owner","member","registrar"]` got an `OrgMember.role` outside its own
> vocabulary — unmentionable by `role_grants`, so the demoted owner silently held nothing, and
> rejected by `ensureOrgRole` on every later write, so they could not be re-roled through a
> validated path either.
>
> `previousOwnerRole` names the role the outgoing owner is left with. It is validated against this
> domain's `org_roles` exactly as `PUT .../members/:userId` validates a role change, and `"owner"`
> is refused with a generic 400 — the endpoint's contract is a demotion, and naming `"owner"` would
> move `ownerId` while leaving the outgoing owner structurally holding every capability.
>
> Omitted, UOA resolves it: `"admin"` whenever the vocabulary still contains that role at any
> position — byte-identical to the old write for every domain that keeps it — and otherwise the
> vocabulary's **first non-owner entry**, the domain having authored that order. A vocabulary of
> nothing but `"owner"` has no demotion target and the transfer is refused with a generic 400
> rather than writing a role the config would reject back. Resolution happens before any write, so
> a refusal never leaves ownership half-transferred.

#### User Removal Lifecycle

When removing a user from an org (`DELETE /org/organisations/:orgId/members/:userId`), the service must within one fail-closed transaction:

1. Lock exact user-global, then `(userId, domain)`, then the organisation membership and all of that user's team memberships in the org.
2. Tombstone the `OrgMember` and `TeamMember` rows as `REMOVED`; delete the org's `GroupMember` rows, which have no lifecycle status.
3. Revoke every scoped refresh-token family for the exact `(userId, orgId)` across all issuing product domains.
4. Revoke same-domain refresh rows as compatibility for legacy sessions that carry no org/team scope.

Deactivation uses the same locks and atomic revocation while writing `DEACTIVATED`. Reactivation or re-add never restores a revoked refresh family; the user must sign in again.

**Re-invitation after removal (2026-09-14).** Accepting a fresh, valid team invitation is a re-add:
under the same ordered membership locks it flips the person's `REMOVED` organisation row and the
invited team's `REMOVED` row back to `ACTIVE` in the acceptance transaction. The organisation role
becomes `member` — a role held before removal is never restored — and the team role comes from the
invitation. The reactivated seats count against the organisation, team and per-user membership
limits exactly like new rows, other tombstoned team rows stay `REMOVED`, and each reactivated row
is audited (`member.reactivated`, `team_member.added` with `reactivated: true`). `DEACTIVATED` is an
administrative suspension, not a tombstone of a past membership: an invitation never lifts it and
acceptance is refused with the public code `MEMBERSHIP_DEACTIVATED`. An invitation already accepted
never reactivates anything on replay.

#### Sole Owner Deletion

`Organisation.ownerId` has `onDelete: Restrict`. A user who is the sole owner of an org cannot be deleted — ownership must be transferred first.

#### Organisation Membership Uniqueness

The `@@unique([orgId, userId])` on `OrgMember` prevents duplicate membership within one
organisation. A user may belong to more than one organisation on the same domain, so membership
and invitation flows must check the target `orgId`, not any sibling organisation on the domain.

#### Member Addition: No Email-Based Lookup

To prevent email enumeration (consistent with Section 11), the member addition endpoint accepts a **userId**, not an email. The consuming product looks up user IDs through its own means (e.g., the existing `/domain/users` endpoint). If the userId does not exist or does not belong to the domain, the endpoint returns a generic error.

---

### 24.4 Slug Rules

Organisation slugs are derived from the `name` field:

- **Allowed characters:** lowercase alphanumeric and hyphens (`[a-z0-9-]`)
- **Pattern:** `/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/` (start and end with alphanumeric)
- **No consecutive hyphens**
- **Minimum length:** 2 characters
- **Maximum length:** 120 characters
- Unicode characters transliterated to ASCII before slugifying
- **Reserved slugs** that must be rejected: `admin`, `api`, `internal`, `me`, `system`, `settings`, `new`, `default`
- **Collision resolution:** an organisation a person creates is **refused** with `ORG_SLUG_TAKEN` when its address is taken — derived from the name or chosen — and never suffixed (see "Choosing versus deriving" below). Only a personal organisation the system creates during sign-in, with nobody at a form to ask, appends a random 4-character alphanumeric suffix (e.g., `my-org-a7f3`), trying up to 10 times. Do NOT use incrementing numeric suffixes (avoids leaking org count).
- Slugs are **regenerated** when the org name is updated via `PUT /org/organisations/:orgId`.

#### Tenant Subdomain Contract (2026-08)

The organisation slug is the canonical tenant subdomain label. It is unique per
client domain, so a product may route a selected tenant to
`<organisation.slug>.<its-tenant-base-domain>`. A team also has a slug for
team navigation, but it is only unique within its parent organisation and
must never be used as a DNS tenant key.

For a hosted SSO flow with `login_flow.team_selection: "auto"` and
`org_features.allow_user_create_org: true`, the team chooser may create
a new organisation directly. Creation includes the default team and
the selection/code continuation in one transaction. The scoped access token
then carries `active.tenantSlug`, sourced from the organisation slug; consumers
must tolerate its absence on a legacy token issued before this addition.

#### Team Subdomain Clarification (2026-09)

An addition to the contract above, not a change to it. Products asked whether a
team can have a subdomain of its own. It can, and the rule that a team slug is
never a tenant key still holds, because the team label sits **beneath** the
organisation's:

```
<team.slug>.<organisation.slug>.<product tenant base domain>
     e.g.  design.acme.nessie.works
```

The organisation label remains the tenant key and stays unique per client
domain. The team label is only ever interpreted relative to an organisation
already identified by the label to its right, which is exactly the scope
`@@unique([org_id, slug])` guarantees. Two organisations may therefore both hold
a `design` team, and neither may hold the tenant address of the other.

A flat `<team.slug>.<base domain>` remains forbidden. It would require team
slugs to be unique per client domain, which they are not, and making them so
would mean machine-renaming every organisation's default team but one — the
opposite of a label somebody chose.

**Slug rules are now DNS rules.** Both labels are validated as DNS labels
(`packages/slug`): 2–63 octets rather than 120, `[a-z0-9]` with interior
hyphens, no doubled hyphen — which is also how every `xn--` A-label is refused
— and no all-numeric label. Reserved words are enforced in the service rather
than the database, because a product extends the list through its signed config
(`hostnames.reserved_labels`) and a database constraint would freeze it.

**Choosing versus deriving.** A slug a person typed is validated and refused
with a reason, never silently rewritten — handing back `acme-k4f2` to somebody
who asked for `acme` is the failure this rule exists to prevent. The same holds
when the person typed only a name (2026-09): the address derived from it is
refused with `ORG_SLUG_TAKEN` when another organisation on the domain holds it,
so the person picks another name. Only a personal organisation the system
creates by itself during sign-in — nobody is at a form to ask, and refusing
would fail the sign-in — disambiguates a taken or reserved label with a random
four-character suffix. Team slugs, unique only inside their organisation, keep
deriving with a suffix.

**A rename does not move an address.** Renaming an organisation or a team leaves
its slug alone; changing the address is a separate, deliberate write. Before
this, renaming an organisation re-derived its slug, so correcting a typo in a
company name silently relocated that tenant's hostname.

#### Team Redirect Template Clarification (2026-11)

An addition to section 6.6, not a change to it. `redirect_urls` is still matched
byte-for-byte, and a sign-in still names one of its entries. A product whose
teams live at their own addresses could not list those addresses, because they
are made at runtime from labels UOA owns, so it received every code on one
shared page and then moved the browser to the team's address with a second
handoff of its own.

The signed config may now declare `login_flow.team_redirect`:
`{ redirect_url, template }`. `redirect_url` is one of `redirect_urls`.
`template` is an `https` URL with `{org}` as the whole left-most host label,
directly under the `redirect_url` host, and optionally `{team}` as one whole
path segment. A sign-in that asks for exactly that `redirect_url` and finishes
inside a team receives its authorization code at the template filled with the
team's organisation and team slug. The code is bound to the filled address, and
the token exchange presents it. A sign-in with no team, or whose organisation
label is ambiguous for the product, receives the registered `redirect_url`
unchanged.

The template can only name a direct subdomain of a host the product already
registered, the labels come from UOA's rows and never from the request, and an
invalid template rejects the config. It grants no membership or access.

The ordinary team chooser no longer lists organisation sign-in settings. A
product opens those for one organisation with `management_org_id`.

The hosted sign-in page no longer offers "Expired account? Request access" to
everybody. The renewal screen opens only after a correct password on an expired
account (`ACCOUNT_EXPIRED`).

---

### 24.5 Team Semantics

- An org has many teams.
- Team constraints:
  - `name`: max 100 chars, unique within org
  - `description`: optional, max 500 chars
  - `isDefault`: boolean
- Team membership role is separate from org role:
  - Allowed values: `member` (default), `lead` **⚠ SUPERSEDED by `api-changes-rebac.md §1`** — canonical enum is `owner | admin | member`; `lead` is removed
  - `lead` is a display/routing designation — not an access control role (pre-ReBAC; now replaced by `admin`)
- Every org member must belong to at least one team.
  - On org membership add, user is auto-added to the default team.
- If `org_features.user_needs_team = true`, successful auth must self-heal users with no team membership:
  - If the user already belongs to an org on the domain but has zero teams, create a personal team named `"{user name}'s team"` and add them as `lead`. **⚠ SUPERSEDED:** `lead` is replaced by `admin` per `api-changes-rebac.md §1`.
  - If the user does not belong to any org on the domain, create a new personal org for them, create a default personal team named `"{user name}'s team"`, and place them there.
  - Resolve this during authorization-code exchange, before refresh-token creation. If placement
    creates a team, validate and persist its exact org/team IDs and emit them as `active`;
    never create or switch teams during ordinary refresh rotation. A recognized product reuses one
    exact eligible cross-product team and fails closed on an ambiguous set rather than
    creating a product-domain duplicate.

#### Default Team

- When an org is created, a team with the organisation's own name is auto-created with `isDefault: true` (it was "General" before 2026-09; existing teams keep their names).
- When a user is added to an org, they are auto-added to the default team.
- The default team **cannot be deleted**.
- The default team can be renamed but `isDefault` cannot be changed.
- A user cannot be removed from their last team — remove them from the org instead. The exception
  is an org guest (§24.1d): removing a guest from the last team it was invited to also removes
  its organisation membership and revokes its sessions for the organisation, because a guest has
  no standing in the organisation apart from those teams.
- Removing a user from a non-final team tombstones that exact team membership and, in the same
  transaction, revokes every scoped refresh-token family for `(userId, teamId)` across all issuing
  product domains. Other-team sessions remain valid, and re-adding the membership does not restore
  revoked families.

#### Team Membership Constraints

- `max_members_per_team` from config
- `max_team_memberships_per_user` from config
- User cannot be removed from their final team membership
- Team CRUD restricted to owner/admin roles
- `PUT` on team **cannot change `isDefault` or `groupId`** — group assignment is internal-only

---

### 24.6 Group Semantics (Enterprise Option)

- Groups are optional — only active when `groups_enabled` is `true`.
- An org can have many groups; max is `max_groups_per_org`.
- A team belongs to **at most one group** (nullable — teams can be ungrouped).
- Group membership stores `is_admin` per user. This flag has no auth-level behaviour — it is persisted for consuming products.
- Group reads are available to any org member via the `/org/` API.
- **All group write operations are system-admin-only** — accessed through the Internal API (`/internal/org/`), not user-facing endpoints.

---

### 24.7 Access Token JWT Changes

> **⚠ SUPERSEDED by `Docs/Research/api-changes-rebac.md §5`.** The token shape defined below (flat `org` object, `teams: string[]`, `org_role`, `team_roles: {}`) is pre-ReBAC and no longer canonical. The canonical shape uses a nested `orgs[]` array with `uoaRole`, `customRole`, `uoaRoleInherited`, and `method` fields. When implementing, use `api-changes-rebac.md §5` as the authoritative source. The content below is preserved for historical context only.

When `org_features.enabled` is `true` and the user belongs to an org, the access token includes an `org` claim:

```json
{
  "sub": "user_abc",
  "email": "user@example.com",
  "domain": "app.example.com",
  "client_id": "hash_xyz",
  "role": "user",
  "org": {
    "org_id": "org_abc",
    "org_role": "admin",
    "teams": ["team_1", "team_2"],
    "team_roles": { "team_1": "lead", "team_2": "member" },
    "groups": ["group_a"],
    "group_admin": ["group_a"]
  },
  "iss": "unlike-other-authenticator",
  "iat": 1706742000,
  "exp": 1706745600
}
```

| Claim             | Type     | Description                                          |
| ----------------- | -------- | ---------------------------------------------------- |
| `org.org_id`      | string   | Organisation ID                                      |
| `org.org_role`    | string   | User's org role                                      |
| `org.teams`       | string[] | Team IDs (capped at `max_team_memberships_per_user`) |
| `org.team_roles`  | object   | Map of team_id to team role                          |
| `org.groups`      | string[] | Group IDs (only when `groups_enabled`)               |
| `org.group_admin` | string[] | Groups where user has `is_admin = true`              |

- If user has no org on this domain, the `org` claim is **omitted entirely** (not null, not empty — absent).
- JWT size grows linearly with memberships. `max_team_memberships_per_user` (default: 50) caps this. With 50 teams and 20 groups, expect ~4-5KB additional payload. Consuming products may need to increase reverse proxy header buffer sizes.
- JWT `org` claims are populated at issuance time, not updated mid-session. Changes require re-authentication (consistent with Section 22.10).
- Every refresh decision takes PostgreSQL transaction locks for exact user-global and then
  `(userId, domain)`, then re-reads the opaque-token row. Scoped rotation subsequently takes the canonical
  organisation-then-team membership locks before creating a replacement. Org lifecycle writers
  take the same session lock before membership locks, so legacy unscoped rotation is linearized as
  well: refresh-first leaves a replacement for the writer to revoke, while lifecycle-first is seen
  by the refresh re-read and creates none. Exact org/team revocation remains independent of the
  issuing product domain.
- Reuse of an already-rotated token revokes its whole family while holding that session lock. UOA
  commits the revocation before returning the normal opaque `INVALID_REFRESH_TOKEN` response, so
  the current replacement remains dead and concurrent rotation cannot escape.
- Family logout performs the same opaque lookup/lock/re-read and atomically commits its family
  revocation with the `tokenVersion` increment. Password reset, verify-email password binding, and
  every 2FA reset/disable path take user-global before credential mutation, then commit all-domain
  refresh revocation and `tokenVersion` in the same admin transaction. Either race order therefore
  leaves no replacement or newly valid access token after recovery completes.
- **Refresh token + org claims:** Refresh tokens may carry the exact optional `orgId` / `teamId`
  selected (or newly placed) for the session. Rotation preserves and revalidates that scope before
  signing the next `active` claim; it fails closed instead of silently dropping, switching, or
  creating a team. The wider display-only `org` claim is re-resolved from current database
  state on each issuance.

#### Implementation

- Modify `signAccessToken()` in `token.service.ts`: add optional `org` parameter to the existing flat params.
- Modify `AccessTokenClaimsSchema` in `access-token.service.ts`: add optional `org` Zod schema. Update `AccessTokenClaims` type and the hand-mapped return in `verifyAccessToken()`.
- Modify `exchangeAuthorizationCodeForAccessToken()`: query org context via `org-context.service.ts` when `org_features.enabled`.

---

### 24.8 Authentication & Middleware

The `/org/` endpoints use a **dual-auth pattern**: domain hash token for backend identity + user access token for user identity.

#### Required on All `/org/` Endpoints

1. `?domain=<domain>` query parameter (same pattern as `/domain/*`)
2. `?config_url=<config_url>` query parameter (config verified on every request)
3. Domain hash bearer token in `Authorization` header

#### User Identity

For endpoints needing user context, the access token goes in `X-UOA-Access-Token` header (already redacted in Fastify logger config). A product backend that does not retain that token may instead send its one-minute `X-UOA-Subject-Assertion`; UOA verifies the assertion against the product JWKS and re-resolves the caller's authentication epoch and exact ACTIVE org/team membership before returning or acting. The two user credentials are mutually exclusive. The `Authorization` header carries the domain hash token.

`X-UOA-Access-Token` carries exactly one token profile: the HS256 user access
token issued by the login flow. `X-UOA-Subject-Assertion` is a separate,
short-lived product assertion rather than another access-token shape.

#### Backend mode — no user token at all

The header is **optional**. When it is absent, the domain pairing above (items
1–3: `?domain=`, `?config_url=` with a verified signed config, and the
domain-hash bearer) is the authorisation on its own — it already proves "this is
the backend for domain X", and it is the only authentication `GET
/org/organisations`, the bulk branch of `POST .../teams/:teamId/invitations`, and
the access-request family have ever had.

`GET /org/organisations` and the `/org/organisations/:orgId/teams/:teamId/access-requests*` family are **backend-only**: there is no acting user for them to scope to (`GET /org/me` is the user-scoped read). They therefore REFUSE a present `X-UOA-Access-Token` (or `X-UOA-Subject-Assertion`) with `401 ACCESS_TOKEN_NOT_ALLOWED` — valid, malformed or blank alike — rather than ignoring one, and require `org_features.backend_org_management: true` like every other tokenless `/org/*` call. (During the staged rollout, the access-request family logs violations under `ORG_ACCESS_REQUESTS_BACKEND_MODE=warn` before enforcing.)

Backend mode is **opt-in per domain** via `org_features.backend_org_management`
(default `false`). While the flag is `false`, a missing `X-UOA-Access-Token` is
`401 MISSING_ACCESS_TOKEN` exactly as before. The flag is not a new credential:
it is a second secret in the path, because the config JWT that carries it is
signed with the partner's own private key, which is distinct from the domain-hash
bearer.

`requireOrgRole` grants backend mode only when all three hold, each re-checked
inside the guard rather than inferred from the order of the preValidation array:

1. the domain-hash guard ran and passed (`request.domainAuthClientDomainId`);
2. a config JWT was verified, and its `domain` — never the raw `?domain=` — is
   what the call binds to (a differing `?domain=` is `400 DOMAIN_MISMATCH`);
3. that verified config sets `org_features.backend_org_management: true`.

The header is optional only in the sense that it may be **absent**. A header that
is _present but blank_ — `""`, spaces, a tab, a newline — is a malformed
credential, not an omitted one, and is `401 MISSING_ACCESS_TOKEN`. This matters
because the realistic integration is a product BFF that attaches the domain-hash
bearer server-side and forwards the end user's session token: for an anonymous
visitor that token is the empty string, and treating it as "omitted" would
promote an anonymous visitor to the tenant's backend. A repeated
`X-UOA-Access-Token` header is refused for the same reason. Only a genuinely
missing header selects backend mode. `POST .../teams/:teamId/invitations`, whose
dual-mode branch predates backend mode, follows the identical rule, as does
`DELETE .../teams/:teamId/invitations/:inviteId` (invitation revocation — user
mode allows an org/team owner/admin or the invite's original inviter; backend
mode requires the `backend_org_management` opt-in like every other tokenless
`/org/*` mutation).

**Team invitations have one live row per address, and never grant ownership.**
At most one *actionable* invitation — unaccepted, undeclined, unrevoked, and
approval not `DENIED` — exists per `(team, lower(email))`. That is a partial
unique index, not an application convention, so two concurrent invites to the
same address can no longer both land; inviting an address that already holds one
revokes the previous invitation as `REPLACED` and reports `resent_existing`.
Terminal invitations are untouched and accumulate as history.

An invitation may grant any role in the domain's `team_roles` vocabulary
**except `owner`**. Ownership of a team comes from direct membership management,
never from an emailed invitation: `owner` implicitly holds every capability at
its scope (see the capability table above), and an invitation would hand that to
whoever controls a mailbox. The rail names `owner` specifically rather than an
enumerated `member|admin` list, so a domain that defined its own roles invites
into them normally. The database enforces the `owner` half; the per-domain
vocabulary half is application-side, because the database cannot see a config.

Accepted, declined, and revoked are mutually exclusive terminal states,
acceptance pairs its timestamp with the accepting user, and an accepted
invitation is never still awaiting or refused approval. One pure module owns
these rules together with the derived `status`, so what a product reads and what
gates a transition are the same decision. Resending requires an actionable
invitation whose approval is settled — an expired one is resendable, since that
is how it gets a fresh token and window; a revoked or unapproved one is not.

**There is no acting user in backend mode.** Checks that are about the acting
user (org owner/admin, team manager, "must be an ACTIVE member") therefore do not
apply — the pairing already proves authority over the whole tenant, which
outranks any one member's role. Checks that are _not_ about the acting user are
unchanged and apply to both modes: org-belongs-to-domain, the last-owner guard,
membership and team caps, exact-organisation membership uniqueness, and "cannot leave your last
team".

##### Checks deliberately dropped in backend mode

"About the acting user" is easy to state and easy to under-read, so the specific
org-level checks that **do not run** in backend mode are listed here rather than
left to be discovered by reading the diff. Each is intentional under "the domain
backend is the tenant authority", and each is pinned by a test:

| Check (user mode)                                       | Backend mode | Why                                                                                                                           |
| ------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Only the **owner** may change a member's role           | not enforced | The rule protects members from each other. The backend is not a member.                                                       |
| Only the **owner** may delete the organisation          | not enforced | Same. The last-owner guard, which is not an actor check, still applies to member removal.                                     |
| `org_features.allow_user_create_org` gates org creation | not enforced | The flag governs whether **end users** may self-serve a team. It says nothing about the domain asking on its own behalf. |

Everything else in the "not about the acting user" list above genuinely does
apply to both modes.

Where a route needs to name a user it takes one explicitly — `owner_user_id` on
`POST /org/organisations`, `userId` on the member routes. Nothing is inferred.

A named user must belong to the calling domain, and **existence is not that
check**. `user_scope` defaults to `global`, so in a default deployment every
`users` row has `domain: null` and is visible on every domain — platform
superusers included. `owner_user_id` therefore requires the named user to hold a
`DomainRole` on the calling domain, which is the row login itself writes. On the
user path the owner _is_ the acting user, whose access token was already proven
to belong to this domain, so nothing extra is required there.
`GET /org/me` and `POST /org/organisations/:orgId/teams/:teamId/join` are _about_
the acting user, so they remain user-mode only and still return
`401 MISSING_ACCESS_TOKEN`.

Domain isolation is absolute in both modes: every handler resolves the
organisation as `(orgId, verified domain)` through `resolveOrganisationByDomain`,
so another domain's `:orgId` is a plain 404, and every transaction still sets the
RLS `app.domain` / `app.org_id` GUCs. `app.user_id` is simply empty in backend
mode, which only narrows the RLS predicates (it appears solely as an additive
owner-of / member-of branch on every `/org` table).

> **Clarification (2026-08-17) — shared organisations.** The paragraph above now
> describes **backend mode only**. One organisation must be usable by every
> UOA-integrated product, so on the `/org/organisations/:orgId/**` management
> surface a **user-token** call resolves the organisation by **id alone**
> (`resolveOrganisation`), gated by the access token's `domain` matching
> `?domain=`, its `org.org_id` claim matching `:orgId`, and live ACTIVE
> membership / capability in that org. `organisations.domain` keeps its meaning
> as the **origin** domain — the product that created the org — and still owns
> the slug namespace (`@@unique([domain, slug])`), exact-organisation membership
> uniqueness, backend-mode ownership, and invite
> email identity. It is simply no longer an authorization predicate for user
> calls. **Backend / domain-hash-only mode stays origin-domain-scoped**, enforced
> once in `acceptDomainBackendCaller` (`middleware/org-role-guard.ts`): an
> `:orgId` created on another domain is the same plain 404 it always was. The
> access-request family below keeps the strict `(id, domain)` resolver, its RLS
> policies being domain-bound. No schema, index, trigger, or RLS change.

The access-request admin routes are part of "every handler". They were the one
family that resolved its target from `access_requests.target_org_id` /
`target_team_id` in the caller's **own signed config** and never re-resolved it
against the calling domain — which is not a tenant boundary, because the caller
authors that config. They now resolve org by `(id, domain)` and team by
`(id, orgId)` like everything else, and the `access_requests` RLS policies
require the row's organisation to sit on `app.domain` so the two layers are
independent.

Backend mode sets a fourth RLS GUC, `app.domain_backend`, derived **only** from
the guard's own acceptance decision. Two policy branches are gated on it —
"the domain's backend may see its own domain's organisations" (which is what
makes `GET /org/organisations` return rows at all) and the equivalent for
`org_members` (which lets backend management inspect memberships across the
domain). A signed-in user never sets it, so user-mode visibility is unchanged.

Membership is unique only within its exact organisation. Before the September
2026 clarification, the database also had a partial index named
`org_members_one_active_org_per_domain` over `(user_id, domain) WHERE status =
'ACTIVE'`; migration `20260901090000_allow_multiple_organisations_per_user`
removes that retired cross-organisation constraint. `org_members.domain` remains
derived from `organisations.domain` for domain-scoped policy and audit queries.

Because a backend-initiated mutation has no user to attribute, it is recorded in
`OrgAuditLog` with `actorUserId: null` plus the reserved `uoa_actor` metadata key
`{ "via": "domain_backend", "source_domain": "…" }`. Rows without that key were
made by a user directly. `actorUserId` and `uoa_actor` are mutually exclusive: a
row claiming both a user and the backend performed one mutation is rejected
before it can be written.

Every backend-reachable mutation writes such a row — organisation
create/update/delete, ownership transfer, team create/update/delete,
access-request approve/reject, and the membership and invite actions that already
did. On the access-request routes, `reviewedByUserId` is a caller-supplied label
and never becomes `actorUserId`. An audit write that fails after its mutation has
committed does not fail the request (the mutation really happened), but it is
logged as a distinct `org_audit_log_write_failed` event rather than swallowed.

> **`uoa_actor` shape change — for operators and log consumers.** Rows written by
> the removed confidential-provisioning path carried a wider object including
> `product` and `chain`. The current shape is exactly
> `{ "via": "domain_backend", "source_domain": "…" }`. Historical rows keep the
> old shape and are not backfilled, so anything reading `uoa_actor` must tolerate
> extra keys on rows predating this change and must not require `product`/`chain`
> to be present.

#### Middleware Chain

```
Request
  → config-verifier.ts       (fetch & verify config, attach to request)
  → requireDomainHashAuthForDomainQuery  (verify Authorization bearer)
  → org-features.ts          (check config.org_features.enabled → 404 if disabled)
  → org-role-guard.ts        (extract X-UOA-Access-Token, verify, check org role)
  → Route handler
```

For org creation: `org-role-guard.ts` must not require an org role (user has no org yet). It only verifies the access token is valid and the domain matches.

#### Cross-Domain Validation (IDOR Prevention)

- `org-role-guard.ts` must verify the `domain` claim in the user's access token matches `?domain=`.
- Service layer must verify that any org in the URL path belongs to the `?domain=` domain.
- Every operation must verify the full ownership chain: domain → org → team/group → member.

#### Error Pattern

All errors use `AppError` from `utils/errors.ts`. The global error handler returns only `{ error: "Request failed" }`. No status-specific messages that leak information.

---

### 24.9 API Endpoints (User-Facing)

#### Organisation Management

| Method | Endpoint                                       | Description                            | Who can call                                                              |
| ------ | ---------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| POST   | `/org/organisations`                           | Create org (auto-creates default team) | Any authenticated user (must not already belong to an org on this domain) |
| GET    | `/org/organisations/:orgId`                    | Get org details                        | Any org member                                                            |
| PUT    | `/org/organisations/:orgId`                    | Update org name/slug                   | Owner, Admin                                                              |
| DELETE | `/org/organisations/:orgId`                    | Delete org and all nested data         | Owner only                                                                |
| GET    | `/org/organisations/:orgId/members`            | List org members (paginated)           | Any org member                                                            |
| POST   | `/org/organisations/:orgId/members`            | Add user to org (by userId)            | Owner, Admin                                                              |
| PUT    | `/org/organisations/:orgId/members/:userId`    | Change member's org role               | Owner only                                                                |
| DELETE | `/org/organisations/:orgId/members/:userId`    | Remove member (cascades team/group)    | Owner, Admin (cannot remove last owner)                                   |
| POST   | `/org/organisations/:orgId/transfer-ownership` | Transfer ownership                     | Owner only                                                                |

#### Team Management

| Method | Endpoint                                                  | Description                      | Who can call   |
| ------ | --------------------------------------------------------- | -------------------------------- | -------------- |
| GET    | `/org/organisations/:orgId/teams`                         | List teams (paginated)           | Any org member |
| POST   | `/org/organisations/:orgId/teams`                         | Create team                      | Owner, Admin   |
| GET    | `/org/organisations/:orgId/teams/:teamId`                 | Get team details + members       | Any org member |
| PUT    | `/org/organisations/:orgId/teams/:teamId`                 | Update name/description          | Owner, Admin   |
| DELETE | `/org/organisations/:orgId/teams/:teamId`                 | Delete team (not default)        | Owner, Admin   |
| POST   | `/org/organisations/:orgId/teams/:teamId/members`         | Add user to team                 | Owner, Admin   |
| PUT    | `/org/organisations/:orgId/teams/:teamId/members/:userId` | Change team role                 | Owner, Admin   |
| DELETE | `/org/organisations/:orgId/teams/:teamId/members/:userId` | Remove from team (not last team, except a guest's) | Owner, Admin   |

#### Group Management (Read-Only)

Returns `404` if `groups_enabled` is `false`.

| Method | Endpoint                                    | Description                         | Who can call   |
| ------ | ------------------------------------------- | ----------------------------------- | -------------- |
| GET    | `/org/organisations/:orgId/groups`          | List groups (paginated)             | Any org member |
| GET    | `/org/organisations/:orgId/groups/:groupId` | Get group details + teams + members | Any org member |

#### Domain Admin

| Method | Endpoint             | Description                         | Who can call          |
| ------ | -------------------- | ----------------------------------- | --------------------- |
| GET    | `/org/organisations` | List all orgs on domain (paginated) | Domain hash auth only |

#### User Context

| Method | Endpoint  | Description                                        | Who can call           |
| ------ | --------- | -------------------------------------------------- | ---------------------- |
| GET    | `/org/me` | Current user's org context and team directory | Any authenticated user |

The additive `org.team_directory[]` directory follows the same server-owned product team policy as
the hosted chooser. It is domain-scoped by default. A verified product mapped to
`all_active_memberships` receives every ACTIVE team the caller may enter, so a product sidebar
never silently shows a smaller switcher than UOA's chooser. Cross-product entries expose no other
product's login-recency data (`lastLoginAt` remains `null`). Every entry carries the owning
`orgId`/`orgName` for organisation grouping and a non-null public `avatarImageUrl` resolving the
team's uploaded image, proxied `iconUrl`, or generated fallback without client credentials. If the
caller has no same-domain organisation, a recognized product's exact team-scoped access token
anchors the complete legacy `org_id`/role/team block to its selected `active.orgId` after a live
policy and membership recheck; `team_directory[]` still contains every authorized membership and
each row's own `orgId`/`orgName` is authoritative for grouping. An unscoped token never selects an
arbitrary cross-domain organisation. `org.team_directory[]` is a separate field from the legacy
`org.teams[]`, which stays an array of team IDs keying `org.team_roles`.

The legacy fields return the same structure as the JWT `org` claim but always reflect current
database state.

#### Seamless Team Switching (2026-08)

A product backend switches an existing renewable session only through
`POST /auth/token` with the exact custom grant
`urn:unlikeotherai:params:oauth:grant-type:team-switch` and body
`{ refresh_token, organization_id, team_id }`; `operation_id` is not accepted.
The target must be an exact ACTIVE org/team pair from the same server-owned
team policy used by the directory. UOA holds the product-policy and refresh
session locks, validates source then target memberships, resolves target 2FA and
signature policy, and writes one deterministic target-scoped successor. The
refresh family carries the original authorization code's completed-TOTP proof
unchanged; legacy families default to no proof. Ordinary refresh always preserves
scope and same-scope switch is a non-consuming no-op conflict.

For 120 seconds an exact retry may recover only a successor chain that retains
the requested target. Any competing grant/target or later scope change returns
non-consuming/non-revoking `409 TEAM_SWITCH_CONFLICT`; post-grace predecessor
use always takes the existing theft-revocation path. Production also exposes
non-oracular `403 TEAM_NOT_AVAILABLE` and `403 INTERACTION_REQUIRED` so the
product can refresh its directory or restart interactive authorization without
learning which membership/policy check failed. After domain-client authentication succeeds,
invalid sources return the stable `401 INVALID_REFRESH_TOKEN` code without distinguishing the
underlying reason; client-authentication failures remain generic 401 responses.
Those 403 outcomes apply before a switch edge commits. If an exact response-loss retry proves the
edge already committed but its target membership, 2FA, or signature policy no longer passes, UOA
retires only that family and returns authenticated `401 INVALID_REFRESH_TOKEN`; it returns no target
access token, does not revoke sibling families, and does not increment the global user epoch.

---

### 24.10 Internal API

Group management and team-to-group assignment are system-admin-only. System admins are backend services, not human users.

#### Authentication

1. `?domain=<domain>` query parameter
2. Domain hash bearer token in `Authorization` header
3. `?config_url=<config_url>` query parameter
4. **No user access token** — machine-to-machine calls

The domain hash token represents full system trust. Any backend possessing the shared secret is implicitly a system admin.

#### Middleware Chain

```
Request
  → config-verifier.ts                     (fetch & verify config)
  → requireDomainHashAuthForDomainQuery    (verify domain hash)
  → org-features.ts                        (check enabled)
  → groups-enabled.ts                      (check groups_enabled → 404 if disabled)
  → Route handler
```

No `org-role-guard.ts` — no user in the request.

#### Endpoints

| Method | Endpoint                                                             | Description                           |
| ------ | -------------------------------------------------------------------- | ------------------------------------- |
| POST   | `/internal/org/organisations/:orgId/groups`                          | Create group                          |
| PUT    | `/internal/org/organisations/:orgId/groups/:groupId`                 | Update group                          |
| DELETE | `/internal/org/organisations/:orgId/groups/:groupId`                 | Delete group (teams become ungrouped) |
| POST   | `/internal/org/organisations/:orgId/groups/:groupId/members`         | Add group member                      |
| PUT    | `/internal/org/organisations/:orgId/groups/:groupId/members/:userId` | Toggle is_admin                       |
| DELETE | `/internal/org/organisations/:orgId/groups/:groupId/members/:userId` | Remove group member                   |
| PUT    | `/internal/org/organisations/:orgId/teams/:teamId/group`             | Assign/unassign team to group         |

#### Team-Group Assignment

`PUT /internal/org/organisations/:orgId/teams/:teamId/group` accepts `{ groupId: string | null }`. `null` ungroups the team. Must verify:

1. Team belongs to the org.
2. Group (if provided) belongs to the same org.
3. `groups_enabled` is `true`.

#### Security Note

The internal API must never be exposed to end users. In production, these endpoints should be network-restricted (VPC, API gateway). The authenticator does not enforce network-level restrictions.

---

### 24.11 Pagination & Rate Limiting

#### Pagination

All list endpoints support cursor-based pagination:

- Query parameters: `?limit=50&cursor=<last_id>`
- Response: `{ data: [...], next_cursor: "..." | null }`
- Default limit: 50, maximum: 200

#### Rate Limiting

Extend `rate-limiter.ts` for `/org/` routes:

- Org creation: 5 per user per domain per hour
- Member addition: 100 per org per hour
- Team creation: 50 per org per hour
- Read endpoints: standard API rate limits

---

### 24.12 Operational Lifecycle

#### Enabling on an Existing Domain

When `org_features` is enabled on a domain with existing users, none belong to an org. The authenticator does not migrate. The consuming product must:

1. Prompt users to create or join organisations.
2. Handle missing `org` JWT claim gracefully.
3. Optionally use the Internal API to pre-create orgs.

#### Disabling After Orgs Exist

Setting `enabled: false` hides all org endpoints (`404`) and omits `org` JWT claims. **Existing data is NOT deleted.** Re-enabling restores access. For permanent removal, delete orgs via API before disabling.

#### `org_roles` Config Changes

If `org_roles` changes and existing members have roles no longer in the list, those members retain their stored role. The consuming product must bulk-update roles if needed. Validation is write-only — the JWT contains whatever role is stored.

---

### 24.13 Constraints

1. **Completely generic.** No product-specific concepts.
2. **Backwards compatible.** Existing flows unchanged when `org_features` is absent.
3. **No admin dashboard.** The hosted SSO may create a user's first team when explicitly enabled; it is not an admin dashboard.
4. **Refresh tokens are backend-only.** Never expose them to browser JavaScript or local storage.
5. **Existing security rules apply.** Generic errors, no enumeration, no leakage.
6. **File size limit: 500 lines.**
7. **Follow existing code patterns.** See `token.service.ts`, `domain-role.service.ts`, `domain-hash-auth.ts`.
8. **Prisma only.** No raw SQL. Use transactions for multi-step mutations.
9. **Slug rules.** A person-created organisation's taken address is refused, not suffixed; where a suffix is used it is random, not incrementing (see 24.4).
10. **Deletion cascades.** Org deletion cascades teams, groups, memberships. Team deletion cascades memberships (cannot delete default). Group deletion sets `groupId = null` on teams.
11. **`org_roles` must include `"owner"`.** Validated on write, not read.
12. **One org per user per domain.** Enforced at application layer.
13. **Every user in at least one team.** Auto-added to default team on join.
14. **Group writes are internal-only.** Via `/internal/org/`.
15. **Member addition by userId, not email.** No enumeration.
16. **IDOR prevention.** Verify full ownership chain: domain → org → team/group → member.

---

### 24.14 First-Login Behaviour & Capabilities

On successful **first** verified login — email-password registration after verifying, or first-time social login — the authenticator always creates the `User` record. It **never** auto-creates an organisation or team unless the config explicitly opts in. The consuming product drives onboarding UX using capabilities echoed in the auth response.

"First login" is defined as the authentication that transitions the user from nonexistent to created. It runs exactly once per user and MUST NOT re-run on subsequent logins.

#### Precedence (highest → lowest)

Apply exactly one branch on first verified login:

1. **Matching pending invite.** If an invite for this email exists → surface in `firstLogin.pending_invites`. Do not auto-place, do not auto-create. The client UI presents the invite choice.
2. **Matching `registration_domain_mapping`.** If the email domain matches a configured mapping rule → add as `member` to the mapped org + team (and default team if no team specified).
3. **`auto_create_personal_org_on_first_login: true`.** Create a personal org with the user as `owner` (default team created alongside per 24.3). Skipped if branch 1 matched and `pending_invites_block_auto_create: true`.
4. **None of the above.** User record exists; no org, no team, no memberships. Client renders onboarding based on `firstLogin.capabilities`.

`user_needs_team` (24.1) is **orthogonal**: it runs on every successful interactive authorization
as a self-heal, not just first login. First-login behaviour runs once; `user_needs_team` remains
applicable to later interactive logins, but never runs during refresh rotation.

#### Design notes

- There is no `auto_create_default_team_on_first_login` flag. Teams only exist under orgs, and every org gets a default team at creation (24.3). A standalone flag is meaningless.
- There is no separate `allow_user_create_team` flag. Team-create permission derives from org role (`owner` / `admin`); a user with no org has no team to create.
- `auto_create_personal_org_on_first_login` creates the org inside the same transaction as the `User` row where possible, matching the ownership-atomicity requirement in 24.3.

#### Auth Response Addition: `firstLogin`

The authorization-code exchange response (`POST /auth/token`) gains an optional `firstLogin` block. **One-shot**: present only on the access token response immediately following first-login user creation. Subsequent refresh-token exchanges and re-logins MUST omit it.

```json
{
  "access_token": "...",
  "refresh_token": "...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "firstLogin": {
    "memberships": {
      "orgs": [{ "orgId": "...", "role": "member" }],
      "teams": [{ "teamId": "...", "orgId": "...", "role": "member" }]
    },
    "pending_invites": [
      { "inviteId": "...", "type": "team", "targetId": "...", "targetName": "..." }
    ],
    "capabilities": {
      "can_create_org": false,
      "can_accept_invite": true
    }
  }
}
```

- `memberships` reflects state **after** precedence rules ran (mapping placements and auto-create included).
- `capabilities.can_create_org` echoes `org_features.allow_user_create_org` for the caller's domain. The client MUST treat this as authoritative and NOT re-derive from config — the server stays in control.
- `capabilities.can_accept_invite` is `true` iff `pending_invites` is non-empty.
- Empty `memberships` + empty `pending_invites` + `can_create_org: true` is the "create your own team" entrypoint — client renders org-creation flow.
- If `org_features.enabled: false`, `firstLogin` is omitted entirely (no memberships, no capabilities concept).

#### Write-Path Gate

`POST /org/organisations` enforces `allow_user_create_org`:

- Caller is system-admin (Internal API or domain-hash auth) → allowed unconditionally.
- Caller is an end-user (bearer access token) → allowed iff `org_features.allow_user_create_org: true` for the caller's domain config. Otherwise returns the standard generic error.

This lets pre-provisioned B2B tenants disable self-service org creation while still allowing admin-driven onboarding via `/internal/org/`.

Hosted SSO uses the same gate through `POST /auth/create-organisation`, but only
after a verified login bridge and only with `login_flow.team_selection:
"auto"`. It creates and selects the user's first team atomically, rather
than issuing an unscoped code for a client-side creation flow.

##### Creating a further team inside an existing organisation

An organisation is the level above a team, and adding a team to an org
you already run is a different action from creating your first org. It has its
own gate, `org_features.allow_user_create_team` (default `false`), and its own
hosted-SSO route, `POST /auth/create-team` — the sibling of
`/auth/create-organisation`, with the same verified-bridge and
`team_selection: "auto"` preconditions.

- The chooser payload carries `creatable_orgs: [{ orgId, orgName }]` — the
  organisations the caller may add a team to. As with `can_create_org`, the
  client MUST treat this as authoritative and not re-derive it.
- An org appears there iff the domain set `allow_user_create_team` **and** the
  caller is an ACTIVE `owner`/`admin` of it — the same standing
  `POST /org/organisations/:orgId/teams` requires. `/auth/create-team` re-checks
  both, plus `max_teams_per_org`, so the list only decides what to offer.
- The creator is added to the new team as team `admin`; the team is
  then selected and the login finalized in the same transaction that claims the
  bridge token.
- The hosted chooser uses one card-corner creation control and a popup rather
  than an inline form on a team row. When more than one server-authorized
  destination is available, it presents the exact `creatable_orgs` values in an
  organisation selector. It may offer the separate “new organisation” target
  only for the existing `can_create_org` first-team capability; the client
  must never invent an org id.
- Both hosted chooser creation routes may receive optional `join_policy` of
  `HIDDEN`, `INVITE_ONLY` (the default), or `OPEN_TO_ORG`. `HIDDEN` is the
  private choice: it is not discoverable and only invitees can find it. The
  other policies retain their ordinary team-policy behaviour. These are a
  deliberately limited hosted-chooser subset; other policies remain managed by
  the organisation API.
- Unlike the first-team entrypoint, this is **not** limited to users with no
  memberships: a user who already belongs to teams is exactly who needs it.
  It is still bounded by the chooser being shown at all — a user with exactly one
  ACTIVE team and no pending invites auto-skips the chooser (§11.2) and creates
  teams through the product instead.

##### Multiple organisation creation and membership (2026-09 clarification)

`allow_user_create_org` permits an eligible user to create a **new organisation**, not only
their first one. In the hosted team chooser, the custom destination dropdown combines the
server-authorized `creatable_orgs` with a `Create a new organisation` option whenever this
capability is true. Selecting an existing value creates a team there; selecting the new value
creates an organisation and its default team. The browser never supplies an arbitrary existing
organisation id, and both paths re-authorize on the server before writing.

Accordingly, one user may hold ACTIVE memberships in multiple organisations with the same origin
domain. This supersedes the one-org-per-user-per-domain statements in §§24.3, 24.8, 24.9, 24.13,
and the earlier 24.14 wording. The database no longer has a cross-organisation active-membership
unique index; the existing unique membership per exact `(orgId, userId)` remains. Invitations and
direct membership additions use that exact-organisation uniqueness, so joining one organisation
does not prevent joining another. A single-team chooser auto-skips only when there is neither a
new-organisation option nor an authorised existing-organisation destination to create in.

##### App-specific team choice\n\nA registered product can set the signed login flow team interface to family or work.\nThe verified chooser uses the product’s classification of the eligible UOA organisation and\nteam references. The app’s chooser shows only matching teams and pending invitations.\nIf the person has no matching team and creation is enabled, they can create an organisation\nand its first team here. A family uses an internal address and invitation-only membership.\nThe token response confirms the app interface for the exact selected team.\n\n##### Emailed invitation validity and failure copy (2026-09 clarification)

An emailed team invitation is valid for exactly 24 hours from its send or resend. The durable
`TeamInvite.expiresAt` and the linked `VerificationToken.expiresAt` use that same deadline class;
the email token must never expire earlier than the invitation shown on a member-management
surface. Re-inviting the same pending address or using the explicit resend action creates a fresh
invitation/token pair and restarts the complete 24-hour window.

The hosted invitation journey has exactly two failure presentations. A known invitation whose
email-token or invitation deadline elapsed says **Invitation expired** and asks the recipient to
request a new invitation. Every other unusable state—including malformed or unknown tokens,
config mismatch, prior use, acceptance, decline, replacement, revocation, approval denial, and
credential-epoch mismatch—says only **Invitation invalid**. These classifications are private to
the mailbox-bound HTML journey; product API refusals retain their generic non-enumerating bodies.
This supersedes the earlier 30-day emailed-invitation window and revoked-specific hosted copy.

Copy update (2026-09-22): the two presentations keep exactly this classification, but their
titles now speak to the recipient — **This invitation has expired** and **This invitation can’t
be used** — and both point the recipient at the person who invited them. The invitation email
and the landing page name the inviter by display name when UOA knows it (never by address); the
decline and accepted pages address the invitee as "you" and name no inviter.

#### Examples

- **Restaurant SaaS (self-service).** `auto_create_personal_org_on_first_login: true`, `allow_user_create_org: true`. New user signs up → immediately owns an org → can invite staff. No client-side "create org" screen needed.
- **Enterprise product (admin-provisioned).** `registration_domain_mapping` covers `@acme.com` → Acme org; `allow_user_create_org: false`; `auto_create_personal_org_on_first_login: false`. Employees auto-land in Acme; cannot fork side-orgs.
- **Marketplace (invite-first).** All auto-create flags `false`, `allow_user_create_org: true`, `pending_invites_block_auto_create: true`. Default users land empty. Invitees see the invite; uninvited users see "Create your team" and call `POST /org/organisations` explicitly.

---

## 25. Task Breakdown by Phase

Each task references the line number(s) where the relevant specification lives in this document.

---

### Phase 1: Project Foundation & Core Server

| #   | Task                                                                  | Ref (line) |
| --- | --------------------------------------------------------------------- | ---------- |
| 1.1 | Initialize project repository, package manager, and base dependencies | L5–16      |
| 1.2 | Set up server framework (API-first, stateless)                        | L16, L29   |
| 1.3 | Set up environment variable loading for shared secret                 | L70–77     |
| 1.4 | Create base project folder structure                                  | L35–58     |
| 1.5 | Set up database connection and migration system                       | L301–312   |
| 1.6 | Add health check endpoint                                             | L16        |

---

### Phase 2: Config & Client Trust

| #   | Task                                                                                                              | Ref (line) |
| --- | ----------------------------------------------------------------------------------------------------------------- | ---------- |
| 2.1 | Implement client ID generation: hash(domain + shared secret)                                                      | L66–67     |
| 2.2 | Build config URL fetcher — auth entrypoint fetches JWT from client-provided URL                                   | L405–410   |
| 2.3 | Implement JWT config signature verification using shared secret                                                   | L85–100    |
| 2.4 | Validate required config fields: `domain`, `redirect_urls`, `enabled_auth_methods`, `ui_theme`, `language_config` | L106–112   |
| 2.5 | Parse optional config fields: `2fa_enabled`, `debug_enabled`, `user_scope`                                        | L114–119   |
| 2.6 | Config JWT `aud` is not required; validate signature and domain instead                                           | L414–420   |
| 2.7 | Reject unsigned or tampered config JWTs                                                                           | L98–100    |
| 2.8 | Validate `domain` claim matches the origin of the request                                                         | L434–440   |

---

### Phase 3: User Model & Database

| #   | Task                                                                                                                                                | Ref (line)              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 3.1 | Create users table: `id`, `email`, `password_hash`, `name`, `pronouns_preset`, `pronouns_custom`, `role`, `2fa_enabled`, `2fa_secret`, `created_at` | L303–321                |
| 3.2 | Add `avatar_url` column (external URL only, no local storage)                                                                                       | L314–318                |
| 3.3 | Implement global user scope (default): one email = one user across all domains                                                                      | L516–520                |
| 3.4 | Implement per-domain user scope: users isolated per domain, same email = separate records                                                           | L521–525                |
| 3.5 | Create domain-roles table for per-domain role assignment (superuser / user)                                                                         | L309, L519              |
| 3.6 | Implement superuser assignment: first successfully created user row per domain wins                                                                 | L68, L356–363, L444–449 |
| 3.7 | Ensure superuser race condition resolved at DB constraint level                                                                                     | L446–447                |

---

### Phase 4: Email & Password Authentication

| #   | Task                                                                                                                                          | Ref (line)         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| 4.1 | Implement password validation rules: min 8 chars; length-first; special char NOT required (see Password Rules decision 2026-06-18 / HUGO-147) | L202–210           |
| 4.2 | Implement secure password hashing (bcrypt/argon2)                                                                                             | L212–215           |
| 4.3 | Build registration endpoint with enumeration protection — always respond "We sent instructions to your email"                                 | L219–237           |
| 4.4 | Implement email-determines-next-step logic: existing user gets login link, new user gets verification + set password                          | L234–237           |
| 4.5 | Build login endpoint (email + password) with generic error responses                                                                          | L195–215, L498–508 |
| 4.6 | Ensure API never reveals whether an email exists                                                                                              | L221–226           |

---

### Phase 5: Email Verification & Password Reset

| #   | Task                                                                    | Ref (line) |
| --- | ----------------------------------------------------------------------- | ---------- |
| 5.1 | Generate one-time, time-limited tokens for email verification           | L243–247   |
| 5.2 | Store tokens hashed (never plaintext)                                   | L247       |
| 5.3 | Build email verification flow: token sent, user clicks, email confirmed | L251       |
| 5.4 | Build password reset flow: token sent, user clicks, sets new password   | L252       |
| 5.5 | Implement secure token validation (one-time use, expiry check)          | L253       |

---

### Phase 6: OAuth Authorization Code Flow

| #   | Task                                                                                         | Ref (line) |
| --- | -------------------------------------------------------------------------------------------- | ---------- |
| 6.1 | Build OAuth entrypoint: accept config URL, fetch and verify config, render auth UI           | L405–410   |
| 6.2 | Implement authorization code generation after successful authentication                      | L529–536   |
| 6.3 | Build token exchange endpoint: client backend sends code, receives access token JWT          | L532–533   |
| 6.4 | Generate access token JWT containing: user ID, email, domain/client ID, role, expiry, claims | L285–292   |
| 6.5 | Enforce short-lived access token TTL (configurable, e.g. 15–60 min)                          | L488–494   |
| 6.6 | Validate `redirect_urls` from config before redirecting                                      | L109       |
| 6.7 | Ensure token is never returned directly to frontend — code exchange only                     | L535       |
| 6.8 | Implement rotating refresh tokens and server-side silent reauth for client backends          | L491–494   |

---

### Phase 7: Social Authentication Providers

| #   | Task                                                                               | Ref (line)         |
| --- | ---------------------------------------------------------------------------------- | ------------------ |
| 7.1 | Implement Google OAuth login                                                       | L176               |
| 7.2 | Implement Apple OAuth login                                                        | L177               |
| 7.3 | Implement Facebook OAuth login                                                     | L178               |
| 7.4 | Implement GitHub OAuth login                                                       | L179               |
| 7.5 | Implement LinkedIn OAuth login                                                     | L180               |
| 7.6 | Enforce provider-verified email only — reject unverified emails                    | L453–457           |
| 7.7 | Implement account unification: same email = same user, auto-merge across providers | L187–191           |
| 7.8 | Enable/disable providers per-client based on config `enabled_auth_methods`         | L118, L182–185     |
| 7.9 | Overwrite avatar URL on every social login                                         | L317–318, L461–466 |

---

### Phase 8: Two-Factor Authentication

| #   | Task                                                                 | Ref (line)     |
| --- | -------------------------------------------------------------------- | -------------- |
| 8.1 | Generate user-specific TOTP secret                                   | L270           |
| 8.2 | Generate `otpauth://` URI from secret                                | L271           |
| 8.3 | Render QR code for authenticator app scanning                        | L272           |
| 8.4 | Verify initial TOTP code during setup                                | L274           |
| 8.5 | Mark 2FA as enabled on user record, store encrypted secret           | L275, L310–311 |
| 8.6 | Enforce 2FA verification during login when enabled                   | L257–262       |
| 8.7 | 2FA enablement controlled per-client via config `2fa_enabled`        | L116, L259–262 |
| 8.8 | Implement email-based 2FA reset (no backup codes, no admin override) | L479–484       |

---

### Phase 9: UI & Theming

| #    | Task                                                                                                       | Ref (line)     |
| ---- | ---------------------------------------------------------------------------------------------------------- | -------------- |
| 9.1  | Set up server-side rendering for auth UI                                                                   | L127           |
| 9.2  | Integrate Tailwind CSS (only CSS framework allowed)                                                        | L128, L31      |
| 9.3  | Build theme engine: apply colors, radii, button styles, card styles, typography, logo, density from config | L130–138       |
| 9.4  | Ensure all UI properties come only from config — no hardcoded client styles                                | L140–143       |
| 9.5  | Build login form template                                                                                  | L127           |
| 9.6  | Build registration form template                                                                           | L228–237       |
| 9.7  | Build password reset form template                                                                         | L252           |
| 9.8  | Build 2FA setup screen (QR code display + code input)                                                      | L268–275       |
| 9.9  | Build 2FA verification screen (code input during login)                                                    | L257–262       |
| 9.10 | Build OAuth popup container and redirect handling                                                          | L391, L529–536 |

---

### Phase 10: Language & i18n

| #    | Task                                                                                  | Ref (line) |
| ---- | ------------------------------------------------------------------------------------- | ---------- |
| 10.1 | Build translation file structure (key-value per language)                             | L147–159   |
| 10.2 | Implement single-language mode (no selector shown)                                    | L153       |
| 10.3 | Implement multi-language mode with dropdown selector                                  | L154, L159 |
| 10.4 | Default to language selected on client website                                        | L158       |
| 10.5 | Build AI translation fallback: detect missing translation, send to AI, receive result | L161–167   |
| 10.6 | Cache AI-generated translations permanently                                           | L166       |
| 10.7 | Serve cached translations for all future requests                                     | L167       |

---

### Phase 11: Email Service

| #    | Task                                                                          | Ref (line)         |
| ---- | ----------------------------------------------------------------------------- | ------------------ |
| 11.1 | Set up email sending infrastructure (provider abstraction)                    | L50–54             |
| 11.2 | Build email verification email template                                       | L52                |
| 11.3 | Build password reset email template                                           | L53                |
| 11.4 | Build login link email template (for existing users during registration flow) | L54, L236          |
| 11.5 | Build 2FA reset email template                                                | L479–484           |
| 11.6 | Ensure all emails use generic language — no information leakage               | L221–226, L498–508 |

---

### Phase 12: Domain-Scoped APIs & Logging

| #    | Task                                                                                    | Ref (line)     |
| ---- | --------------------------------------------------------------------------------------- | -------------- |
| 12.1 | Implement login logging: user ID, email, domain, timestamp, auth method, IP, user agent | L324–332       |
| 12.2 | Build login logs API endpoint (requires domain hash token)                              | L334–337       |
| 12.3 | Build list-users-for-domain API endpoint                                                | L345           |
| 12.4 | Build debug endpoints (superuser only)                                                  | L347, L359–362 |
| 12.5 | Implement domain hash token authorization: token = hash(domain + secret)                | L349–352       |
| 12.6 | Enforce finite log retention (configurable, e.g. 90 days default)                       | L470–475       |

---

### Phase 13: Security Hardening & Final Validation

| #     | Task                                                                                                                            | Ref (line)               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 13.1  | Audit all endpoints for email enumeration vectors — ensure none leak                                                            | L24, L221–226            |
| 13.2  | Audit all error responses — ensure all are generic to user                                                                      | L498–508                 |
| 13.3  | Verify shared secret is never exposed in responses, logs, or client-side code                                                   | L25, L369                |
| 13.4  | Verify all config JWTs are rejected if unsigned or tampered                                                                     | L370, L385               |
| 13.5  | Verify domain verification runs on every auth initiation                                                                        | L434–440                 |
| 13.6  | Verify social login only accepts provider-verified emails                                                                       | L453–457                 |
| 13.7  | Verify access tokens are stateless and short-lived                                                                              | L294–297, L488–494       |
| 13.8  | Verify refresh tokens are hashed, rotated, and never exposed to browser clients; backup codes and admin overrides remain absent | L379–385, L491, L480–482 |
| 13.9  | Verify avatar URL overwrite behavior (no history, no local storage)                                                             | L461–466                 |
| 13.10 | End-to-end test: full OAuth flow from config URL fetch through token exchange                                                   | L405–410, L529–536       |

---

## 2026-04 Super-users and Per-Domain Email

The Admin panel includes a **Super-users** page for operators who already hold `SUPERUSER` on `ADMIN_AUTH_DOMAIN`. Super-user access is represented by a `domain_roles` row where `domain = ADMIN_AUTH_DOMAIN` and `role = SUPERUSER`; this is distinct from per-domain bootstrap superusers (the first login on each customer domain).

A user granted `SUPERUSER` on `ADMIN_AUTH_DOMAIN` (a **platform superuser**) is reflected as `role: "superuser"` in the `access_token` `claims.role` for tokens issued on **any** domain — not just the admin panel. This is what makes the admin **Super-users** grant visible to client websites. The per-domain bootstrap superuser still resolves to `superuser` on its own domain on top of this; `claims.role` is `superuser` when either holds.

Registered domains can opt into UOA-managed transactional email. Admin operators configure the mailing domain, from address, optional from name, and optional default reply-to on the domain detail page. SES registration returns DNS TXT and DKIM CNAME records for the operator to publish. Sending is enabled only after both SES verification and DKIM report `Success`.

Customer backends send through `POST /email/send` with `Authorization: Bearer SHA256(normalized domain + client secret)` and `X-UOA-Config-JWT: <signed config JWT>`. UOA binds the domain-hash bearer to the verified config JWT domain, checks the domain's stored email config is enabled and verified, then sends the raw subject/text/html payload through the configured email provider. The public response remains generic for missing, invalid, disabled, unverified, or failed sends.

## 2026-06 Admin Bans (deny list)

The Admin panel's ban capability is backed by a real `bans` table rather than the
earlier non-functional stub. A ban is a superuser-managed **deny** rule that always
overrides any allow-list.

**Scope (per-tenant).** A ban is scoped to a client domain by default, or to a specific
organisation (`org_id`) or team (`team_id`) within that domain. The org/team must belong
to the named domain — cross-tenant bans are rejected.

**Types.** `email` (exact, case-insensitive), `pattern` (shell-style glob over the email,
e.g. `*@evil.com` — never a raw regex, to avoid ReDoS), `ip` (exact or IPv4 CIDR against
the request IP), and `user` (UOA userId).

**Enforcement.** Bans are checked at the single login chokepoint
(`finalizeAuthenticatedUser`, after the allow-list, across the user's domain/org/team
scopes) and in the registration and social-login paths (domain scope, before any user row
is created). A SUPERUSER on the login domain bypasses bans, matching the allow-list
semantics. A matched ban produces the generic auth error to the user (no enumeration):
login fails closed with `ACCESS_DENIED`, registration returns the standard
timing-equalised silent response.

**Admin API.** `GET/POST /internal/admin/bans` and `DELETE /internal/admin/bans/:id`
(superuser only). The settings read returns the live ban list grouped by type. Reads and
writes run on the BYPASS-RLS admin role (login enforcement runs before any tenant context
is set), and the `bans` table denies the runtime app role, mirroring `client_domains`.

There are no ban expiries or hit counters; a ban persists until an operator removes it.

## 2026-07 Optional Domain Agreement Signature Module

The optional agreement signature service is **disabled by default** and enabled per
registered client domain. When enabled, it can require authenticated users to sign the
domain's current PDF agreement versions after authentication and required 2FA, but before
authorization-code or refreshed-access-token issuance.

The complete product scope, evidence model, auth-flow integration, security requirements,
non-goals, delivery phases, and unresolved decisions are defined in
[Optional Domain Agreement Signature Module — Product Brief](./Requirements/domain-signatures.md).
That document is incorporated into this build brief by reference and is authoritative for
the signature module.

Signing evidence uses a durable claimed-intent handoff: exact inputs are reserved under the
continuation/domain-policy locks, all object reads/writes, PDF generation, and cryptographic
signing occur only after that transaction commits, and a final locked revalidation appends
the signature and audit atomically. Deterministic receipt bytes and immutable intent states
make concurrent duplicates, crash recovery, and lost-response retries converge without
holding database locks across external work.

## 2026-07 Billing Tariff Control Plane

**2026-10 customer privacy amendment:** UOA alone computes price adjustments
from private raw provider cost and immutable tariff terms. Customer billing
responses and products show balances, credit usage, customer charges, raw usage,
monthly subscription prices, and payer scope. They never show provider cost,
markup, margin, multipliers, cost-basis modes, or derived billable units. This
amendment supersedes the earlier customer billable-unit and cost-visibility
language below while preserving the internal rating and evidence model.

Tariffs and all commercial billing for UOA-backed products live in UOA. Ledger
owns only immutable raw usage, provider cost, and attribution facts, while
products consume a signed effective-tariff snapshot and display-ready billing
statement; neither Ledger nor an end product maintains independent tariff or
commercial-rating logic. Resolution precedence is team override, organisation
override, then service default. Raw token and other usage quantities remain
immutable. UOA may derive separately labelled customer billable units as
`raw_metered_units × usage_price_multiplier_bps / 10000`; token-metered AI,
SERP, and DeepWater label those as token-, search-, and research-equivalent
units respectively. A commercial unit never replaces, relabels, or masquerades
as provider output.

Every application connection uses its own revocable, product-bound,
purpose-bound app API key plus a short-lived RS256 actor assertion carrying the
exact UOA user, organisation, and team. Entitlement-read and customer-lifecycle
keys are separate endpoint classes; lifecycle keys require exact HTTPS return
origins, while entitlement keys cannot carry them. Shared cross-product or
cross-purpose API keys are forbidden.

Every valid customer billing mutation writes an append-only UOA action intent
at its first real effect; invalid, already-satisfied, processing, and completed
requests do not accumulate permanent intent rows. Its database trigger locks
the exact lifecycle app key, service, user, organisation, requested team, and
both membership rows and rechecks the current scope-appropriate billing-manager
role, the app key's wall-clock expiry, the actor expiry, and the actor's stored
credential epoch against the locked user's current `token_version`. A
concurrent key revocation, credential revocation, membership removal, or role
downgrade therefore serializes before or after one durable authorization point,
never in the gap before a Stripe or local monetary effect. Cancellation claims
and automatic-top-up update/disable transitions insert that evidence inside
their locked effect transaction. Logical transport retries reuse the product-
signed actor `jti` and exact request digest. Existing Checkout, cancellation, credit/add-on, and
invoice rows remain the durable effect state machines and supply stable
idempotency identities; products still perform no billing calculation.

Payment collection is independent from pricing and usage rating. Every
immutable tariff version declares `collection_mode = stripe | manual | none`.
`none` preserves non-free cost visibility and billable-unit calculation while
collecting no payment; specifically, `at_cost` + `none` + a zero monthly amount
represents 100% provider-cost visibility with no charge. Free tariffs require
`none`, zero markup, and zero monthly amount.

An immutable plan also distinguishes a flat scope-level monthly subscription
from a monthly per-seat charge, and prepaid usage from pay-as-you-go usage.
The existing team/organisation assignment still determines the payer and credit
pool. Historical tariffs retain their original flat, pay-as-you-go terms;
newly configured plans explicitly default to prepaid usage. A prepaid plan
requires reserved funding before paid provider dispatch and never rolls an
unfunded token remainder into an automatic Stripe usage charge.

The optional Stripe collection foundation is fail-closed behind an explicit
process gate. It maps exact immutable tariff versions to calendar-month
subscriptions, accepts Checkout initiation only from the product's own app key
plus an owner/admin actor assertion, and verifies Stripe webhooks with a
separate signing secret. UOA reads immutable Ledger monthly snapshots using
UOA's own dedicated Ledger app key plus a short-lived service assertion; it
exports customer-rated money as idempotent delta meter events, never raw tokens,
searches, research units, or another application's credential. The deployed
scheduler polls current full UTC month periods and installs an additional
pre-boundary safety timer; it deliberately treats Checkout's
no-proration alignment stub as free and fails visibly on other non-calendar
periods. A verified draft subscription-cycle `invoice.created` event performs
the authoritative just-ended-month export before webhook commit, preserving
retry/finalization-grace semantics and capturing usage after the safety pass.
Finalization failures are recorded and logged. The machinery remains inert
while the Stripe gate is false.
Production database startup preserves the RLS boundary before that gate can be
enabled. The Prisma migration subprocess uses the separately configured
`uoa_admin` connection through a command-scoped environment override; the API
process keeps `DATABASE_URL` bound to non-`BYPASSRLS` `uoa_app`. Production
startup fails if the admin connection is absent, neither DSN is logged, and
only explicit development/test databases may deliberately use one connection for
both migration and runtime.
All Stripe projections and idempotency identities are scoped to the exact Stripe
account and test/live mode. A subscription remains pinned to its Checkout's
immutable tariff version, precedence source, assignment, and organisation/team
billing scope until terminal; conflicting tariff mutations fail closed rather
than silently repricing. Organisation subscriptions exclude team subscriptions
for that product and organisation, while independent team subscriptions may
coexist. Webhooks reconcile current Stripe state and exact undiscounted item
cardinality, so reordered notifications cannot resurrect canceled state.
Product backends can read a Stripe-ID-free subscription summary, create an
allowlisted customer-portal session, and schedule period-end cancellation; the
last unambiguous projection remains readable with an explicit disabled flag
when collection is off. Platform superusers operate services, immutable
tariffs, assignments, purpose-bound keys, and subscription state through the
Admin `/billing` screen.

The canonical model, modes, precedence, API and JWT contract, superuser
administration, presentation rules, and Stripe collection boundaries are defined
in [Billing Tariffs and Product Entitlements](./Requirements/billing-tariffs.md).
That document is incorporated into this build brief by reference and is
authoritative for the billing tariff control plane.

Commercial tariff selection is resolved for the requested UTC month from
append-only effective decisions. Administrator changes start next month, while
unknown legacy intervals are held for reconciliation instead of being priced
from mutable current pointers. UOA centrally defaults omitted standard markup
to 30%; existing explicit terms, free, at-cost, and manual contract versions
retain their agreed values.

Organisation contract invoicing is the manual-collection extension of that
control plane. A contract pins one organisation-wide usage markup, currency,
payment terms, service set, and monthly service prices in immutable effective
versions. Closed-month calculation consumes organisation-scoped Ledger facts
through UOA's shared rating core, while every customer invoice DTO and PDF shows
only the gross final calculated price per service and separately labelled
credit/payment/write-off settlement totals—never provider cost, token/API units,
calls, markup, or private Ledger evidence. Future versions cannot project their
tariff assignments before their effective UTC month; calculated drafts freeze
their header, lines, and evidence at commit, and recalculation creates the next
revision. Issuance uses monotonic numbering and deterministic wrapping-safe
Unicode PDFs in private immutable storage; voids and corrections preserve the
audit chain. The complete model and operational rules are defined in
[Organisation Contract Invoicing](./Requirements/contract-invoicing.md), which
is incorporated into this brief by reference.

### 2026-07-20 canonical customer statement clarification

UOA is the sole commercial billing engine and customer-facing system of record.
Ledger supplies only immutable raw metering facts—tokens, API/SERP/research
usage, provider estimated/actual cost, exact aggregate selected cost, and exact
user/team/product attribution—through its
versioned `metering-usage-v1` contract. Ledger does not supply tariff,
subscription, markup, billable-unit, customer-charge, credit, add-on, payment,
or cancellation fields.

Product backends obtain the display-ready, product-agnostic
`BillingStatementV1` from `POST /billing/v1/customer-statement` and render its
labels, exact money, totals, service access, per-user usage, capabilities, and
action descriptors without re-rating or inventing copy. The statement pins the
two immutable Ledger service/user snapshots and the exact UOA tariff version.
Each request requires that product deployment's own `customer_lifecycle` app
key and a fresh subject-bound actor JWT; neither credential enters browser
code.

The canonical TypeScript source is the MIT-licensed, publishable
`packages/billing-statement-protocol` team. UOA imports it directly; the
package has no private API imports, credentials, or tenant data. Its generated
JSON Schema, synthetic fixture, and OpenAPI 3.1 consumer component are also
served publicly at `/schemas/billing-statement-v1.json`,
`/schemas/billing-statement-v1.example.json`, and
`/schemas/billing-statement-v1.openapi.json`. Package build/tests reject
artifact drift, and consumers may pack or vendor the package until registry
publication is approved.

The package also owns the complete product-facing billing action contract:
normalized hosted redirect, cancellation selection, preview (including the
fixed confirm method/path), confirmation request/response, and minimal error
envelope. Exact schemas reject unknown properties and are served with synthetic
fixtures and OpenAPI components at
`/schemas/billing-consumer-actions-v1.json`,
`/schemas/billing-consumer-actions-v1.example.json`, and
`/schemas/billing-consumer-actions-v1.openapi.json`.

Billing action capabilities remain separate from runtime product feature
entitlements. A capability such as `can_be_private` is resolved through UOA's
per-App, per-user/team feature-flag API using that product's backend credential;
missing or unavailable flags fail closed. Products do not infer runtime
features from tariff mode/key or retain a local subscription flag as authority.

Direct product access is UOA-owned evidence confirmed by the authenticated
product app key. Every product backend confirms it immediately after its own
successful UOA SSO exchange through
`POST /billing/v1/service-access/confirm`; proxy or agent use must not confirm
another product. Ledger-only caller/origin use remains indirect and cannot
create a direct entitlement. Cancellation is preview then confirm: UOA returns
the complete dialog model, offers a related-direct-products choice only when
the team actually has another same-account direct subscription, excludes
indirect-only services from that choice, and confirms with an opaque,
short-lived, single-use, idempotent token under database lock and state
revalidation. A related subscription is eligible only when at least one current
member of the exact organisation/team has active, non-revoked direct-access
evidence for its exact service and it shares the current Stripe account.
Missing, revoked, inactive-membership, other-team, or other-account evidence
never creates a choice; with no eligible related product, only
`current_service` is the default. The old one-step cancellation route is
superseded.

Superusers manage exact organisation/team add-ons and credits alongside
tariffs in UOA Admin. Stripe remains a payment processor: UOA rates Ledger raw
provider cost under the pinned tariff before exporting exact cumulative money
deltas. This clarification supersedes earlier text that described Ledger as
rating customer charges or product UIs reading commercial usage from Ledger.

### 2026-07-20 connected-service portfolio clarification

`BillingStatementV1` remains frozen and available. New product consumers use
`BillingStatementV2` from `POST /billing/v2/customer-statement`. V2 retains the
complete UOA-owned commercial statement and adds
`connected_service_usage`: display-ready team totals for every metered billing
product in the requested UTC month, with explicit origin-product and per-user
shares. UOA alone aggregates, labels, and formats this view model.

UOA obtains one immutable user-grouped `metering-portfolio-v1` snapshot from
Ledger for the exact organisation/team/month. It derives the commercial rating
and every service, origin, and per-user total from that same pinned fact set.
The statement product in UOA's signed assertion is a perspective, not a Ledger
filter. UOA rates only that product's rows; all other products are explanatory
and cannot become charges on the current statement. Stripe usage export remains
the narrower product-scoped `metering-usage-v1` flow. Null legacy origin
attribution is displayed as `Unattributed origin` and never becomes a service,
direct-access record, or cancellation choice.

Products implement only the public protocol interface: render UOA's labels,
values, shares, and actions; proxy whitelisted upgrade, portal, cancellation
preview, and cancellation confirmation requests; and never calculate billing
or subscription state. Origin attribution explains delegated use—for example,
Nessie-originated DeepWater work—without creating direct DeepWater access.
Only UOA's current exact-team direct-session evidence can make another
same-account subscription eligible for a cancel-one-versus-cancel-related
choice.

### 2026-07-21 shared credits, add-ons, and contract invoices

UOA owns one exact-team credit balance shared across every connected product in
the same Stripe account/mode. The fixed customer conversion is 1,000 credits =
US$1.00 and the required product heading is `Remaining credits`. Customer credit
quantities expose up to six decimal places in credits protocol 2.0.0. Prepaid
dispatch settlement consumes exact microcredits with account-wide cumulative
rounding; the older portfolio allocator carries its sub-credit remainder
internally until it crosses the next complete-credit boundary. Individual
products may advertise different fixed top-up offers, but every successful
payment funds the shared account. Manual and bounded automatic top-up are
available to all services only through UOA-authored frozen actions; products
never calculate credits, choose a payment amount, or rebuild an action body.

UOA stores immutable auto-top-up consent revisions, payment proof, monthly caps,
attempt outcomes, refunds, and disputes. Every customer-initiated funding,
consent, or add-on mutation requires the appropriate active billing manager at
the database boundary; automatic attempts, Stripe corrections, settlements,
and superuser adjustments use their separate immutable proof paths. Manager
credit views may contain per-user and payment-method display detail;
ordinary members receive only their own usage, categorical other-team and
unattributed aggregates, payment-method status, and no enabled money actions.
The Stripe-gated billing scheduler identifies only active exact-team accounts
below their UOA consent threshold, rechecks current policy/offer/catalog and the
UTC monthly cap under a database lock, and commits one attributed attempt before
any off-session payment. A second per-account PostgreSQL lock serializes Stripe
dispatch across replicas. Lost responses reuse that attempt's deterministic
Stripe idempotency key. Signed webhooks or a bounded, account-scoped Stripe
Events API scan can apply its original lifecycle event through the same
validation, deduplication, and atomic funding path. An unbound attempt matches
only an original Event carrying its exact attempt metadata, then validates the
retrieved PaymentIntent fully. Recovery never creates a replacement PaymentIntent
and does not depend on current auto-top-up consent; missing, expired, incomplete,
or invalid event history leaves the attempt unresolved.

Recurring add-ons are UOA subscriptions scoped to an organisation, team, or
subscribing user. DeepWater privacy is a versioned US$50/month offer.
Organisation-scoped purchase or cancellation requires an organisation
owner/admin; team managers cannot escalate their authority through the actor's
requested-team context. Team and subscribing-user scopes may use the exact-team
owner/admin policy. Opaque cancellation intents expire terminally and preserve
the exact subject and Stripe subscription evidence.
UOA provisions or validates the immutable Stripe Product/monthly Price from its
offer catalog, creates one licensed monthly item with server-derived customer,
return URLs, and idempotency, and activates entitlement only after verifying the
exact undiscounted paid initial invoice. Checkout completion alone never grants
the add-on. Cancellation preview and confirmation recheck the exact actor/scope,
use a five-minute opaque capability and stable Stripe idempotency key, and replay
the stored confirmation without issuing a second cancellation.

For negotiated organisation contracts, the UOA Admin billing area owns the
versioned organisation margin and invoice calculator. Customer invoices show
only calculated gross customer price per service, a separate canonical
funded-credit settlement, ordinary fixed subscriptions, adjustments, taxes,
payments, and totals. Paid recurring add-ons are labelled as collected
separately and excluded from the manual amount due. They never expose
raw token/API/SERP/research quantities, provider cost, cost-token equivalents,
markup, or margin calculations. Connected products consume a display-ready UOA
invoice view model and contain no local invoice-rating logic.
Invoice issue, void, and manual settlement effects lock the exact admin user and
domain-role rows and reject when the presented access token's credential epoch
no longer matches the locked user's current `token_version`.

The Admin `/billing` page separates **Product billing** from **Contracts &
invoices**. In the contract view, platform superusers can create organisation
contracts and versions, activate exact monthly prices per selected service,
manage explicit issuer and buyer profiles, calculate and list invoice
revisions, issue/download/void invoices, and append manual payment, refund, or
write-off events. The browser only submits those operator choices and renders
UOA's customer-safe calculated values; UOA remains the commercial source of
truth and Ledger remains the raw-usage source.

The UOA runtime serves the public `BillingCreditsV1`/recurring-add-on protocol
artifacts, product-authenticated reads, and the protocol's frozen add-on
Checkout/cancellation actions. A credit read pins one exact
team-wide Ledger cursor and settles every service atomically against the shared
balance; it is concurrency-safe and cursor-idempotent, releases corrections
before allocating new usage, stops ordinary usage at zero, and retains the full
unfunded liability. Only verified reversals may create debt. When parallel
Ledger fetches arrive out of capture order, the newest committed capture stays
authoritative; an equal-or-older unseen cursor is a successful superseded no-op
and cannot roll the team projection backwards. The database independently
rejects stale snapshot writes as defense in depth. The display model then
enforces manager/member visibility, while every add-on read or mutation
applies the same exact subject boundary. Read/schema availability alone does not
enable a money action: each Checkout/top-up/auto-top-up/add-on action requires
its dedicated verified Stripe runtime and UOA policy/catalog evidence.

Credit funding mutations are UOA-owned at
`/billing/v1/credits/top-up-checkout` and
`/billing/v1/credits/auto-top-up/{setup,update,disable,recover}`. Each accepts
only the frozen subject plus a UOA offer/option ID, rechecks the exact product
key, fresh actor, and active exact-team billing manager, and derives every
amount, Stripe Price/customer, consent term, metadata value, and allowlisted
return URL from UOA state. UOA persists the immutable local intent before
calling Stripe, uses account/mode-scoped idempotency, recovers the same open
Checkout across a fresh exact-scope actor, and applies webhooks only after
current Stripe metadata matches the stored customer/catalog/intent binding.
When one top-up payment is pending, its read action can continue only the same
open payment for the unchanged offer, customer, product app key, service,
amount, credit quantity, and return URLs. Other offers stay blocked until that
payment is resolved. A Checkout completion snapshot does not add credits;
verified PaymentIntent webhook evidence does.
An active account with a saved card can use the existing recovery action to
replace that card only when no payment attempt is unresolved. It reuses the
selected option's Setup Checkout; the old card and immutable consent stay in
force until the exact verified SetupIntent succeeds, while a canceled or
expired replacement leaves them untouched. Any automatic attempt created
after the Setup Checkout opens remains bound to its original consent revision
and may dispatch only once with its existing idempotency key. Payment-card
expiry is projected from a fresh, exact customer-bound Stripe card using its
UTC valid-through month; a failed or mismatched read never means expired.
Managers may turn off future automatic charges while an older attempt is
unresolved. This clears current consent and card pointers but leaves the old
attempt tied to its immutable consent; only its exact late payment evidence can
settle it, once, and it cannot restore automatic top-up. A timed-out request
whose payment ID was not saved is not retried after disable. The projection
shows automatic top-up as paused when the exact monthly remainder cannot cover
one full saved refill, and shows the reset date from the UTC period end.
The manager may revoke the shared account through any currently authorized
lifecycle app key for that team, including another connected service or a
rotated key; the audit records the acting app while the old attempt remains
bound to its original consent app and service.
Missing policy, catalog, payment, consent, or Stripe evidence fails closed and
keeps the corresponding projected action disabled.

The initial commercial catalog is installed through a typed operator command,
not a migration or startup side effect. It requires an explicit Stripe account
and test/live mode, defaults to read-only `--dry-run`, and requires an
account-and-mode-bound confirmation for `--apply`. Before any database write it
retrieves and validates the existing immutable Stripe Products and Prices for
the four shared-credit offers and DeepWater privacy add-on. Apply then creates
or binds, in one serializable transaction, the credit policy, offers, default
automatic-top-up option for `nessie`, `deepwater`, `deepsignal`, `deeptest`, and `docgen`,
plus DeepWater's team feature policy and recurring add-on catalog. Stripe
metadata contains stable public contract identifiers only, never UOA database
IDs. Any local or remote drift aborts instead of mutating or replacing an
existing Stripe object or local binding.

## 2026-07-25 User Avatars: uploads, provider proxy, and generated fallbacks

This addendum supersedes the "no avatars stored locally" principle (§2), the §15
"Avatar — No avatar storage" rules, and the §20 non-goal "No local avatar storage",
and qualifies §22.7. The complete specification is
[User Avatars](./Auth/avatars.md), incorporated into this brief by reference and
authoritative for the avatar system.

Summary of what changes and what does not:

- Users may now have an **uploaded avatar** stored in UOA (Postgres `user_avatars`
  table, raster-only PNG/JPEG/WebP, magic-byte validated, 1 MiB cap). It is set
  through the API: by the user via the dual-auth `/avatar/me` endpoints, or by the
  product backend via `/domain/users/:userId/avatar` (domain hash auth).
- **Avatar resolution precedence is: uploaded → provider URL → generated.** An
  avatar set in UOA always wins over the social-provider image; the generated
  image is the universal fallback so avatar GET endpoints always return an image.
- Four deterministic, non-AI **generated SVG styles** exist: `tiles`, `waves`,
  `rings`, `mono`. The optional signed-config claim `avatars.default_style`
  selects a domain's default generated style; absent, a stable per-user
  pseudo-random style is used.
- §22.7 remains true **for the provider URL column only**: `User.avatarUrl` is
  still overwritten on every social login, no history, no caching of provider
  bytes. Uploaded avatars live in a separate table precisely so that overwrite
  cannot destroy them.
- Provider images are **proxied server-side** (HTTPS-only, SSRF-guarded,
  size/time-capped) so callers always receive image bytes; any proxy failure
  falls back to the generated image.
- The Admin panel displays user avatars through
  `GET /internal/admin/users/:userId/avatar` regardless of source.
- **Teams (companies) now have avatars too**, on the same terms: an uploaded image in the
  Postgres `team_avatars` table wins, otherwise the team's existing `iconUrl` is proxied
  server-side under the same SSRF/size/time rules, otherwise the deterministic generated
  SVG seeded from the team id. Managed through `GET`/`PUT`/`DELETE
/domain/teams/:teamId/avatar` — domain hash bearer only, the machine-to-machine path a
  product backend uses, since products retain the bound refresh credential rather than a
  spendable end-user access token; per §24.10 that token is full system trust for the domain,
  so the backend applies its own owner/admin gating before relaying. The dual-auth
  `PUT`/`DELETE /org/organisations/:orgId/teams/:teamId/avatar` (organisation owner/admin
  only, the same authorization as updating the team) and the audited
  `/internal/admin/teams/:teamId/avatar` routes remain available for callers that do hold a
  user token, and for operators. Team records now also carry an `avatarImageUrl`.
  `Team.iconUrl` keeps its current meaning and is never written by the avatar endpoints,
  exactly as `User.avatarUrl` is not.

## 2026-08-16 Organisation billing responsibility (one bill for the whole organisation)

Design: [`Docs/plans/2026-08-15-org-billing-override.md`](./plans/2026-08-15-org-billing-override.md).

An organisation may take billing over from all of its teams, across **every**
service — one place to see and manage spend, credits, payment method and
invoices for the whole organisation. Products implement none of it: this is one
UOA capability plus one additive protocol field they already know how to render.

- **`BillingOrgResponsibility`** is the authority record — one row per
  organisation, `active` with `assumedAt`/`assumedByUserId` and, once released,
  `releasedAt`/`releasedByUserId`. Deliberately org-wide rather than
  per-service: the ask is one bill for the whole organisation, and the existing
  `(scope, scope_key)` convention leaves room to add a service dimension later
  without a breaking change. Absent or inactive is today's behaviour exactly.
- **`BillingCreditAccount` gained the scope pair its neighbours already carry.**
  `team_id` is nullable, `scope`/`scope_key` are not (`org_id` for
  `ORGANISATION`, `org_id || ':' || team_id` for `TEAM`), and its unique key
  moved from `(account_id, team_id, currency)` to
  `(account_id, scope_key, currency)` — Postgres treats NULLs as distinct, so
  the old index would have admitted duplicate organisation accounts.
  `resolveCreditAccount` returns the organisation account while the override is
  active and today's team account otherwise. Every debit already crossed that
  one resolver, so nothing in Ledger, the worker, or any product changed.
- **Rating, attribution and evidence stay per team.** A team's Ledger portfolio
  is rated exactly as before and its snapshot keeps the team it came from; only
  the account the credits are drawn from changes.
- **The statement answers at the paying scope.**
  `POST /billing/v2/customer-statement` still takes organisation + team and UOA
  decides. Override off is unchanged. Override on adds `controlled_by`; an
  organisation billing manager additionally receives `organisation_scope` —
  every team, each from its own pinned `metering-portfolio-v1` snapshot, with
  organisation totals produced by the existing commercial-line summation. It
  sits **beside** the requested team's own fields, never in place of them, so a
  product that predates the field cannot read organisation totals as if they
  were the team's.
- **Old-client safety is part of the contract.** A caller who is not an
  organisation billing manager gets an empty action list and no funding
  controls at all, so a product still vendoring protocol 1.2.0 renders a
  read-only surface rather than buttons that would 403.
- **Enabling is a stated migration, not a silent switch**
  (`POST /billing/v1/organisation-billing/assume`, organisation billing manager
  only, same app key + fresh 45-second actor assertion + `tv` epoch discipline
  as every other billing action). It is refused whole while any team funding
  action is in flight (`FUNDING_ACTION_IN_FLIGHT`, listing the exact rows) or
  while a live team-scoped Stripe subscription exists
  (`TEAM_SUBSCRIPTIONS_ACTIVE`, listing them — auto-migrating one would re-bill
  a customer without a decision). Team credit balances are never swept, and
  each team's stored automatic top-up consent is deactivated, never deleted,
  with an audit row; releasing leaves them inactive until a customer consents
  again. Releasing reverses credit resolution only — no ledger row, invoice or
  statement is ever re-scoped.
- **Protocol 1.3.0** publishes `controlled_by`, `organisation_scope`, and the
  checkout-session/portal-session envelopes whose absence had products
  hand-writing their own validators. Every addition is optional, so a 1.2.0
  consumer and every existing fixture stay valid.

## 2026-09-08 Invitation management authorization clarification

Team invitation history, detail and resend use the same caller boundary as the
member roster: a UOA access token or fresh product subject assertion identifies
an ACTIVE organisation member, and the exact target team must grant that actor
`members.manage`. The selected session team is provenance, not a target filter.
Invalid, blank and ambiguous credentials fail closed. Credential-free calls
require `backend_org_management=true` and retain origin-domain isolation.
These checks apply before reading invitation PII or sending replacement mail;
resend retains the shared invitation state machine and cannot revive terminal
or unapproved invitations. Member add and role-change request bodies use the
existing camelCase `userId` and `teamRole` fields.

## 2026-09-25 User settings: optional namespaced per-user storage

This addendum adds a feature the brief did not previously cover. The complete
specification is [User Settings](./Auth/user-settings.md), incorporated into this
brief by reference and authoritative for the settings store.

- Any user may **optionally** have settings stored in UOA, organised as
  **namespace → key → JSON value** (Postgres `user_settings` table, one row per key).
  Example: namespace `browser`, key `bookmarks`, value an array of
  `{ favicon, url, name }`; or namespace `global` for ecosystem-wide key/value
  preferences.
- Managed through the dual-auth `/settings/me` endpoints (domain hash bearer +
  `X-UOA-Access-Token`, `?domain=` equal to the token's domain claim), the same
  boundary as `/avatar/me`. The acting identity is always the token subject.
- Settings belong to the user row: a `global`-scope user shares one settings store
  across every product they sign into, a `per_domain`-scope user has one per domain.
  Any product the user signs into can read and write every namespace, so settings
  must never hold secrets.
- Values replace whole (no deep merge). Quotas: 256 KiB per value, 500 keys and
  1 MiB total per user. Deleting a user deletes their settings.
- UOA itself never interprets settings; it only stores them.

### Native account completion (September 2026)

The public PKCE profile now completes email/password plus enrolled TOTP and required
TOTP setup; setup capabilities bind the complete OAuth request and credential epoch.
Public access tokens carry a distinct token class and credential epoch. Scoped,
subject-only profile/avatar and conditional personal-settings endpoints allow native
products to use UOA directly without a product auth backend. The production profile
uses a dedicated non-admin logical domain. See [Auth/native-accounts.md](Auth/native-accounts.md)
for the protocol, scope/consent, storage, revocation and client requirements.

## Native app profiles — 2026-09-25

Admin-managed public native apps may use server-owned stored branding and login policy selected by a public reverse-domain app_id. This is a scoped extension of the existing public OAuth profile, not permission to accept unsigned website configs. Website config JWT verification and confidential client authentication are unchanged. Native apps receive no shared secret, retain S256 PKCE, and return only a one-use code. Apps are managed by current admin superusers, independently of billing app keys and feature flags. See Docs/Auth/native-accounts.md and Docs/plans/native-app-sign-in.md for policy, social login, revocation and operator setup.

## Native app refresh tokens — 2026-09-27

Clarifies §14, §22.10 and §22.14 for registered native apps; nothing above is removed. §22.14
already scopes a public refresh-token grant to `/oauth/token`; it is now implemented, but only for
clients registered with an enabled Admin-managed native-app `app_id`. A native app is an installed
public client, not browser JavaScript: it keeps the refresh token (with its non-secret client id)
only in the operating system's encrypted secret store and never persists the access token or
profile data. Plain dynamic (MCP) registrations and browser clients still receive no refresh
token. The family is bound to the exact public client, the native logical domain, the credential
epoch of the originating login and the exact granted scope and resource; it rotates on every use
with the §22.10 replay grace and reuse revocation, never widens access, and ends on any
credential-epoch increment, app disable or security edit. `POST /oauth/revoke` (RFC 7009) applies
the `/auth/revoke` logout semantics. See [Auth/native-accounts.md](Auth/native-accounts.md).


## 2026-09-30 amendment: protected ownership and administrator parity

This amendment supersedes the earlier owner-only restrictions on organisation deletion and
non-owner membership role changes, and the last-owner-only removal guard. The default Owner
and Admin roles have the same management powers: `members.manage` governs ordinary org role
changes and `organisation.manage` governs organisation deletion. Domain-authored capability
grants remain authoritative for custom roles.

Every owner is protected from ordinary removal, deactivation and role changes, regardless of
how many other owners exist. The `owner` role cannot be assigned through ordinary Add member
or Role operations, including trusted backend operations. Only the ACTIVE canonical owner can
hand over ownership to another ACTIVE existing member; the changes to `ownerId` and both roles
commit atomically after locked rechecks. Explicit backend recovery remains independently
controlled by the existing opt-in contract. The outgoing role follows the verified domain
vocabulary; Nessie explicitly requests `admin`.

Legacy non-canonical owner rows remain protected rather than silently rewritten. Only the
canonical owner may initiate the organisation-wide handover; platform operators must handle
any repair of historic inconsistent ownership. Roster permissions advertise `transferOwnership`
as a separate verdict, and ordinary role options continue to exclude `owner`.

## 2026-09-30 Memory delegation scopes

The confidential exchange additionally supports explicit `memory.read` and
`memory.write` scopes for Remember.ninja and other registered memory resources.
Neither scope implies the other; AI invocation, billing and provisioning grants
never imply memory access. The exact domain/product/resource mapping must explicitly
allow every requested scope. This vocabulary migration creates no mappings and
expands no existing grants. The recipient still enforces current subject, source,
resource and output-destination authority; a scope is not a data entitlement.
Resource-bound RS256 verification, live UOA epoch/team checks and replay handling
remain unchanged. Deploy the migration/API before configuring an operator-reviewed
Remember mapping and updating the consuming product.


### Independent website services hosted in subfolders (2026-10-02)

A website service may use a canonical hostname plus lowercase mount path as its
`domain`, for example `therockbottom.co.uk/rafikimedia`. This is a separate client
identity from `therockbottom.co.uk`, with independent signing keys, backend
credentials, login policy, domain roles and organisation origin scope. Existing
hostname clients retain their behavior and are never migrated or used as fallback.
Config and published JWKS must be HTTPS URLs under the exact hostname and path
segment boundary. JWKS redirects cannot leave that boundary. Paths contain only
lowercase letters, digits, underscores and hyphens in nonempty segments, without
trailing slash, escapes, dot segments, ports, query or fragment. Admin routes
URL-encode the full service identifier. No schema migration or duplicate identity
store is required: existing service keys are text and all lookups remain exact.

UOA remains the authority for people, profiles, organisations, teams and invitations.
Relying products use stable UOA references and live authorization checks. This
service separation does not create browser-origin isolation between subfolders.


## One-use debug login (2026-10-03)

Products replace transferable session snapshots with exactly `{url,token}`. The server issues a random 256-bit code valid for 30 minutes. Renewal invalidates the previous code; redemption atomically consumes it and creates an independent refresh family. Source expiry, logout, credential revocation and current team/product/2FA/signature policy are rechecked. The verified config URL and domain bind the environment. Credentials never travel in URLs. Products own issue and login entry surfaces.

Nessie's supported signed `theme` config URL variants are presentation-only and
identify the same product environment. UOA accepts its twelve named themes,
including `sandstone`, while rejecting duplicate or unknown theme values;
all other config URL parameters retain their environment identity.

`GET /domain/users?domain=...&user_id=...` supports exact UOA subject lookup for relying products that persist only subject references. The current domain role remains required; this never searches outside the authenticated domain.

Normal independent-session logout uses `POST /auth/revoke` with `{refresh_token,scope:"family"}`. This preserves other families and does not increment the global credential epoch. Omission keeps existing global revocation semantics. A product clears its local session only after upstream confirms revocation; failures retain it for retry.

### Requirements addendum — 2026-10-03: administrator entity lifecycle and deletion

The owner explicitly supersedes earlier statements that erasure workflows are absent. Platform administrators can disable/reactivate users, organisations and teams with reusable scoped plain-text reason templates. Customer text is snapshotted with its revision; internal notes stay administrator-only. Entity ACTIVE/DISABLED/DELETING/DELETED is independent of membership status. Parent suspension denies descendants without changing independent child/member state. No platform-superuser exception permits authentication into a suspended identity or container. Protect the last active platform administrator.

Primary account deletion removes name/email, authentication factors/provider links, avatars/settings and operational PII. The original stable subject becomes a terminal DELETED tombstone; authorized historical APIs return `{id,deleted:true,name:"Deleted user"}` with other PII absent. `deleted` derives from lifecycle, never a separate mutable flag. Re-registration creates a fresh subject. The alternative is **Erase identity references**: mutable history authors are detached/neutralized where feasible. Immutable signing/financial evidence can require restricted retained references and must be listed explicitly; never disable append-only safeguards or claim a complete physical purge in that case. Retained-organisation ownership must transfer before deleting its owner.

Team deletion covers the target UOA-owned data and connected product content. Delete an account only when no other membership, ownership, native/standalone product, personal or protected dependency exists, rechecking under locks. Explicit TEAM deletion preserves the organisation even when it removes its last team. Active organisation membership, owner/admin authority and captured financial evidence/holds remain intact; the person is offered Create team recovery. Only explicit ORGANISATION deletion may delete that organisation. Organisation deletion covers all nested teams while preserving shared accounts. Live financial collection/capabilities must close or transfer before confirmation; inert commercial/signing history may survive in restricted terminal stubs.

Implementation plan: additive migration and central denial/issuance guards; administrator template/lifecycle APIs; current digest-bound preview and typed confirmation; durable idempotent jobs with committed DELETING candidates; exact registered ClientDomain pull/ack protocol; scoped PII sweep without overriding evidence constraints; dedicated controls in existing detail/settings pages; focused real PostgreSQL lifecycle/race tests plus integration and rendered-flow evaluation. `/api` and `/llm` publish the contract. Legacy direct org/team delete paths refuse with `ENTITY_DELETION_WORKFLOW_REQUIRED` to prevent bypass.

Connected products must deploy adapters that pull assigned jobs and acknowledge the exact revision only after committed cleanup. This repository cannot silently deploy those adapters. Unknown registration/inventory or missing acknowledgement is a visible completion blocker. Native logical domains are direct identity use, not imaginary product backends. Offline JWT validators require online lifecycle checks or bounded expiry; local revocation alone cannot rewrite an already delivered JWT. Mailbox proof (plus enrolled TOTP) can read access reasons without granting a session or exposing pre-authentication reasons.

### Verified self-service account deletion requests

Global UnlikeOtherAI accounts can initiate deletion at the first-party `/auth/delete-account` page, including from Kelpie’s account menu and privacy policy. Confirm a browser-bound, expiring mailbox code and the enrolled authenticator when present. Use the current account credential epoch, isolate the code from all other authentication flows, and issue no session. A verified request records one pending timestamp on the account. Repeating it preserves the original queue time.

Platform superusers receive requests in Admin → Users → Deletion requested, oldest first. Process requests through the existing USER deletion preview, dependency checks and erasure job. User confirmation authorises the request. It does not make a team or organisation a deletion target. Review any ownership or billing prerequisites and communicate completion or required follow-up to the verified account email through the established privacy process.

## Admin Add User to Team (2026-10-03)

The existing user-detail dialog adds an existing UOA user by stable subject to the
selected organisation and team through the platform-superuser API. A missing or
REMOVED organisation membership is added as member with default-team membership;
the selected team receives Member or Admin. Existing active roles remain unchanged,
exact retries are idempotent, and DEACTIVATED memberships and owner changes are
refused. This operator path uses UOA's standard membership limits, validates the
exact organisation/team pair and per-domain identity scope, and commits every
membership and audit record together. Removed memberships do not recover old roles
or revoked sessions. The dialog retains failed selections for retry, prevents
concurrent submissions, and refreshes admin membership views after success.

The deletion executor commits bounded leased scope/account/audit stages, with retryable progress instead of a long global authentication lock. An already-DELETED child retained as evidence is included in organisation preview but never revived or rewritten. Operational product access grants, unsigned signing continuations, provider credentials, creator attribution and normalized allowlists are erased; restricted signing/financial snapshots retain their existing immutable protections and appear in the evidence inventory. Active-job identifiers needed for recovery remain restricted until completion, when mutable erasure receipts use a one-way target digest.

Access-status proof is disabled by default. Only the auth-server diagnostic opt-in `AUTH_ACCESS_STATUS_ENABLED=true` exposes the existing Auth login entry and proof endpoints for signed websites and registered native clients. It returns workplace labels and authorized reasons only after mailbox proof and enrolled TOTP. Server-owned product/team mapping determines cross-product membership visibility; unmapped products retain same-origin isolation. Registered native app revision and callback are rechecked under the product policy lock at verification.

## Coder to Selkie session broker (2026-10-03)

A dedicated `session:broker` confidential capability replaces caller-profile login assertions. It is limited to the exact approved Coder source and Selkie API resource, current epoch/team and an enabled operator mapping. Selkie validates through UOA on each request and caps local handles at the five-minute capability expiry. No refresh-family or debug-grant authority is conveyed. See [Auth/session-broker.md](Auth/session-broker.md).

## Optional access-status diagnostics (2026-10-03)

“Check access status” is optional debugging, disabled by default. Only the auth
server's `AUTH_ACCESS_STATUS_ENABLED=true` environment setting enables the entry
and the website/native `lifecycle-status/start` and `lifecycle-status/verify`
endpoints. Unset or false hides the entry and returns 404 on all four endpoints
before config fetch, native-client lookup, mail, challenge or proof work. This
also refuses redemption of a proof issued before the setting was disabled.
`DEBUG_ENABLED`, signed product configuration, query parameters and browser
storage cannot enable it. The separate server-owned runtime bootstrap carries
the same boolean to SSR and hydration. Enablement retains mailbox proof, enrolled
TOTP, product membership/privacy filters, exact config binding and native app
revision checks; it never grants a login session.

## Billing cycles, configurable seats and prepaid pools (2026-10-04)

PAYG admission decisions remain append-only after provider completion. Their
settled state and receipt come from the existing immutable paid-usage liability;
a no-egress cancellation records a separate append-only dispatch release receipt.
Finalization and budget-hold termination commit together under the dispatch lock.
Exact terminal receipt replay is idempotent; conflicting receipts, settlement
after release, release after settlement, and admission after either terminal
outcome are refused. Pre-cutover PAYG dispatches without frozen rating evidence
still require explicit historical reconciliation.

Customer billing must keep markup and provider cost private while operators
configure an exact percentage. Monthly subscriptions may charge once per team
or organisation, or per seat. Per-seat plans select automatic membership-based
or fixed purchased seats, and full-month or prorated charging. Automatic
proration follows actual join/leave intervals; fixed capacity must constrain
every invitation and membership grant atomically. Usage may independently draw
from a prepaid team/organisation credit pool, reserved before paid dispatch.
Nessie, Deepwater and Deep Test require reachable monthly billing-cycle pages
with authorized invoice and measured-usage/seat breakdown downloads. Final
documents retain immutable amounts and explicit correction lineage. The ordered
implementation and proof requirements are in
[the billing delivery plan](plans/2026-10-04-billing-cycles-seats-and-prepaid.md).

When a trusted provider receipt exceeds its pre-dispatch maximum, UOA keeps the
financial hold until a current platform superuser reviews the exact private
Ledger evidence. An explicit operator decision may collect only the original
authorized credit hold and waive the excess; gross frozen-rated usage still
counts against credit budgets. Unknown actual cost never becomes zero. The
private route, operator doorway and immutable financial evidence are specified
in [paid usage exception reconciliation](plans/2026-10-04-paid-usage-exception-reconciliation.md).

### Paid recurring add-on renewals (2026-10-04)

A verified `invoice.paid` with `billing_reason=subscription_cycle` advances the
existing recurring add-on subscription after its initial paid activation. It
uses the same exact amount, currency, customer, item and Price binding as the
initial invoice, while retaining the initial invoice and activation proof. A
renewal prepared before a concurrent cancellation cannot revive the terminated
subscription; the apply write checks the current row inside the transaction.
See [billing tariffs](Requirements/billing-tariffs.md).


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

## 2026-10-07 Job-compute grant identifier contract

Job-compute grants use UUID identifiers consistently from persisted issuance
through Ledger delivery, Water renewal and the signed compute claim. The former
CUID persistence default produced identifiers that the public routes and both
consumers rejected. The corrective migration replaces only those unusable ids;
the issue key, identity tuple, secret digest, original expiry and revocation are
preserved, so Ledger recovers the same authorization through its existing
issue-key recovery path. Existing UUID identifiers remain unchanged. A database
constraint rejects future non-UUID ids, and a PostgreSQL regression exercises
issuance and renewal through the actual HTTP routes.

## 2026-10-07 Ledger runtime-key operator doorway

The existing product-bound runtime-key API is reachable in Admin Billing's selected
product under **Ledger runtime keys**. Current admin-domain SUPERUSER authority
remains required for list, issuance and revocation. Operators review the fixed
product, original source domain and exact Ledger audience before issuance; plaintext
is shown once in ephemeral dialog state and never retained in browser storage or
query caches. Navigation/sign-out clears it. This UI does not install a credential,
change delegation policy or grant bootstrap authority. See
[the billing contract](Requirements/billing-tariffs.md).


## 2026-10-08 Live platform administrator verdict for products

Authenticated `GET /org/me` returns additive top-level `system_admin: boolean`.
It reads the current subject's `SUPERUSER` role on `ADMIN_AUTH_DOMAIN` live,
after existing signed-person, ACTIVE lifecycle/membership and credential-epoch
checks. Product-domain bootstrap superusers and organisation/team owners or
administrators do not qualify. Backend mode cannot supply a person; database-less
mode returns false. Responses are private/no-store, and products recheck every
platform-only operation without storing or positively caching this verdict.
The broader historical token `role: superuser` also includes product-domain
bootstrap roles and must not stand in for this platform verdict.

## 2026-10-11 Kelpie account connectivity

Kelpie signed into the same UOA account as Nessie may connect outbound to Nessie's
WSS gateway without pairing or selecting a team. The dedicated `kelpie.connect`
native scope is granted only to the exact registered `com.unlikeotherai.kelpie` app.
UOA issues a profile-free, audience-bound RS256 connection ticket of at most120
seconds, capped by source account expiry. Nessie's domain-authenticated live
validation rechecks current native app/client revision, scope, ACTIVE account,
credential epoch and policy; the gateway closes on failed validation or expiry and
checks again before work dispatch. Nessie resolves its current team entitlements
through UOA independently; no duplicate identity, organisation or membership store
is permitted. Existing native refresh grants never widen: adding the scope requires
one fresh registration/sign-in with explicit hosted consent. Operator provisioning,
wire contract and verification are authoritative in [Kelpie account connectivity](Auth/kelpie-connect.md).


## 2026-10-14 Subject verification dependency outages

Product-signed subject verification must distinguish unavailable public keys
from invalid credentials. Partner JWKS network/timeout failures, transient DNS
`EAI_AGAIN`, HTTP 408/429
and upstream 5xx return generic HTTP 503 with the production-safe code
`INTEGRATION_JWKS_UNAVAILABLE`. No identity, authority or resource token is
admitted while the keys are unavailable. Products retain their own sessions
and retry with backoff and fresh assertions. Invalid signatures, missing keys,
expired assertions, unsafe destinations and current credential-epoch or
membership refusals remain fail-closed. No local identity fallback, cached
negative authorization or automatic authority restoration is introduced.


## 2026-10-21 Personal telephone contact proof

UOA owns personal verified and pending telephone numbers. Nessie owns the profile
form and delivers UOA-issued six-digit challenges through its trusted SMS backend.
This is contact verification, never a login factor. Private display visibility
still permits internal owner routing. A distinct call-bound service assertion
looks up only exact ACTIVE team members, with pending/ambiguous states exposing
no subject. Caller ID alone never supplies signed-in authority. The complete
contract is [Personal telephones](Auth/personal-telephone.md).

### 2026-10-21: selected-team telephone display and call possession proof

The existing team roster exposes opted-in verified telephone numbers only between live members of that exact team. UOA also owns short-lived, one-use, call-bound SMS challenges and a prepaid SMS delivery admission path tied to the issued challenge and active funded sender allocation. No login/session is minted. Contract and integration responsibilities: [personal telephone](Auth/personal-telephone.md).

### 2026-10-21 Prepaid telephone call legs

UOA owns fixed-duration Voice admission and actual provider settlement through the
canonical prepaid wallet. Exact selected-team manager grants fund inbound external
callers and separately bounded outbound/transfer legs without inventing caller identity.
The machine-only contract and unfulfilled live pricing/cutoff prerequisites are in
[Voice prepaid](Requirements/voice-pricing-and-prepaid.md). Connectivity-only USD
support does not authorize charged ancillary features or Ledger inference.
Once enabled with reviewed pricing and cutoff evidence, the standing policy has
no calendar expiry. Short-lived call quotes and claims still expire independently;
an operator disables or replaces the policy when its evidence changes.

### 2026-10-21 Registered caller-ID policy

The approved telephone UX admits a uniquely matched verified personal number to
ordinary PA/specialist context without repeating an SMS code on every call. UOA
reports this as `registered_caller_id`, explicitly without current-call possession
proof. The exact call binding, live membership checks, expiry and residual spoofing
risk are documented in [personal telephones](Auth/personal-telephone.md). Sensitive
actions retain stronger-authentication policy; no signed-in browser session is issued.

### Verified telephone senders and personal routing owners (2026-10-21)

Nessie may ask UOA, through a service-only signed MessageSid-bound request, whether
an SMS sender is a verified active member of the exact selected team. Private
telephone visibility does not prevent routing. Pending, ambiguous and unknown
senders fail closed; this eligibility does not grant private-context or signed-in
authority. Call and SMS admission may additionally attest current membership of a
signed, already-known personal routing owner. The contract and retention controls
are in [personal telephone](Auth/personal-telephone.md).

## 2026-10-22 Sign-up funnel metrics

UOA counts the steps of sign-up and sign-in per client domain and UTC day so the
owner can see where people sent by a product stop (window opened, form submitted,
registration email sent or failed, email link valid/expired/used, password set,
social sign-in started, returned with a code, code redeemed by the product).
Only aggregate counts are stored: never an email, IP, user id, token or flow id.
Recording is best-effort, happens outside authentication transactions and never
changes a public response; the internal reason behind an opaque
`INVALID_AUTH_CODE` is counted but not disclosed. Platform superusers read it in
Admin → Activity → Sign-up funnel or `GET /internal/admin/auth-funnel`. See
[signup funnel metrics](Auth/signup-funnel-metrics.md).

## Product directory notifications (2026-10-22)

UOA emits reference-only directory webhooks for profile/avatar and membership
changes, with durable transactional admission and dedicated product HMAC secrets.
Products resolve exact subjects through the existing selected-team members API
and retain its original-assurance and reviewed identity-cleanup contract. See
[Directory change webhooks](Auth/directory-webhooks.md).

## Organisation-scoped hosted sign-in (2026-10-23)

A product entered through an organisation address may serve a request-specific signed
config with `login_flow.organization_id` set to that stable UOA organisation ID.
UOA limits the hosted chooser's teams, invitations, creation destinations and
organisation-management destinations to that organisation before automatic selection.
An empty result stays on the chooser with a return to sign-in; it neither enters
another organisation nor creates a personal organisation. New-organisation creation
is unavailable in this flow. Existing membership, product and authentication-evidence
checks still apply. The config URL and parsed fingerprint bind this choice through
social, email, verification and code-exchange continuations. Ordinary product login
omits the field and keeps the full directory. This sign-in choice grants no access
and does not limit later deliberate workspace-switch grants.


## Product tenant address clarification (2026-10-24)

For a recognized product, hostname resolution follows the same server-owned
`all_active_memberships` policy as sign-in choices. An organisation founded under
another client domain can therefore keep its canonical UOA identity and labels
when opened in that product. Ordinary clients remain confined to their own
domain. No signed config or caller query can enable the wider namespace.

Organisation slugs remain unique per founding domain. Where the recognized
product namespace contains two active organisations with the same slug, both
forward resolution and id-to-address reads refuse that ambiguous address. They
never choose the first row or prefer the caller's founding domain. An operator
resolves a collision through UOA's existing organisation rename controls; no
automatic rename, merge, copied organisation or membership grant is performed.
Slug availability uses the same namespace. Public resolution exposes only the
existing organisation branding response; membership and exact-session policy
still govern every team entry.


## 2026-10-24 Global organisation-address admission

This supersedes the per-founding-domain admission rule while preserving product
lookup policies. New organisation addresses and explicit address changes reserve
one global label in UOA. The database enforces concurrent writes; an availability
probe is advisory. The database-maintained `organisation_slug_claims` table holds
occupancy only. `Organisation.slug` remains the sole published routing label; no
identity, membership or profile is copied. Tenant callers can query only whether
a label is taken through a narrow definer function and cannot write claims.

Migration seeds all lifecycle states under an organisation write lock. A label
with one owner is reserved for it. A pre-existing ambiguous label is blocked
without choosing a winner, renaming an organisation or making either address
resolve. Ordinary edits to those organisations continue to work.

Disable/reactivate retains occupancy. Terminal deletion retains the previous
reservation while the organisation row exists and does not claim its internal
deletion placeholder. Explicit address changes release their previous uniquely
owned label; physical deletion releases owned claims, preserving previous release
semantics. Legacy ambiguous reservations are not released by a former claimant.
No customer-specific rename, merge or deletion is part of this migration.
Automatic personal-organisation placement retains its existing random suffix
behavior and retries concurrent claims inside a savepoint.

### Browser team reauthorization clarification (2026-10-24)

An explicit browser `team_hint` entry with S256 may go directly to the previously
completed social provider when that provider remains enabled by the currently
verified config. This skips only the provider-choice screen: a real provider
roundtrip still establishes fresh evidence under the existing browser nonce,
signature, PKCE, current identity/membership, MFA and signing requirements. The
source family's original scope, proof and deadline are never changed or borrowed.

The preference is a signed host-only HttpOnly Secure SameSite=Lax cookie containing
only a provider name. UOA records it only after final successful authorization and
consumes it before automatic launch. No preference means normal choices;
cancellation or failure does not automatically restart. Prompts, native clients,
enterprise intent, management, account linking, invitations and continuations
always retain their existing choices. Products still enforce expected subject and
exact target; subject-mismatch retry must request account selection explicitly.
The team hint is preserved in signed provider state and chooser continuation;
only an exact team ID or a unique slug in the verified user's current choices can
auto-select. See `Docs/Auth/enterprise-sso.md` for the focused regression gates.


### Public team image lifecycle clarification (2026-10-30)

The public team-avatar endpoint follows the current lifecycle of the team and its
parent organisation. Both must be ACTIVE to publish an uploaded or provider logo.
Unknown, disabled, deleting and deleted entities retain the same non-enumerating
generated image. The founding ClientDomain is integration provenance and does not
disable an independent team when that product is retired. This supersedes the
older origin-domain publication gate in the avatar contract.

### Admin-created expiring accounts (2026-10-30)

An authenticated platform superuser may create a global UOA email/password identity
from Admin Users with an email, password, optional name and optional future account
expiry. The password follows the normal password policy and Argon2id storage. It is
never returned or recorded in the audit log. Existing global identities are not
overwritten. The account starts with no product membership or superuser role;
ordinary UOA team membership controls grant the access needed for a test.

At the expiry instant, UOA rejects new sign-ins, authorization continuation,
access-token verification and refresh rotation. The directory displays the expiry
and marks the identity expired. Relying products that keep independent local
sessions must continue checking UOA to observe this deadline promptly.

An expired person may request renewed access from the hosted sign-in screen by
verifying the same account email with a one-use code and any enabled 2FA. Both
steps verify the signed product config and give non-enumerating responses, with
rate limits and one current request per user. It notifies active UOA platform superusers by email and
links to that person's Security panel. A superuser can decline or approve with a
new future expiry, or directly extend/remove an expiry for an account. Decisions
and direct edits are audited. A correctly verified password may identify the
account as expired to its owner; invalid credentials remain indistinguishable.

### Personal settings live updates (2026-11-04)

Authenticated native clients can subscribe to reusable personal-setting snapshot/delta streams. The authoritative UOA settings rows remain the only durable store. Committed changes notify all serving instances through PostgreSQL; clients apply version-fenced root-array edits or replacements and recover by obtaining a fresh snapshot. See `Docs/Auth/user-settings.md` for the protocol and `Docs/deployment.md` for connection limits.

### DeepWater infrastructure recovery (2026-11-06)

A failed DeepWater research attempt may continue automatically as one new,
separately metered Ledger attempt for the same Water run. Ledger must prove
that each unfinished paid call was not dispatched and preserve completed work,
immutable configuration, visibility, ownership and all accounting holds.
It derives the successor's compute grant through the original product's Ledger
runtime key and a current delegation renewed from the exact parent job grant.
No customer session is borrowed or fabricated.

UOA permits one child per parent grant. The child retains the original UOA
subject, credential epoch, organisation, team, origin invocation and absolute
expiry; a conflict cannot create a second child. Renewal, dispatch and further
continuation recheck current authority and every ancestor's expiry/revocation.
The contract is limited to DeepWater-origin research, never a new logical run,
another product or a scope turn. A job token cannot mint an unrelated fresh
grant or lose its resource binding through generic token exchange.

## Shared team archive (7 November 2026)

A product may archive a shared UOA team across all connected products while permanent deletion stays held. This is separate from executable erasure, including for the default or last team. UOA owns the lifecycle, billing stop proof and revocation; products store references only. The contract and focused checks are in [Shared team archive](Auth/team-archive.md).

### Organisation financial authority (7 November 2026 user supersession)

The customer billing scope is one UOA organisation. Its organisation policy selects LIVE by default or Sandbox for the whole organisation, including future teams. A selected team admits an actor; it does not filter the organisation's money. Only an ACTIVE organisation owner/admin or an ACTIVE owner/admin of any ACTIVE team in that organisation, with current ACTIVE organisation membership, may read/manage customer finances. Ordinary members may submit the separate selected-team, nonfinancial Ask for credits request; UOA selects current organisation billing managers as recipients.

Platform SUPERUSER owns the audited organisation mode control in Admin. Customer managers cannot choose billing modes. Existing TEAM financial sources, balances, consents, subscriptions, invoices and captured account/mode bindings stay intact. No automatic adoption, copying, pooling or migration of money occurs. New financial work uses an ORGANISATION payer; captured historical work and recovery keep their original tuple. The immutable organisation cutover and organisation mode events hold every inclusive change month for reconciliation; no forced settlement or inferred split is authorized. Named provider account replacement needs a separately reviewed cutover/history plan; key rotation inside the same account does not.

The explicit organisation financial protocol admits a nullable actor team only on its closed financial endpoint realm. It does not grant team/content access or change standard OAuth, Me or selected-team admission. The subsequent user clarification requires org owners/admins to be admitted to any ACTIVE same-org team through current org authority, without fabricated membership. Nullable financial endpoint tests do not prove browser sign-in. With no team, the browser offers Create team recovery; no separate financial-only sign-in is required.

## Embedded Kelpie host sessions (8 November 2026)

Nessie may embed the complete Kelpie browser and share only its existing UOA session. A short-lived, scoped, profile-free access grant derives from the original independent host proof; UOA remains the profile/settings authority and retains live revocation. No native app impersonation, refresh-token copy, identity replica or new refresh family is permitted. The explicit token classes, API contract, custody and coordinated rollout are defined in [Embedded Kelpie host sessions](Auth/embedded-kelpie.md). Standalone native grants and consent remain unchanged.

### Organisation billing authority clarification (8 November 2026)

The user's later answer supersedes the broader team-manager financial admission above: “Team only admins should only have read access to their teams data.” Only current ACTIVE organisation owners/admins may read/manage organisation money. Team-only owners/admins have read-only access to their own team's data, without organisation-wide balances, other-team data or financial mutations. A team attribution view is not a separate financial payer or an invented share of the organisation bill. Organisation billing and its LIVE/Sandbox setting still have one organisation scope. Ordinary selected-team members retain the separately authorised nonfinancial Ask for credits request.

The user explicitly chose “Keep TEST history; start org wallets fresh.” Preserve retained TEST balances and records on their original bindings as history; new organisation wallets start at zero. This authorises no transfer, compatibility copy, deletion, waiver, new charge or future spending of retained TEST funds. Captured recovery and all account/mode separation remain mandatory. New or ambiguous LIVE exposure requires its own review.

## 2026-11-09 Native social provider parity

Registered native apps may enable every existing social provider: Google, Apple,
Facebook, GitHub, LinkedIn and X, alongside password login. Server-owned app policy,
provider/browser binding, verified email (Facebook mailbox proof), provider PKCE,
TOTP, signatures and independent authentication evidence remain authoritative.
No confidential website configuration or identity copy is introduced. See
[Native social sign-in](Auth/native-social-providers.md) for the flow and operator setup.


## Protected machine authorization (10 November 2026 user-approved contract)

UOA owns a separately revocable machine enrollment for one named protected
Ed25519 key, exact person, product/client audience, organisation/team and
`computer_connection` purpose. Fresh canonical human authentication, current
scope, factors/agreements and an explicit protected consent POST are mandatory.
GET, login and an old held human assurance never create machine authority.
Original grant/consent stay immutable; reauthorization appends a linked human
event. Atomic credential rotation and recovery after ambiguous replies preserve
one committed successor without minting replacement authority.

Ordinary family-only browser logout/renewal are independent. Every global
`tokenVersion` increment, device/revoke-all action, account/product disable,
membership removal and enterprise policy/source fence still stops the exact
affected enrollment. Re-add, re-enable, reconnect and restart never revive it.
The owner home and Admin user Security panel provide deliberate revocation.

New admission/disclosure expires within 30 seconds and respects durable local
fences, exact current scope and pull repair at most 15 seconds apart. Outages,
conflicts or incomplete reconciliation hold new work. Previously accepted effects
retain their receipts and existing stop/uncertainty settlement; no instant
cancellation or blind replay authority is promised. Output exposure rechecks scope.

`binding_id` is an authorization binding, separate from stable Computer,
connection/Executor and host/resource IDs. Terminal retirement needs a new grant
and binding, fresh human/key proof and lawful additive adoption preserving refs
and history. Physical installation continuity, original connection dual proof
and one physical capacity pool remain Nessie/native responsibilities. No
production enrollment, silent grandfathering or renewal of unrelated human
grants is included. See [Machine enrollment v1](Auth/machine-enrollment.md).

## Invitation destination continuity (12 November 2026)

The accepted team remains the product destination after mail-bound invitation
acceptance. Products opt in with signed `login_flow.invitation_return_target`;
UOA adds public organisation/team references only to an exactly allowlisted
browser continuation. These references are not credentials. The product keeps
its PKCE, current membership and exact-team authorization checks. See
[Invitation return](Auth/invitation-return.md).


## Central browser billing — 15 November 2026

Nessie uses one instance-superuser-managed Browserbase account. UOA reserves live
prepaid funds and budgets before creation, freezes the original payer and tariff,
and settles provider-reported started minutes at the verified usage rate plus 10%.
Nessie absorbs the fixed monthly fee. Browser runtime credentials are purpose-bound;
organisation/team administrators cannot publish tariffs. Unusual receipts use the
existing operator exception review with auditable capped charges and waivers.
See [browser billing](Auth/browser-billing.md) for setup, recovery and verification.

Seat migration upgrades must run under the production owner's non-superuser
privileges. The invitation trigger privilege correction and narrowly verified
startup retry preserve the original SQL and failed-attempt history; see
[deployment recovery](deploy.md#recovering-from-a-failed-migration).

Cloud Run rollout must recover from an older failed desired traffic target by
verifying and promoting the exact new revision and merged-commit image digest.
Service health from the previous revision is not rollout evidence; see
[deployment](deploy.md#github-actions-configuration).

Nessie access projections must tolerate concurrent logins without rewriting an
existing seat cohort or taking its roster write lock. First creation retains
locked cohort capture and bounded whole-transaction serialization retries.
Paid dispatch admission keeps its roster fence; conflicts never grant access or
extend the allowance. See [payment admission](Billing/nessie-payment-admission.md).


## Partner signing keys between assertions (17 November 2026)

Clarifies "2026-10-14 Subject verification dependency outages" and the
subject-assertion rules above; nothing there is withdrawn.

UOA may keep a product's public JWKS in process memory for a bounded time
(default 60 seconds, `PARTNER_JWKS_CACHE_SECONDS`; `0` disables it) rather than
fetch it for every subject assertion. This is public key material, not a trust
decision:

- Every assertion is still verified in full: signature, issuer, audience,
  lifetime, `jti`, the live credential epoch and current membership.
- A token the kept keys do not match (unknown `kid` or signature mismatch) reads
  the JWKS again before it is refused, at most once every five seconds per key
  set. A product's rotation therefore takes effect on the first token signed by
  the new key.
- A key the product removed can keep verifying for at most the keep window.
  Disabling the domain or its secret in UOA still takes effect on the next
  request, because those are read from the database every time.
- Keys are "unavailable" when they have to be read and cannot be. A failed read
  keeps nothing, is never answered from an older copy, and returns
  `INTEGRATION_JWKS_UNAVAILABLE` exactly as before. No negative result is kept.

Config JWTs are unchanged: fetched and verified on every request (22.2, 22.4).
Between those fetches UOA may reuse an idle connection to the product's config
host (`CONFIG_FETCH_KEEP_ALIVE_SECONDS`, default 30; `0` disables it). The
destination is still resolved and vetted before every request, and a kept
connection is only ever to the address that passed that check.

Product data-API answers carry `Server-Timing: queue;dur, total;dur` (the wait
for a bulkhead slot and the whole time on the instance). Durations only.

`GET /org/me` has always validated the caller's original proof inside its
transaction. It now also returns what it validated, as an `assurance` object
with the fields of `POST /org/assurance/validate` plus `org_id` and `team_id`,
when the credential carried a proof and the person holds a role on the domain
(the same role requirement as the validate route). A product that needs both
answers for one person and one team can ask once instead of twice. No check is
removed: an absent object means "ask the validate route", never "no proof
needed".

### Product account deletion

An operator may register a logical product and its native app identifiers, backend domains and exact UOA setting keys in Admin Apps. Personal products erase the user's product data. Organisation-aware products also preserve genuinely shared company records with personal attribution removed except for disclosed protected evidence. Unmapped products cannot initiate this workflow. A product request covers only that product, independent of UOA-wide deletion and its existing queue.

The hosted product form binds mailbox proof, enrolled TOTP, account epoch and confirmation to the selected product. It rechecks the policy and impact before committing. A user can separately confirm an eligible named organisation or team owned by that user when UOA can establish exclusive scope. The product form never authorises deletion of the global identity. Other memberships survive. External systems acknowledge only completed cleanup for their assigned revision. The receipt remains usable after sign-out.

A multi-team participant keeps the shared directory. An outstanding invitation, a configured enterprise directory, or evidence of another product prevents automatic classification of a workspace as exclusive. Eligible named workspace requests require platform administration to confirm external dependencies before the existing entity job starts. Each backend binds its stored sessions and offline writes to the current product registration generation. A verified deliberate rejoin after erasure creates fresh access and preserves the historical receipt. Completion mail is delivered after the last required acknowledgement.

### Admin tariff assignments from November 2026

Saving or removing an organisation or team tariff assignment in Admin takes effect for new usage at the recorded UTC instant. Earlier usage keeps its terms. Admin changes issue no refunds or credits. Existing subscription and contract protections still apply. Previously scheduled assignments retain their dates until changed.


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

## Admin directory onboarding

A current, MFA-verified platform superuser can start at Directory → Onboarding.
Search active organisations by name, slug, website service or owner. Search teams
inside the selected organisation. A new organisation needs an existing owner
identified by account ID in the selected service's user scope. Its default team
is created automatically. An operator may also create another team.

Only confirmation on Review applies changes. Review up to 200 distinct email
addresses. Existing accounts join directly under the Admin membership rules.
New recipients receive a team invitation and complete their own account setup
even when public sign-up is off. A replacement invitation is explicit. Members
are the default. Confirm team admins individually by selecting their role, then
check the list before submission. This flow does not change existing roles,
restore deactivated memberships, grant platform access or create product tenants.

The server resolves the active service's accepted integration and verifies
its signed configuration, current domain key and backend organisation policy.
A changed plan requires a new review. Record the operation with the memberships
and invitation records in one transaction. Collect applicable seat funding
before attempting mail. Report unconfirmed deliveries separately. Check the
original operator's request ID after a lost response before repeating any work.
