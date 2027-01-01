# Deployment

For Scaleway provider configuration and migration, see [Scaleway deployment](scaleway-deployment.md).

Team billing modes introduce LIVE-default collection and independently bound
LIVE/TEST credentials. Before merging or activating that rollout, follow
[the activation and reconciliation runbook](Billing/team-billing-modes.md).
Legacy-only production configuration must not activate the new billing runtime.

## Production on Scaleway (since 2026-12-10)

UOA moved off Google Cloud Run on 2026-12-10. The old Google Cloud project
`gen-lang-client-0561071620` entered deletion on 2026-12-11, so the Cloud Run,
Cloud SQL, Artifact Registry and Google Secret Manager resources named further
down no longer exist. Those sections are kept as history. Provider settings
and the migration itself are in [Scaleway deployment](scaleway-deployment.md).

| What | Where |
| --- | --- |
| Host | One Scaleway instance in `fr-par-1`; `authentication.unlikeotherai.com` resolves to it |
| HTTPS | Caddy on the host terminates TLS and proxies to `127.0.0.1:3000` |
| App | Docker container `uoa-scaleway-production`: `--network host`, `HOST=127.0.0.1`, `PORT=3000`, `--restart unless-stopped`, image `unlikeotherauthenticator:<full commit SHA>` |
| Database | PostgreSQL 16 on the same host, loopback only; `DATABASE_URL` and `DATABASE_ADMIN_URL` keep the separate `uoa_app` and `uoa_admin` roles |
| Secrets | Scaleway Secret Manager (`fr-par`), passed to the container as environment variables at `docker run` |
| Key custody, invoices | Scaleway Key Manager and Object Storage (`scaleway_kms`, `scaleway_s3`) |

### Merging to `main` does not deploy

The GitHub Actions **Deploy** workflow ([deploy-main.yml](../.github/workflows/deploy-main.yml))
still targets Cloud Run in the deleted project and is disabled. A merge reaches
production only when someone deploys it by hand. Before assuming a merged change
is live, check the image tag of the running container:

```bash
ssh root@<uoa-host> \
  'docker inspect uoa-scaleway-production --format "{{.Config.Image}} {{.State.StartedAt}}"'
```

### Deploying a release by hand

1. Build the image for the commit on a Linux worker (Builderella, `docker build`
   with the repository `Dockerfile`). Tag it `unlikeotherauthenticator:<full SHA>`,
   export it with `docker save`, and record the archive's SHA-256.
2. Load it on the host (`docker image load` over SSH). Confirm the tag, image ID
   and checksum there.
3. Recreate the container from the running one: same name, `--network host`,
   `--restart unless-stopped`, the same environment, and only the image changed.
   Rename the old container to `uoa-prev-<stamp>` and stop it rather than
   removing it, so a rollback is a rename and `docker start`.
4. Startup applies pending Prisma migrations through `DATABASE_ADMIN_URL` before
   the API listens. Read [migrations at boot](#migrations-run-at-container-boot--what-that-costs)
   before deploying a release that adds one: a migrated database may not be
   readable by the previous image.
5. Wait for `http://127.0.0.1:3000/health` on the host, then check
   `https://authentication.unlikeotherai.com/health` and a real sign-in.
6. Once the new container is healthy, remove the stopped `uoa-prev-*` container.

Never print the container environment with `docker inspect` or `env`: it holds
every runtime secret, including multi-line private keys. Compare names or values
in a script on the host and print only the result.

### Changing a secret

Secret Manager is the source of truth, but the container reads its environment
only at `docker run`. A new secret version has no effect until the container is
recreated.

1. Add a new version to the Scaleway secret and read it back to confirm it.
2. Recreate the container as in step 3 above with the new value; the image and
   every other variable stay the same.
3. Check health and the flow that uses the secret.

### Google sign-in OAuth client

"Continue with Google" for every UOA product and for Admin uses the OAuth web
client **UnlikeOtherAuthenticator** in Google Cloud project
`unlikeotherai-play-releases` (display name **UnlikeOtherAI**). The project is on
the company billing account "UOA billing JR" and also holds the Play publishing
service account. Its OAuth consent screen is External and In production, uses
only the basic `openid email profile` scopes, and needs no Google verification
while it has no logo. App name UnlikeOtherAI, home page `https://unlikeotherai.com`,
authorised domain `unlikeotherai.com`.

- Client ID: `375276970449-42iojpqokmkca1n7dicb95gh5gk48tl4.apps.googleusercontent.com`
- Authorised redirect URI: `https://authentication.unlikeotherai.com/auth/callback/google`
- Runtime variables `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, from Scaleway
  secrets `google-client-id` and `google-client-secret`

The previous client lived in `gen-lang-client-0561071620`. When that project was
deleted, Google answered every UOA Google sign-in with `deleted_client`, from
about 2026-12-15 until the new client went live on 2026-12-17. Products reported
it as users being signed out of Google. If Google sign-in fails for every product
at once, check this client first.

## Former target: Google Cloud Run (retired 2026-12-10)

- **Platform:** Google Cloud Run
- **Region:** `europe-west1`
- **Service name:** `uoa-auth`
- **Domain:** `https://authentication.unlikeotherai.com`
- **GCP Project:** `gen-lang-client-0561071620`
- **Artifact Registry:** `europe-west1-docker.pkg.dev/gen-lang-client-0561071620/uoa-docker/uoa-auth`
- **Cloud SQL:** `gen-lang-client-0561071620:europe-west1:uoa-auth-db`

## How to deploy

### Automatic deploys

> Retired: the Deploy workflow is disabled and its Cloud Run target no longer exists. See [Merging to `main` does not deploy](#merging-to-main-does-not-deploy).

- Push to `main` triggers GitHub Actions workflow [deploy-main.yml](/System/Volumes/Data/.internal/projects/Projects/UnlikeOtherAuthenticator/.github/workflows/deploy-main.yml).
- The workflow:
  - authenticates to Google Cloud via GitHub OIDC workload identity
  - builds the API, Auth UI, and Admin UI into one container image and pushes it to Artifact Registry
  - deploys the new image to Cloud Run service `uoa-auth`; revision startup
    applies Prisma migrations through the separate `DATABASE_ADMIN_URL`, then
    runs the API with the original `DATABASE_URL`
  - checks `https://authentication.unlikeotherai.com/health`

The production root `https://authentication.unlikeotherai.com/` is a Tailwind holding page with links to Admin, `/llm`, and `/api`. The Admin UI is served by the same Cloud Run API service at `https://authentication.unlikeotherai.com/admin`.

### Migrations run at container boot — what that costs

`docker/start-production.sh` runs `prisma migrate deploy` when a revision starts,
**while the previous revision is still serving traffic**. Two consequences that
are easy to miss:

- **Locks are shared with live traffic.** A migration that `DROP`s/`CREATE`s a
  policy, adds a trigger, or alters a table takes `ACCESS EXCLUSIVE`. PostgreSQL
  queues every later request behind a *waiting* `ACCESS EXCLUSIVE`, so a single
  in-flight read is enough to stall all auth queries on that table for as long as
  that read runs — measured at **10,110 ms** for a plain
  `SELECT count(*) FROM org_members` behind a 12 s reader.
  **Every migration that touches a live table must open with**
  ```sql
  SET lock_timeout = '5s';
  SET statement_timeout = '120s';
  ```
  so it aborts instead of parking the service behind a lock queue. See
  `API/prisma/migrations/20260730180000_org_member_active_org_domain_constraint/migration.sql`.

  `20260816140000_team_invite_actionable_invariants` follows the same shape and adds the ordering
  rule that matters for constraint migrations: **normalise the data before adding the rule, and
  never validate a rule against history.** It bounds its timeouts, then collapses duplicate
  actionable `team_invites` rows in a stable `created_at, id` order (earliest kept, the rest
  revoked `REPLACED`) and terminalises actionable `owner`-role invitations (revoked `REVOKED`), and
  only then builds the partial unique index — so the build cannot fail on data production
  plausibly holds. Every CHECK it adds is `NOT VALID`: accepted historical rows, including accepted
  `owner` invitations and any row that already violated terminal coherence, are never rewritten or
  scanned by the deploy, while Postgres still enforces the rule on every new write and on any
  future UPDATE of an old row. Both cleanups set `revoked_reason`, preserving
  `20260815090000_team_invite_revocation`'s invariant that a set `revoked_at` always carries one.
  `API/tests/integration/team-invite-actionable-invariants-migration.test.ts` replays the shipped
  file over deliberately dirty data and asserts each of those outcomes.

- **A half-applied migration crash-loops the service.** See below.

### Recovering from a failed migration

For migrations that explicitly wrap their SQL in `BEGIN` / `COMMIT`, the schema
rolls back on failure. Prisma does not wrap every PostgreSQL migration in a
transaction automatically. The **bookkeeping does not roll back**: `_prisma_migrations` is left with
`finished_at NULL, rolled_back_at NULL`, and every subsequent boot then fails
with **P3009**. `start-production.sh` runs under `set -eu`, so the container
exits — a crash loop and a total auth outage until an operator intervenes. The
script detects P3009 specifically and prints this runbook to the container log
rather than dying silently.

The invitation-seat rollout has a narrowly scoped automatic recovery before
Prisma starts. Migration `20261104233000_anniversary_seats` revoked `TRIGGER`
from `uoa_admin`, including when that role owns the table. This prevented
`20261115155000_invitation_seat_funding` from creating its payment trigger in
production on 15 November 2026; superuser fixtures did not expose it.

The additive `20261115154500_invitation_trigger_privilege` migration restores
only `TRIGGER` on `billing_automatic_seat_changes` to the existing migration
role before the invitation migration runs. All published migration bytes stay
unchanged. For the already failed attempt, startup verifies the exact shipped
SHA-256, a single matching unfinished row, ownership and absence of the new
columns, functions and indexes. It takes Prisma's migration lock while checking
rollback state, restores the missing privilege, then uses Prisma's supported
`migrate resolve --rolled-back` command. The failed attempt remains recorded;
the following deploy applies the original SQL and records its successful attempt.
Recovery replicas serialize separately and unknown or partial states stop startup.
No customer rows, balances, invoices or runtime-role privileges change.

`invitation-migration-recovery.test.ts` reproduces the failure with a non-superuser
member of the table-owning role, exercises refusal and concurrent recovery, then
applies the remaining migrations through the real Prisma CLI. It also verifies
an upgrade that has not failed yet. CI runs this suite separately because it
deliberately exercises the database-wide migration lock.

Recover, connected as `DATABASE_ADMIN_URL`:

```sql
-- 1. Identify it and read WHY it failed. `logs` holds the database error.
SELECT migration_name, started_at, finished_at, rolled_back_at, logs
  FROM _prisma_migrations
 WHERE finished_at IS NULL;
```

```bash
# 2. Fix the underlying cause first (see `logs`). For
#    20260730180000_org_member_active_org_domain_constraint that means resolving
#    pre-existing one-active-organisation-per-user-per-domain violations — the
#    migration's pre-flight names every offending (user, domain) pair and gives
#    the remediation query in its HINT.

# 3. Only after proving transactional rollback, preserve the failed attempt with
#    Prisma's rollback marker (never `--applied`). Ship a diagnosed automatic
#    recovery when one is required; do not hand-edit or delete the row.
DATABASE_URL="$DATABASE_ADMIN_URL" \
  npx prisma migrate resolve --rolled-back <migration_name>

# 4. Redeploy. The migration re-runs from scratch.
```

**Do not trust a failed deploy's status alone.** Killing the `prisma` process
does not kill its schema-engine child, which can keep working for ~20 s after the
CI step reports failure — so the workflow result and the actual database state
can disagree. Always read `_prisma_migrations` before acting.

### GitHub Actions configuration

Configured as GitHub repository variables:

| Variable                           | Value                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GCP_PROJECT_ID`                   | `gen-lang-client-0561071620`                                                                   |
| `GCP_REGION`                       | `europe-west1`                                                                                 |
| `GCP_CLOUD_RUN_SERVICE`            | `uoa-auth`                                                                                     |
| `GCP_ARTIFACT_REGISTRY_REPOSITORY` | `uoa-docker`                                                                                   |
| `GCP_WORKLOAD_IDENTITY_PROVIDER`   | `projects/193510011126/locations/global/workloadIdentityPools/github-actions/providers/github` |
| `GCP_SERVICE_ACCOUNT`              | `gha-uoa-auth-deploy@gen-lang-client-0561071620.iam.gserviceaccount.com`                       |

The workload identity provider is restricted to GitHub repository `UnlikeOtherAI/UnlikeOtherAuthenticator`.

Every main-branch deployment names its candidate revision from the GitHub run ID
and attempt, submits creation asynchronously without assigning traffic, and checks that exact revision's
Ready condition and image digest against the image tagged with the merged SHA.
The check is bounded to 30 attempts with four-second delays. It does not wait
for service-wide readiness: that can still refer to a failed older traffic target,
which otherwise prevents the workflow from reaching its replacement promotion.
After candidate verification, the workflow
explicitly routes 100% of service traffic to that revision, and verifies it is
the `latestReadyRevisionName` before probing the public health endpoints. This
explicit promotion is required after a canary or rollback pins traffic to a
named revision: a successful image upload plus a health response from the old
revision is not a successful deployment.

An imported candidate may not have started a container yet. Promotion must still
pass Cloud Run startup, including migration recovery, and the public health
probes. A failed candidate, mismatched digest or expired readiness check never
promotes traffic. The actual shell regression is
`API/tests/unit/cloud-run-route-recovery.test.ts`.

### Manual fallback

> Retired with Cloud Run. Use [Deploying a release by hand](#deploying-a-release-by-hand).

```bash
# 1. Get the current commit hash for the image tag
TAG=$(git rev-parse --short HEAD)

# 2. Build the Docker image via Cloud Build
gcloud builds submit \
  --tag europe-west1-docker.pkg.dev/gen-lang-client-0561071620/uoa-docker/uoa-auth:$TAG \
  --region=europe-west1

# 3. Deploy to Cloud Run
gcloud run deploy uoa-auth \
  --region europe-west1 \
  --image europe-west1-docker.pkg.dev/gen-lang-client-0561071620/uoa-docker/uoa-auth:$TAG

# 4. Verify
curl https://authentication.unlikeotherai.com/health
```

## Domain credential digest migration (2026-12-11)

Apply `20261211110000_digest_refresh_client_credentials` with the API release. New access tokens carry the non-secret `ClientDomain.id` rather than the domain bearer in `client_id`; relying parties must not treat that claim as `SHA256(domain + clientSecret)`. The migration rewrites refresh and debug-grant credential bindings to prefixed SHA-256 digests. Old and new bindings remain accepted for existing sessions, so no forced logout is required. Coordinate any relying party that reads `client_id` before promotion.

Deploy and verify consumers first. Nessie must accept the public ID with the exact `client_binding` documented in /api and retain the previous comparison for older issuers during transition. Rehearse sign-in, refresh, and team switch before promotion. The pre-migration server cannot read digested rows. Drain old writers before migration and use a digest-aware revision for rollback. Do not roll traffic back to a plaintext-only reader after migration.

## Environment variables

Set via Cloud Run service config:

| Variable                                    | Source                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_PROXY`                              | Optional comma-separated trusted proxy IPs, CIDRs, or named ranges; default `loopback,linklocal` for Cloud Run/local ingress. Self-hosted deployments must set their actual proxy network (for example a Docker/Caddy CIDR) so request IPs, rate-limit buckets and login/audit logs use the real client address. Never trust public peers by hop count alone. Booleans, hop counts, malformed CIDRs and wildcard `0.0.0.0/0` or `::/0` are rejected. |
| `AUTH_ACCESS_STATUS_ENABLED`               | Optional access-status debugging only. Default `false`; unset/false removes the login entry and returns 404 on all website/native lifecycle-status start/verify endpoints before work, including previously issued proofs. Set `true` only on the auth-server environment for intentional diagnostics; restart/redeploy to apply. Independent of `DEBUG_ENABLED` and product config. |
| `AUTH_SERVICE_IDENTIFIER`                   | Optional plain override; internal issuer/audience for service-issued tokens. Defaults to the `PUBLIC_BASE_URL` host and is not required in client config JWTs                                                                                                                                                                                                                                                                                                     |
| `ADMIN_AUTH_DOMAIN`                         | Optional plain override; domain allowed into the Admin panel. Defaults to the resolved auth service identifier                                                                                                                                                                                                                                                                                                                                                    |
| `ADMIN_ACCESS_TOKEN_SECRET`                 | Secret Manager: `uoa-admin-access-token-secret`; used to sign tokens issued for `ADMIN_AUTH_DOMAIN`; route-level requirement for admin access                                                                                                                                                                                                                                                                                                                     |
| `ADMIN_CONFIG_JWT`                          | Secret Manager: `uoa-admin-config-jwt`; signed RS256 config JWT served from `/internal/admin/config`; must disable registration, allow only `google` and/or `email_password` in `enabled_auth_methods`, and set `2fa_enabled: true`. Update the signed config before deploying the Admin MFA boundary; Admin token exchange and protected routes require `twofa: true`                                                                                                                                                                                                                                                                                                             |
| `ADMIN_BOOTSTRAP_EMAILS`                    | Optional comma-separated allowlist of emails allowed to bootstrap the initial `SUPERUSER` on `ADMIN_AUTH_DOMAIN`. Unset → first admin-domain login wins                                                                                                                                                                                                                                                                                                           |
| `CONFIG_JWKS_URL`                           | Plain value: `https://authentication.unlikeotherai.com/.well-known/jwks.json`; trusted JWKS URL for RS256 config JWT verification; route-level requirement for config-backed auth                                                                                                                                                                                                                                                                                 |
| `CONFIG_JWKS_JSON`                          | Secret Manager: `uoa-auth-config-jwks-json`; public JWKS JSON served from `/.well-known/jwks.json`; must contain public keys only                                                                                                                                                                                                                                                                                                                                 |
| `PUBLIC_BASE_URL`                           | Plain value: `https://authentication.unlikeotherai.com`                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DATABASE_URL`                              | Secret Manager: `uoa-auth-database-url`; runtime connection used for post-context tenant DB paths; production must connect as `uoa_app` and must not have `BYPASSRLS`                                                                                                                                                                                                                                                                                             |
| `DATABASE_ADMIN_URL`                        | Secret Manager: `uoa-auth-database-admin-url`; bootstrap/admin connection used for the production migration subprocess, domain-hash auth, admin routes, auto-onboarding, claim flow, retention pruning, audit log, and `/.well-known/jwks.json`; must connect as a `BYPASSRLS` role (`uoa_admin`). Application-client fallback to `DATABASE_URL` is for explicit development/test environments only; production container startup fails when this value is absent |
| `SHARED_SECRET`                             | Secret Manager: `uoa-auth-shared-secret`; generate with `openssl rand -base64 48`; a short or guessable value is brute-forceable offline from any leaked peppered digest, and rotating it later invalidates every domain-hash bearer and refresh token                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GOOGLE_CLIENT_ID`                          | Secret Manager: `uoa-auth-google-client-id`                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GOOGLE_CLIENT_SECRET`                      | Secret Manager: `uoa-auth-google-client-secret`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `APPLE_CLIENT_ID`                           | Secret Manager: `uoa-auth-apple-client-id`; web Services ID `com.unlikeotherai.authentication.web`                                                                                                                                                                                                                                                                                                                                                                  |
| `APPLE_TEAM_ID`                             | Secret Manager: `uoa-auth-apple-team-id`; UnlikeOtherAI s.r.o. team `23B7GTLBN7`                                                                                                                                                                                                                                                                                                                                                                                     |
| `APPLE_KEY_ID`                              | Secret Manager: `uoa-auth-apple-key-id`; active Sign in with Apple key ID `WGCF4V8A9L`                                                                                                                                                                                                                                                                                                                                                                               |
| `APPLE_PRIVATE_KEY`                         | Secret Manager: `uoa-auth-apple-private-key`; matching `.p8` contents, concealed in the UOA 1Password Developer Environment; never log or commit the PEM                                                                                                                                                                                                                                                                                                           |
| `FACEBOOK_CLIENT_ID`                       | Secret Manager: `uoa-auth-facebook-client-id`; Meta UnlikeOtherAI app with exact `/auth/callback/facebook` redirect and `email` permission |
| `FACEBOOK_CLIENT_SECRET`                   | Secret Manager: `uoa-auth-facebook-client-secret`; source copy concealed in the UOA 1Password Developer Environment |
| `GITHUB_CLIENT_ID`                          | Secret Manager: `uoa-auth-github-client-id`; UnlikeOtherAI OAuth app with exact `/auth/callback/github` redirect and wildcard matching off                                                                                                                                                                                                                                                                                                                              |
| `GITHUB_CLIENT_SECRET`                      | Secret Manager: `uoa-auth-github-client-secret`; source copy concealed in the UOA 1Password Developer Environment                                                                                                                                                                                                                                                                                                                                                       |
| `LINKEDIN_CLIENT_ID`                        | Secret Manager: `uoa-auth-linkedin-client-id`; UnlikeOtherSSO OpenID Connect app with exact `/auth/callback/linkedin` redirect                                                                                                                                                                                                                                                                                                                                |
| `LINKEDIN_CLIENT_SECRET`                    | Secret Manager: `uoa-auth-linkedin-client-secret`; source copy concealed in the UOA 1Password Developer Environment                                                                                                                                                                                                                                                                                                                                            |
| `X_CLIENT_ID`                               | Secret Manager: `uoa-auth-x-client-id`; confidential X OAuth 2.0 web app with the exact `/auth/callback/x` URL                                                                                                                                                                                                                                                                                                                                                 |
| `X_CLIENT_SECRET`                           | Secret Manager: `uoa-auth-x-client-secret`; keep the source copy concealed in the UOA 1Password Developer Environment                                                                                                                                                                                                                                                                                                                                         |
| `MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK`        | Secret Manager: `uoa-auth-mcp-oauth-access-token-private-jwk`; RS256 private JWK (JSON) for confidential resource tokens and optional public-profile tokens. Its public half is served at `/oauth/jwks.json`; key presence alone does not open public OAuth routes                                                                                                                                                                                                |
| `MCP_OAUTH_PUBLIC_PROFILE_ENABLED`          | Plain production value: `false` for the confidential-only Ledger rollout. Set `true` only in a separate reviewed change that also configures the dedicated public profile                                                                                                                                                                                                                                                                                         |
| `MCP_OAUTH_DOMAIN`                          | Required only when `MCP_OAUTH_PUBLIC_PROFILE_ENABLED=true`; must be a dedicated first-party tenant distinct from `ADMIN_AUTH_DOMAIN` and customer domains                                                                                                                                                                                                                                                                                                         |
| `MCP_OAUTH_RESOURCES_SUPPORTED`             | Used only by the explicitly enabled public profile; case-sensitive RFC 8707 resource allowlist                                                                                                                                                                                                                                                                                                                                                                    |
| `USER_ACCESS_TOKEN_PRIVATE_JWK`             | Secret Manager: `uoa-auth-user-access-token-private-jwk`; dedicated current RS256 private RSA JWK for the user access token relying parties receive. Optional — unset leaves the token HS256 over `SHARED_SECRET`, which cannot be published and so cannot be verified by a relying party. Set it together with the public set; see `Docs/Auth/access-token-verification.md`                                                        |
| `USER_ACCESS_TOKEN_PUBLIC_JWKS_JSON`        | Secret Manager: `uoa-auth-user-access-token-public-jwks-json`; public-only JWKS with the current key plus retired keys still inside an unexpired token's TTL. Must contain the current private key's `kid`. Served at `GET /oauth/jwks.json`. UOA accepts HS256 and RS256 throughout, so enabling and rolling back are both safe                                                        |
| `TARIFF_SNAPSHOT_PRIVATE_JWK`               | Secret Manager: `uoa-auth-tariff-snapshot-private-jwk`; dedicated current RS256 private RSA JWK for signed tariff snapshots. Configure it only with the matching public JWKS; do not reuse another UOA signing key                                                                                                                                                                                                                                                |
| `TARIFF_SNAPSHOT_PUBLIC_JWKS_JSON`          | Secret Manager: `uoa-auth-tariff-snapshot-public-jwks-json`; public-only JWKS containing the current tariff key and overlapping retired verification keys. The current entry must exactly match the private key's `kid`, modulus, and exponent                                                                                                                                                                                                                    |
| `BILLING_ACTOR_AUDIENCE_MODE`               | Plain `warn` (default) or `enforce`. Whether an `X-UOA-Actor` assertion naming only the legacy constant audience is accepted-and-logged or refused with `BILLING_ACTOR_AUDIENCE_MISMATCH`. An assertion naming the exact endpoint is accepted in both modes; anything else is refused in both. Flip to `enforce` only once the legacy-audience warning has been silent for every product — see `Docs/Auth/billing-actor-assertions.md`                                                     |
| `PRODUCT_API_MAX_CONCURRENCY`               | Plain per-instance cap on concurrently executing product data-API requests (`/org/*`, `/domain/*`, `/settings/*`, `/internal/org/*`, `/avatar/*`, `/email/*`); default `2`. Sized from the pool caps below: two in flight always leave at least one app and one admin connection for `/auth/*`. Never limits sign-in, `/oauth/*`, `/2fa/*`, `/integrations/*`, `/internal/admin/*` or billing |
| `PRODUCT_API_QUEUE_WAIT_MS`                 | Plain wait budget for an excess product-API request before `503 PRODUCT_API_BUSY` + `Retry-After: 1`; default `3000`, must stay well under the 30 s request timeout                                                                                                                                                                                                                                                                                                  |
| `CONFIG_FETCH_KEEP_ALIVE_SECONDS`           | Plain number of seconds an idle connection to a product's config URL is kept for the next config fetch; default `30`, `0` opens a new connection for every fetch. The config itself is still fetched and verified on every request |
| `PARTNER_JWKS_CACHE_SECONDS`                | Plain number of seconds a product's public signing keys (its JWKS) are kept between subject assertions; default `60`, `0` fetches them for every assertion. See "Kept partner signing keys" below |
| `PRODUCT_API_MAX_QUEUE`                     | Plain queue depth beyond which excess product-API requests are refused at once; default `32` (what two slots can drain inside the wait budget)                                                                                                                                                                                                                                                                                                                                                |
| `STRIPE_BILLING_ENABLED`                    | Plain safety gate. Production default is `false`; Stripe and Ledger collection calls are forbidden until every launch prerequisite below is verified                                                                                                                                                                                                                                                                                                              |
| `STRIPE_SECRET_KEY`                         | Secret Manager: dedicated Stripe restricted/live key for UOA billing. Presence alone does not enable billing                                                                                                                                                                                                                                                                                                                                                      |
| `STRIPE_WEBHOOK_SECRET`                     | Secret Manager: Stripe endpoint signing secret for `/billing/v1/stripe/webhook`; never reuse a product app key or Ledger key                                                                                                                                                                                                                                                                                                                                      |
| `STRIPE_USAGE_EXPORT_INTERVAL_MINUTES`      | Plain recurring collector interval, 5–1,440 minutes; workflow default 60                                                                                                                                                                                                                                                                                                                                                                                          |
| `STRIPE_AUTO_TOP_UP_INTERVAL_MINUTES`       | Plain exact-team automatic-credit-top-up poll interval, 1–60 minutes; default 1. It is inert while `STRIPE_BILLING_ENABLED=false`                                                                                                                                                                                                                                                                                                                                 |
| `STRIPE_PRE_BOUNDARY_SAFETY_LEAD_MINUTES`   | Plain horizon in which the additional pre-boundary safety timer is scheduled; workflow default 360 and must cover interval plus offset                                                                                                                                                                                                                                                                                                                            |
| `STRIPE_PRE_BOUNDARY_SAFETY_OFFSET_MINUTES` | Plain offset before UTC billing-period end for the safety pass; workflow default 1. This is not the final reconciliation                                                                                                                                                                                                                                                                                                                                          |
| `BILLING_SMS_POLICY_AUTORENEW_ENABLED`      | Plain `true`/`false`, workflow default `false`. Starts the daily SMS policy renewal job (ECB rate within the band; route bounds whose account price did not rise); see `Docs/Requirements/sms-deployment.md` §3 |
| `BILLING_SMS_POLICY_AUTORENEW_FX_BAND_BPS`  | Plain 1–2,000 basis points, default `500` (±5%): the largest move from the last accepted USD-per-EUR rate that the job accepts. Admin's Refresh and accept uses the same band |
| `BILLING_SMS_POLICY_AUTORENEW_LOOKAHEAD_DAYS` | Plain 1–20 days, default `7`: how far ahead of expiry the job re-attests route bounds and raises route alerts |
| `BILLING_CREDIT_FX_RATE_SOURCE`             | Plain `stripe` or `ecb`, workflow default `stripe`. The rate GBP and EUR credit top-ups are sold at: Stripe's live FX Quote base rate (`lock_duration: none`), or the accepted ECB snapshot from Admin › SMS policies. An unavailable source refuses with `BILLING_CREDIT_FX_RATE_UNAVAILABLE` and opens one `credit_fx_rate_unavailable` alert; UOA never switches source itself, so `ecb` is an explicit operator flip |
| `LEDGER_BILLING_BASE_URL`                   | Plain credential-free HTTPS Ledger origin, canonical production value `https://ledger.unlikeotherai.com`                                                                                                                                                                                                                                                                                                                                                          |
| `LEDGER_BILLING_APP_KEY`                    | Secret Manager: UOA's own dedicated, product-bound Ledger raw-metering reader app key. Never reuse a Nessie, DeepWater, DeepSignal, DeepTest, user, or webhook credential                                                                                                                                                                                                                                                                                         |
| `LEDGER_BILLING_APP_KEY_ID`                 | Plain immutable Ledger record ID for that exact UOA app key; copied into the signed assertion's `azp` and verified by Ledger                                                                                                                                                                                                                                                                                                                                      |
| `LEDGER_BILLING_ASSERTION_AUDIENCE`         | Exact Ledger service-assertion audience, canonical production value `https://ledger.unlikeotherai.com`                                                                                                                                                                                                                                                                                                                                                            |
| `UOA_BILLING_ASSERTION_SIGNING_PRIVATE_JWK` | Secret Manager: dedicated current RS256 private JWK used only for short-lived UOA→Ledger `metering.read` assertions                                                                                                                                                                                                                                                                                                                                               |
| `UOA_BILLING_ASSERTION_PUBLIC_JWKS_JSON`    | Secret Manager: public-only current and overlapping retired assertion keys served at `/billing/v1/service-jwks.json`; current public pair must match the private key                                                                                                                                                                                                                                                                                              |

`/llm` is a Markdown integration guide for LLMs and human readers. `/api` is the machine-readable JSON schema and config contract.

### Database role verification and rollback-safe rotation

`docker/start-production.sh` enforces the process boundary. In production it
requires both database URLs, gives only the `prisma migrate deploy` subprocess a
command-scoped `DATABASE_URL=$DATABASE_ADMIN_URL`, and then `exec`s Node with
the original `DATABASE_URL` untouched. It never prints either URL. Explicit
development and test databases may deliberately omit
`DATABASE_ADMIN_URL`, in which case migrations use `DATABASE_URL`. Do not move
the admin assignment into the parent shell or export it: that would silently
run the API as the RLS-bypassing principal.

Both database URLs carry a Prisma pool cap: `connection_limit=3` on
`DATABASE_URL` and `connection_limit=2` on `DATABASE_ADMIN_URL`, each with
`pool_timeout=20`. `uoa-auth-db` is a `db-g1-small` instance with 50
connections, shared with eleven other Cloud Run services. Without the cap each
instance's two Prisma clients opened a default-sized pool: on 2026-09-22 UOA
held 42 of the 50 slots, and every new revision failed at
`prisma migrate deploy` with "remaining connection slots are reserved". Keep
both parameters on any new version of either secret.

Those caps are also why the product-API bulkhead exists (`PRODUCT_API_*`
above, `API/src/middleware/product-api-bulkhead.ts`). Cloud Run admits 80
concurrent requests per instance, so on 2026-09-26 one product's burst of ~100
`GET /org/me` in a second held every pooled connection and every product's
sign-in failed with "Request failed". The bulkhead caps concurrently executing
product data-API requests per instance (default 2) and answers the excess with
`503 PRODUCT_API_BUSY` + `Retry-After: 1` after a short FIFO wait, so `/auth/*`
always finds a connection. Raise `PRODUCT_API_MAX_CONCURRENCY` only together
with the pool caps: it must stay below `connection_limit` on `DATABASE_URL`.

Every product-API answer reports `Server-Timing: queue;dur=<ms>, total;dur=<ms>`:
the wait for a slot and the whole time on this instance. With two slots, what a
request does while it holds one is the instance's throughput, so a caller's
latency under a burst is mostly `queue`.

### Kept partner signing keys

A product-signed subject assertion is verified against the product's JWKS. UOA
keeps that key set in process memory for `PARTNER_JWKS_CACHE_SECONDS` (default
60) instead of fetching it for every assertion, which used to cost a DNS lookup
and a new TLS connection to the product inside a held slot. Every assertion is
still verified. A token the kept keys do not match (unknown `kid` or a
signature mismatch) reads the JWKS again before it is refused, at most once
every five seconds, so a rotation works on the first token signed by the new
key; a key the product removed can verify for up to the keep window. A failed
read keeps nothing and is never answered from an older copy. Set the variable to
`0` to fetch for every assertion again (`API/src/services/partner-jwks-cache.service.ts`).

### Kept config connections

The config JWT is fetched from the product and verified on every request; that
has not changed. What `CONFIG_FETCH_KEEP_ALIVE_SECONDS` (default 30) keeps is
the connection: the pinned agent for one host at one vetted address is reused
for the next fetch instead of opening TCP and TLS again. The hostname is
resolved and checked against the public-destination rules before every request,
and a host that resolves to another address gets a new agent. A kept connection
that the product closed in the meantime fails once; that fetch is repeated on a
new connection before it is reported as `CONFIG_URL_NETWORK_ERROR`. A fetch that
ran out of time is not repeated. `0` restores a connection per fetch.

Production requires two genuinely distinct principals. `DATABASE_URL` must
report `current_user = 'uoa_app'`; `DATABASE_ADMIN_URL` must report
`current_user = 'uoa_admin'`, and only the latter may have `BYPASSRLS`. Merely
using two Secret Manager names is not evidence that the credentials differ.
The opt-in, read-only canary verifies the role split, confirms that `uoa_app`
cannot read the product billing control plane, and proves that an ordinary
pre-auth tenant transaction can receive cross-product choices only through the
explicit admin client:

```sh
RUN_PRODUCT_TEAM_RLS_TESTS=true \
  DATABASE_URL='<uoa_app DSN>' \
  DATABASE_ADMIN_URL='<uoa_admin DSN>' \
  pnpm --filter @uoa/api exec vitest run \
    tests/integration/product-team-policy-rls.test.ts
```

Product-team policy is a live token-issuance kill switch. Change
`client_domains.status`, `billing_services.active`, lifecycle
`billing_app_keys`, or integration acceptance only through the supported Admin
services: domain create/update, BillingService create, lifecycle app-key
create/revoke, and integration-request acceptance. Those paths take the global
exclusive product-policy advisory lock. Direct SQL changes are prohibited
because they can bypass issuance linearization; any future service-disable or
mapping mutator must take the same exclusive lock before its first policy read
or write. App-key secret rotation does not change this mapping rule.

Never print either DSN or place it in shell history. Keep
`STRIPE_BILLING_ENABLED=false` throughout this repair. To repair a drifted
runtime credential without an all-at-once cutover:

1. Keep the current deployed Secret Manager version enabled for rollback and
   confirm the pre-release on-demand backup is successful.
2. Deploy and verify the command-scoped migration startup boundary above while
   the current revision still uses its existing credentials. This is the
   bootstrap prerequisite for a later `uoa_app` runtime revision; without it,
   Prisma tries to migrate as `uoa_app` and the container correctly cannot
   start because that role has neither migration-table nor schema-create
   privileges.
3. Generate a new random `uoa_app` password and set it through an audited Cloud
   SQL administrator or credential-management path (for example, the Cloud SQL
   users set-password operation). Do not assume the runtime `uoa_admin` role has
   `CREATEROLE`. Construct the candidate DSN entirely in a protected local
   environment.
4. Run `SELECT current_user`, the canary above, API typecheck, and focused auth
   tests against the candidate before storing it.
5. Put the validated DSN in a separate temporary Secret Manager secret with an
   explicit numeric version, not in `uoa-auth-database-url`. Deploy a no-traffic
   revision pinned to that temporary secret version, verify startup/health and
   one same-domain plus one product-domain login, then move traffic gradually.
   The currently serving revision's `latest` reference cannot discover this
   separate secret. Keep one startup-boundary revision pinned to the old
   numeric `uoa-auth-database-url` version as the admin-runtime rollback target.
6. After the candidate revision holds 100% traffic and its post-cutover canaries
   pass, add the exact already-tested DSN as the next version of
   `uoa-auth-database-url`. Do not change `uoa-auth-database-admin-url`. Trigger
   the normal deployment workflow and verify that its new `latest` binding
   resolves to `uoa_app`; every subsequent workflow deployment then inherits
   the corrected runtime principal. Keep the temporary-secret revision as the
   immediate rollback while this canonical deployment is observed.
7. If a check fails before canonical promotion, move traffic back to the old
   startup-boundary revision; the canonical secret is still unchanged. If it
   fails after promotion, move traffic to the known-good temporary-secret
   revision. To restore the old admin runtime, disable the new canonical secret
   version, deploy the explicitly pinned old version, and verify health. Do not
   weaken RLS grants as a workaround.
8. After the observation window, disable superseded canonical runtime-secret
   versions, retire the temporary candidate secret only after no revision uses
   it, and record the rotation evidence. Keep the admin credential separately
   scoped and independently rotatable.

On 2026-07-21 the production-role canary found both configured DSNs connecting
as `uoa_admin`; no valid historical `uoa_app` secret version was available.
That credential repair is intentionally a separate, approved production
operation. Code deployment must not be represented as restoring RLS until the
canary passes with distinct roles.

The 2026-07-22 read-only release audit confirmed that `uoa_app` is a LOGIN role
without `BYPASSRLS`, `uoa_admin` is a LOGIN role with `BYPASSRLS`, 93 of 96
tables have RLS enabled, 92 force it, and 148 policies are installed. Runtime
secret versions 1 and 2 were obsolete PostgreSQL-superuser credentials and are
now disabled after rotating that superuser password. Version 3 is the only
enabled runtime-secret version and still authenticates as `uoa_admin`; no
stored credential authenticates as `uoa_app`. The candidate therefore requires
an audited `uoa_app` password reset and the staged cutover above.

The deploy workflow also reads two GitHub repository variables that are not
runtime application config:

- `UOA_STRIPE_BILLING_CONFIGURED` defaults to `false`. Only exact `true`
  attaches the two Stripe Secret Manager entries.
- `STRIPE_BILLING_ENABLED` defaults to `false`. Exact `true` additionally
  requires the configured flag and all Ledger collector identifiers, keeps one
  Cloud Run instance warm, and disables CPU throttling so the recurring
  scheduler and pre-boundary safety timer run. False deploys with zero minimum
  instances and throttled idle CPU unless enterprise SSO custody is configured.

Enterprise custody has its own deployment configuration, independent of billing:

- `UOA_ENTERPRISE_SSO_CONFIGURED` defaults to `false`. Exact `true` requires
  `ENTERPRISE_SSO_KMS_KEY` in the form
  `projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>`.
  The Cloud Run runtime service account needs encrypt/decrypt access to that
  dedicated symmetric wrapping key; IAM and actual KMS operations must be
  verified before preparing a product's assurance floor.
- A configured deployment forwards the key resource and explicitly selects
  `ENTERPRISE_SSO_CUSTODY_PROVIDER=gcp_kms`. The workflow replaces environment
  bindings on each deploy, so console-only settings are not durable setup.
  The wrapping key material stays in KMS. Local keyring custody remains an
  explicit self-hosted/development configuration outside this Cloud Run workflow.
- Enterprise configuration keeps one instance warm with idle CPU available for
  durable revocation delivery and domain continuity checks, even when Stripe
  collection is off. It neither enables a customer arrangement nor records
  consumer readiness; those exact product/org operations remain separate.

Unset both deployment variables for a deployment without enterprise custody.
The workflow refuses a key with a disabled configuration flag and refuses an
enabled flag without a valid key resource.

Tariff-signing, billing-assertion, and UOA's Ledger collector credentials are
wired on every deployment because they are required for signed entitlement and
reconciliation readiness; that does not enable Stripe or create billable
resources.

Contract invoice calculation is database-backed and remains available without
PDF storage. Issuance is deliberately fail-closed until an operator creates an
explicit issuer legal profile and configures a dedicated private object store.
Set `BILLING_INVOICE_STORAGE_PROVIDER=gcs`,
`BILLING_INVOICE_GCS_BUCKET` to a bucket with public access prevention, and
optionally `BILLING_INVOICE_GCS_PROJECT_ID`. Grant the Cloud Run runtime identity
create/read access only; invoice objects are create-only and are never deleted
or overwritten by the application. The deploy workflow accepts only `disabled`
or `gcs` in production and refuses `gcs` without the bucket variable.
Configure those values as GitHub repository variables; the main-branch workflow
passes them to Cloud Run on every deployment. It also forwards
`STRIPE_AUTO_TOP_UP_INTERVAL_MINUTES` (default `1`) so the documented bounded
auto-top-up cadence is not silently replaced by an old revision's environment.

The private key used to sign `ADMIN_CONFIG_JWT` is not attached to Cloud Run. Store it separately in Secret Manager as `uoa-auth-config-jwt-private-jwk` for rotation/signing operations only.

Before enabling the confidential exchange in production:

1. Create `uoa-auth-mcp-oauth-access-token-private-jwk` as an RSA private JWK
   with `alg=RS256`, a unique `kid`, and public `n`/`e` members; grant both the
   Cloud Run runtime identity and GitHub deployment identity Secret Manager
   accessor permission.

   > **This is a hard prerequisite for the entire confidential exchange, not an
   > optimisation.** `MCP_OAUTH_ACCESS_TOKEN_PRIVATE_JWK` is the key the service
   > uses both to SIGN confidential access tokens and to VERIFY them when they
   > come back. Until it is set, the exchange cannot mint
   > anything and the verifier fails with `MCP_OAUTH_DISABLED` (500) —
   > deliberately a server error, never a 401, so an unprovisioned deployment
   > cannot be mistaken for a bad token.
   >
   > **Verify before enabling any delegation mapping:**
   >
   > ```bash
   > curl -fsS https://<uoa-host>/oauth/jwks.json | jq '.keys | length'
   > ```
   >
   > A **404 means the key is not set** (`isOAuthAccessTokenJwksEnabled()` gates
   > the route on exactly this variable). A 200 with at least one key means the
   > profile is ready. Do not create delegation mappings — or tell a product
   > to start using them — until this returns 200, or every call will fail
   > with a 5xx.
2. Keep `MCP_OAUTH_PUBLIC_PROFILE_ENABLED=false`; confidential signing and JWKS
   publication do not require a public OAuth tenant.
3. Apply
   `20260719020000_add_confidential_delegation_mappings` before the application
   revision receives confidential exchanges.
4. Confirm every calling product (initially Nessie, DeepWater, DeepSignal, and
   DeepTest) has its own active registered `ClientDomain` and its own existing
   domain-hash app credential. Never distribute one product's credential to
   another product.
5. Confirm each source domain publishes its assertion signing public key at the
   same-host `jwks_url` in its config JWT.
6. In the authenticated Admin panel, open **Settings → Delegation mappings** and
   create one mapping per source domain, product and exact target HTTPS
   resource (a product that calls several resources gets one mapping each),
   with the smallest required subset of `ai.invoke`, `billing.read`, and the
   separately granted `token.provision`. The panel calls
   `/internal/admin/confidential-delegations` with the existing same-origin
   admin session; do not extract the browser token or expose a product
   credential. Mapping state is database-backed; do not add source/resource env
   fallbacks.

   For Nessie→Remember, first apply
   `20260930170000_add_memory_delegation_scopes`, then create a separate mapping
   to the exact configured Remember HTTPS resource. Grant `memory.read` and
   `memory.write` independently as required; existing inference/CRM mappings and
   their scopes are never reused or automatically widened. Verify both resource
   probes with the current UOA subject and selected organisation/team before
   enabling the Remember cohort in Nessie. This pairs deployments using existing
   UOA accounts; it does not create a second human account or per-user Remember
   credential.

   > ### ⚠️ `token.provision` — read before granting it
   >
   > `token.provision` is a high-trust delegation scope: it authorises the
   > source domain to provision tokens against the exact HTTPS `resource` the
   > mapping names (e.g. a dedicated provisioner such as Coder). It is never
   > implied by `ai.invoke`; grant it explicitly and only alongside the scopes
   > actually needed.
   >
   > `normalizeResource` plus exact-string audience matching mean the resource
   > IS the containment boundary — review it when granting the scope, and
   > confirm the source domain is a first-party backend you control.
   >
   > It does NOT reach UOA's own `/org/*` surface. `/org/*` authenticates the
   > domain pairing (domain-hash bearer + signed config JWT) directly and
   > accepts no resource token — see `Docs/brief.md` §24.8.
   >
   > To revoke, disable or delete the mapping — it fails closed before any
   > token is issued. Already-issued tokens remain valid until `exp` (bounded
   > by the confidential access-token lifetime), but every request re-reads the
   > user's credential epoch and `DomainRole`, so bumping the epoch or removing
   > the role revokes in-flight tokens immediately.

7. Verify `GET https://authentication.unlikeotherai.com/oauth/jwks.json` returns
   the configured public key, while discovery, registration, authorize, login,
   `/oauth/token` and `/oauth/revoke` return 404. Exercise correct and wrong product credentials,
   resource variants, scope widening, disabled mapping, replay, and selected
   user/organisation/team membership before enabling confidential callers.
8. For each approved chain, provision both independent mappings. The
   Nessie→DeepSignal→Ledger path requires Nessie's mapping to the exact
   DeepSignal API origin and DeepSignal's separate mapping to the exact Ledger
   resource, each with only `ai.invoke` unless another scope is explicitly
   approved. Nessie and DeepSignal must present their own registered credentials;
   never configure either product with the other product's key or a webhook
   signing secret.
9. Exercise the chained `subject_token_type=...:access_token` path with a
   UOA-issued token whose audience is exactly the authenticated DeepSignal
   origin. Verify wrong audience/issuer/signature, inactive original mapping,
   removed user/org/team, and either-hop scope widening fail; verify the output
   expiry does not exceed the inbound expiry and `act` records the upstream
   source/product. The access-token subject may be reused until expiry for
   concurrent instances; the original source-JWT assertion must remain one-time.

The secret value is one private RSA JWK JSON object with at least
`kty="RSA"`, `alg="RS256"`, `use="sig"`, non-empty `kid`, public `n`/`e`, and
private `d` (generated keys also include the CRT members). Generate it and send
it directly to Secret Manager without printing it to the terminal:

```bash
gcloud secrets describe uoa-auth-mcp-oauth-access-token-private-jwk \
  --project gen-lang-client-0561071620 >/dev/null 2>&1 ||
gcloud secrets create uoa-auth-mcp-oauth-access-token-private-jwk \
  --project gen-lang-client-0561071620 \
  --replication-policy=automatic

pnpm --filter @uoa/api exec node --input-type=module -e \
  'import { randomUUID } from "node:crypto"; import { exportJWK, generateKeyPair } from "jose"; const { privateKey } = await generateKeyPair("RS256", { extractable: true }); const jwk = await exportJWK(privateKey); Object.assign(jwk, { kid: `uoa-access-${randomUUID()}`, alg: "RS256", use: "sig" }); process.stdout.write(JSON.stringify(jwk));' |
gcloud secrets versions add uoa-auth-mcp-oauth-access-token-private-jwk \
  --project gen-lang-client-0561071620 \
  --data-file=-
```

### Billing tariff production prerequisites (not enabled)

Merging the code and database migration does not mint product credentials or
enable tariff lookups in production. Before connecting Ledger or another
product:

1. Provision `uoa-auth-tariff-snapshot-private-jwk` as a dedicated current
   private RSA JWK with `alg=RS256`, `use=sig`, and a unique `kid`. Provision
   `uoa-auth-tariff-snapshot-public-jwks-json` with the exact matching public key
   plus any retired keys still inside the rotation overlap. Grant the Cloud Run
   runtime identity access and configure both
   `TARIFF_SNAPSHOT_PRIVATE_JWK` and
   `TARIFF_SNAPSHOT_PUBLIC_JWKS_JSON`; UOA imports every configured key before
   serving and fails startup when any key is unusable.
2. Apply the migration and create each billing service with an explicit default
   tariff through the platform-superuser API. The account-scoping migration
   deliberately aborts if any pre-launch Stripe projection already exists,
   because no trustworthy Stripe account/mode can be inferred; explicitly
   reconcile or remove such rows before retrying rather than backfilling them.
3. Mint different named `uoa_app_…` keys for every application connection and
   endpoint purpose. Use `entitlement` for effective-tariff reads and
   `customer_lifecycle` for Checkout/summary/portal/cancellation; never reuse
   one key across those classes.
   Transfer its plaintext once through the approved secret channel; UOA cannot
   recover it later.
4. Bind each key to that caller's HTTPS actor issuer, the exact
   `https://authentication.unlikeotherai.com/billing/v1/effective-tariff`
   audience, and its RS256 public JWK.
5. Verify `/billing/v1/jwks.json`, a signed actor lookup, exact signed
   product/app-key/user/organisation/team binding, team/organisation/default
   precedence, key revocation, and the consumer's separately labeled raw usage,
   product-appropriate billable units (token-, search-, or research-equivalent),
   and price presentation before enabling charges.

For a product that also consumes a runtime UOA feature capability, provision
one active `App` row with that product's exact config domain, enable feature
flags, and create the exact flag definition with a fail-closed `false` default.
The backend stores the opaque `App.id` and calls
`GET /apps/:appId/flags?domain=<config-domain>&userId=<UOA-sub>&teamId=<UOA-team>`
using its own domain-hash credential. Production canaries must exercise that
real credential without printing it. Do not copy legacy local subscription or
feature fields automatically: they are not current authority. Until an
operator performs an explicit, audited UOA override import, legacy grants fail
closed.

Rotate tariff snapshot keys with an overlap:

1. Publish the new public key alongside the current and still-valid retired
   keys while continuing to sign with the old private key. Wait at least the
   JWKS cache lifetime (currently five minutes).
2. Switch `TARIFF_SNAPSHOT_PRIVATE_JWK` to the new key while every rolling
   revision serves the same overlapping public set.
3. After all old snapshots have expired, all traffic uses the new revision, and
   at least the snapshot lifetime (currently five minutes) has elapsed, remove
   the retired public key. Never remove it in the same rollout that changes the
   signer.

Tariff versions store `collection_mode = stripe | manual | none`, and signed
snapshots expose collection intent separately from usage rating.
`collection_mode=stripe` still does not mean collection is active: the Stripe
foundation is fail-closed behind `STRIPE_BILLING_ENABLED`.

Before enabling it in production:

1. Create and transfer a distinct UOA-owned Ledger raw-metering reader app key.
   Configure it for `metering.read` only; record the exact key ID separately.
2. Generate a dedicated billing-assertion RSA key pair, publish the public
   current/retired overlap through
   `UOA_BILLING_ASSERTION_PUBLIC_JWKS_JSON`, and configure Ledger to trust
   `https://authentication.unlikeotherai.com/billing/v1/service-jwks.json`.
   Rotate it with the same publish → wait → switch signer → wait → retire
   sequence used for tariff keys.
3. Provision Stripe test-mode API and webhook secrets. Create a dedicated UOA
   endpoint at `https://authentication.unlikeotherai.com/billing/v1/stripe/webhook`
   pinned to API version `2026-06-24.dahlia`; a different event API version is
   rejected. Subscribe it to exactly:
   - `checkout.session.completed`, `checkout.session.expired`;
   - `customer.subscription.created`, `customer.subscription.updated`,
     `customer.subscription.deleted`, `customer.subscription.paused`,
     `customer.subscription.pending_update_applied`, and
     `customer.subscription.resumed`;
   - `invoice.created`, `invoice.finalization_failed`, `invoice.paid`,
     `invoice.payment_failed`, `invoice.marked_uncollectible`, and
     `invoice.voided`;
   - `payment_intent.succeeded`, `payment_intent.payment_failed`,
     `payment_intent.processing`, `payment_intent.requires_action`, and
     `payment_intent.canceled`;
   - `setup_intent.succeeded`;
   - `refund.created`, `refund.updated`, `refund.failed`;
   - `charge.dispute.funds_withdrawn`,
     `charge.dispute.funds_reinstated`.

   Do not reuse or modify another product's endpoint. Confirm raw-body signature
   validation, signed/current reserved-metadata agreement, and idempotent replay.
   Prove a recurring add-on Checkout completion creates no entitlement until its
   exact undiscounted `subscription_create` `invoice.paid` event arrives. Then
   prove an amount, Price, discount, tax, credit, quantity, item, customer, or
   subscription mismatch remains retryable and cannot activate the add-on.
   While `STRIPE_BILLING_ENABLED=false`, invoice reconciliation events return a
   retryable error and are not recorded as consumed; reconcile them before or
   immediately after enabling collection. Other UOA lifecycle and corrective
   webhooks remain live when the collection gate is off. The API key must use an
   explicit `sk_test_`/`rk_test_` or `sk_live_`/`rk_live_` prefix; unknown mode
   fails startup. Confirm `/v1/account` resolves the intended Stripe account.

4. Mint a separate `customer_lifecycle` `uoa_app_…` key for each
   product/deployment. Use it for that product's mandatory post-SSO
   `/billing/v1/service-access/confirm` call, canonical statement, shared-credit
   and recurring-add-on reads, and customer billing lifecycle;
   bind only its own actor issuer/key and exact HTTPS return origins. Keep its
   `entitlement` key separate and origin-free.
5. Exercise credentialed current-month `group_by=service` and `group_by=user`
   `metering-usage-v1` reads plus the single exact-team
   `metering-portfolio-v1?group_by=user` read with `view=team_portfolio`. Prove
   v2 derives rating plus every service, origin, and user total from that one
   pinned snapshot; indirect or unattributed origin use must not become
   direct-access or cancellation evidence. Then verify UOA central
   rating, monthly fixed charges, add-ons/credits, rated-usage deltas, zero and
   negative corrections, lost-response replay, UTC month boundaries, the
   pre-boundary safety pass, and authoritative post-period `invoice.created`
   reconciliation against immutable Ledger cursors. Prove usage in the final
   minute reaches the draft invoice during Stripe's configured finalization
   grace period. For shared credits, race four independent product clients with
   distinct current cumulative cursors for the same exact team, force database
   arrival order to differ from Ledger capture order, and prove every read
   returns the newest projection, older captures are successful superseded
   no-ops, usage is debited only once, and every persisted snapshot is complete.
   Replay the winning cursor and prove it adds no adjustment or debit. Then
   apply a lower corrected cursor and verify that credits are released and user
   attribution is reallocated without rewriting history.
6. Review the deployed recurring collector interval, safety lead/offset, Cloud
   Run warm-instance/non-throttled CPU settings, the Stripe webhook
   subscriptions for `invoice.created` and `invoice.finalization_failed`, the
   account finalization-grace setting (cycle invoices must expose at least one
   hour; shorter/custom-early windows fail closed), and failure alerts. Stripe
   meter events aggregate asynchronously, so verify the finalized test invoice;
   a successful event response or manual export is not adequate evidence.
7. Reconcile test invoices to UOA's exact tariff version and Ledger's customer
   charge. Before switching to live, verify the live key resolves the intended
   account, creates a separate live projection from test resources, and that no
   Checkout/subscription remains pinned to a tariff or assignment operators
   intend to replace. Then set `STRIPE_BILLING_ENABLED=true` with live
   credentials.

The workflow wires the automated schedule but leaves it inert by default. It
does not create or infer live Stripe credentials, enable the gate, or provision
Stripe customers/subscriptions. Those remain explicit operator actions after
test-mode evidence and review.

#### Provision the immutable Stripe commercial catalog

Provisioning UOA's local credit and recurring-add-on catalog is an explicit
operator step. It validates pre-existing Stripe objects and maps their IDs into
UOA; it never creates or mutates a Stripe Product or Price, never enables
`STRIPE_BILLING_ENABLED`, and does not configure customers, subscriptions, or
webhooks.

Prerequisites:

- `STRIPE_SECRET_KEY` must be the key for the intended account and selected
  mode. The command rejects a test/live mismatch before its first network call.
- `DATABASE_ADMIN_URL`, falling back to `DATABASE_URL`, must target the intended
  UOA database.
- The provisioner constructs its own short-lived admin Prisma client from that
  URL. It intentionally does not load or require unrelated API-server settings
  such as `SHARED_SECRET`, which keeps the documented two-secret operator job
  isolated from the runtime service configuration.
- The catalog covers the billing services `nessie`, `deepwater`, `deeptest`,
  `salesnerd`, `docgen` and `brewski`, and needs exactly one active, feature-flags-enabled
  app identified as `deepwater-api`. Each covered service gets USD, EUR and GBP
  funding policies, the 15 top-up offers, the USD `default` automatic top-up
  option, and the 15 shared credit catalogs. A covered service that is not
  registered yet is skipped (`billing_service_not_registered`); an active
  service the catalog does not cover, such as `deepsignal`, is listed as
  `billing_service_not_covered`. Both appear in the plan as `skipped`.
  Ambiguous app state fails closed.
- For an uncovered service, the plan retires (deactivates, never deletes) what
  the catalog gave it beyond its original USD rows: its GBP and EUR funding
  policies with their offers, and USD offers other than `credits_usd_10`, `_25`,
  `_50` and `_100`. Each appears as `…_retired` with its id. Its USD funding
  policy, those four USD offers and its USD reload option stay active and are
  listed as `…_kept_uncovered` with their ids. Catalogs are shared by every
  service and are never retired. The result's `outcome` is `changed` when the
  run creates or retires anything, and `summary` counts `created`, `retired`,
  `skipped` and `no_op`.
- Stripe must already contain one shared-credit Product, its fifteen active
  one-time Prices (USD, EUR and GBP at 10, 25, 50, 100 and 1,000), and a
  distinct DeepWater privacy Product with its active
  monthly licensed USD Price. Prices are located by lookup key, so Stripe IDs
  are neither copied into source nor supplied on the command line.

The exact Stripe contract (shared by `nessie`, `deepwater`, `deeptest`,
`salesnerd`, `docgen` and `brewski`) is:

| Object                    | Lookup/terms                                                      | Exact metadata                                                                                      |
| ------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Shared-credit Product     | active                                                            | `contract_version=1`, `credits_per_usd=1000`, `uoa_kind=team_credits`                               |
| US$10 credit Price        | `uoa_credits_usd_10_v1`, one-time, 10,000 credits                 | `credits=10000`, `uoa_kind=team_credit_top_up`                                                      |
| US$25 credit Price        | `uoa_credits_usd_25_v1`, one-time, 25,000 credits                 | `credits=25000`, `uoa_kind=team_credit_top_up`                                                      |
| US$50 credit Price        | `uoa_credits_usd_50_v1`, one-time, 50,000 credits                 | `credits=50000`, `uoa_kind=team_credit_top_up`                                                      |
| US$100 credit Price       | `uoa_credits_usd_100_v1`, one-time, 100,000 credits               | `credits=100000`, `uoa_kind=team_credit_top_up`                                                     |
| US$1,000 credit Price     | `uoa_credits_usd_1000_v1`, one-time, 1,000,000 credits            | `credits=1000000`, `uoa_kind=team_credit_top_up`                                                    |
| EUR credit Prices         | `uoa_credits_eur_{10,25,50,100,1000}_v1`, one-time, EUR 10–1,000  | `credits_basis=live_fx_rate`, `uoa_kind=team_credit_top_up`                                         |
| GBP credit Prices         | `uoa_credits_gbp_{10,25,50,100,1000}_v1`, one-time, GBP 10–1,000  | `credits_basis=live_fx_rate`, `uoa_kind=team_credit_top_up`                                         |
| DeepWater privacy Product | active, distinct from credit Product                              | `contract_version=1`, `uoa_addon_key=privacy`, `uoa_kind=recurring_addon`, `uoa_service=deep-water` |
| DeepWater privacy Price   | `deepwater_privacy_usd_month_v1`, US$50/month, licensed, no meter | `uoa_addon_key=privacy`, `uoa_kind=recurring_addon`, `uoa_service=deep-water`                       |

Metadata is an exact set: extra, absent, or changed keys are drift. A refusal
prints the check that failed and the rows it saw, by id, for example
`{"error":"BILLING_COMMERCIAL_CATALOG_LOCAL_DRIFT","check":"credit_offer_terms","details":{"offer_id":"…","fields":["name"]}}`;
it never prints a secret. Begin with the read-only operation:

```bash
STRIPE_SECRET_KEY='sk_test_...' DATABASE_ADMIN_URL='postgresql://...' \
  pnpm billing:provision-stripe-catalog \
  --dry-run --stripe-account acct_REPLACE_ME --stripe-mode test
```

In dry-run output, `created` actions are planned local inserts or bindings; no
database write has occurred. Review the account, mode, and complete action list.
Apply only with the exact account-and-mode confirmation:

```bash
STRIPE_SECRET_KEY='sk_test_...' DATABASE_ADMIN_URL='postgresql://...' \
  pnpm billing:provision-stripe-catalog \
  --apply --stripe-account acct_REPLACE_ME --stripe-mode test \
  --confirm 'PROVISION_UOA_STRIPE_CATALOG:acct_REPLACE_ME:test'
```

For live mode, use an `sk_live_...` key, `--stripe-mode live`, and the `:live`
confirmation suffix. Apply revalidates Stripe before opening one serializable
database transaction. It creates only missing exact UOA rows and binds only
catalog rows whose Product and Price IDs are both null. Any partial binding,
changed immutable term, or remote mismatch aborts the whole operation. A second
exact run reports no-op actions. Output contains IDs and decisions but no
credentials.

CI enables the PostgreSQL funding and credit-settlement integration gate against
its disposable Postgres service. To run the same financial persistence checks
locally:

```bash
BILLING_FUNDING_DATABASE_TESTS=true DATABASE_URL='<isolated PostgreSQL URL>' \
  pnpm --filter @uoa/api exec vitest run \
  tests/integration/billing-*.persistence.test.ts
```

Run it only against a disposable database: the shared test helper applies the
complete migration chain and creates/drops an isolated test database.

### Signature module production prerequisites (not enabled)

The per-domain agreement-signature service remains process-disabled by default and this implementation work does not change the Cloud Run service configuration or enable any production domain. Before production enablement, operators must provision and review all of the following together:

Apply migration \`20260722153000_add_signature_claim_intents\` before deploying a revision
that accepts signing submissions. The new path requires its durable claim table; the
nullable link on historical signatures preserves existing append-only evidence. Do not
work around a missing migration by returning object/PDF/cryptographic work to the policy
transaction.

| Variable / dependency                                 | Required production configuration                                                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNATURE_STORAGE_PROVIDER`                          | `gcs`; local filesystem storage is rejected in production                                                                                                                 |
| `SIGNATURE_GCS_BUCKET`                                | Dedicated private bucket with public access prevention, residency/backup/lifecycle policy, and create/read/delete permissions restricted to the Cloud Run service account |
| `SIGNATURE_GCS_PROJECT_ID`                            | Optional project override when the bucket is outside the runtime project                                                                                                  |
| `SIGNATURE_MALWARE_SCANNER`                           | `clamav`; uploads fail closed while disabled or unavailable                                                                                                               |
| `SIGNATURE_CLAMDSCAN_PATH`                            | Path to the reviewed `clamdscan` client in the runtime image; a reachable, updated ClamAV daemon is also required                                                         |
| `SIGNATURE_MALWARE_SCAN_TIMEOUT_MS`                   | Bounded scan timeout, default 30 seconds                                                                                                                                  |
| `SIGNATURE_EVIDENCE_PRIVATE_JWK`                      | Secret Manager: dedicated RS256 private RSA JWK with a unique `kid`; never reuse another UOA signing key                                                                  |
| `SIGNATURE_EVIDENCE_PUBLIC_JWKS_JSON`                 | Public-only current and retired evidence keys; must include the private key's current `kid`                                                                               |
| `SIGNATURE_MAX_PDF_BYTES` / `SIGNATURE_MAX_PDF_PAGES` | Reviewed operational upload bounds (implementation defaults: 25 MiB / 200 pages)                                                                                          |

Enabling an individual domain additionally requires an explicit retention period and at least one active published required agreement version. Legal retention, bucket residency, encryption-key ownership, evidence-key custody/rotation, ClamAV packaging, and backup policy require an approved production change; they are not inferred from local defaults.

## Service config

- Max instances: 3
- Startup CPU boost: enabled
- Cloud SQL connection: `gen-lang-client-0561071620:europe-west1:uoa-auth-db`

## Native app profiles

After deploying the native-app migration, an admin superuser opens **Configuration →
Apps** to register the immutable reverse-domain app identifier, exact callback list,
allowed scopes/providers, display colors and a PNG/JPEG/WebP icon (maximum 256 KiB).
The app sends only `app_id` at `/oauth/register`; no shared secret or unsigned config.
Google also requires the service's existing Google credentials and callback registration.

For controlled operator provisioning, `pnpm --filter @uoa/api exec tsx
src/cli/provision-native-app.ts --input <profile.json> --actor <admin-email>
--icon <raster-file>` validates without writing. Add `--apply` to create, or `--id
<existing-row-id>` to update deliberately. It requires DATABASE_ADMIN_URL and the
normal service environment; supply secrets through the process environment, never
command arguments or checked-in files. The actor must have the current admin-domain
SUPERUSER role. The tool uses the same audited service as Admin and never replaces
an existing identifier implicitly. Icon upload is a separate audited operation.

For Kelpie, register `com.unlikeotherai.kelpie`, callbacks
`com.unlikeotherai.kelpie://oauth/callback` and `http://127.0.0.1/oauth/callback`, scopes
`openid profile email settings.read settings.write`, and the configured methods: `google`, `apple`, `facebook`, `github`, `linkedin`, `x`,
and `email_password`. Select only providers with working service credentials and callback registration.
Numeric loopback registration permits the client's ephemeral port; every later
redirect comparison is exact. Upload the existing Kelpie 256px app icon. Verify the
hosted page and Google destination before releasing clients that send this app ID.
Security policy edits revoke previous client revisions; cosmetic edits preserve them.

Kelpie account connectivity additionally requires the `kelpie.connect` native app
scope and exact operator `KELPIE_CONNECT_RESOURCE` repository variable carried by
Deploy to Cloud Run. Provisioning, coordinated one-time consent migration and live
gateway verification are in [Kelpie account connectivity](Auth/kelpie-connect.md).

### Access-status diagnostic environment example

Keep this optional diagnostic disabled in normal deployments:

```dotenv
AUTH_ACCESS_STATUS_ENABLED=false
```

An operator can explicitly set `true` in the auth-server environment for temporary
debugging, then redeploy/restart. Remove it or restore `false` and redeploy/restart
to close both new and outstanding proof requests. The main deployment's explicit
environment list leaves this setting absent, so it ships disabled. No product
config, URL parameter or browser storage value enables it. The login entry and
all four `/auth/lifecycle-status/{start,verify}` and
`/oauth/lifecycle-status/{start,verify}` endpoints share this server-owned flag.

### SMS evidence runtime

[SMS operator setup](Requirements/sms-deployment.md) documents the dedicated
Secret Manager entries and opt-in repository flags. The main deployment workflow
preserves those configured bindings explicitly; enabling SMS still requires
accepted private commercial/FX/route evidence and the existing Stripe gate.
The repository variable `BILLING_SMS_POLICY_AUTORENEW_ENABLED` (default `false`)
starts the daily evidence renewal job; the workflow also forwards its band and
look-ahead settings, so an older revision's values are never silently kept.
Route bounds are accepted with Admin's **Add country**. It applies rule
`TWILIO_LONG_CODE_2X_V1` (`API/src/services/billing-sms-route-bound-rule.ts`):
per segment, twice the highest long-code SMS carrier fee Twilio publishes for
the direction; per message, twice the USD 0.001 failed-message fee; valid for
30 days. Only acceptances that record the account's Pricing API price renew
automatically. Rows accepted before that column existed, and manual evidence,
need a person, who accepts the country once with Add country. How to verify a
pass is in `Docs/Requirements/sms-deployment.md` §3.

### Directory webhook deployment

Provision the Secret Manager secret `uoa-auth-directory-webhook-targets-json`
with per-product `{domain,url,secret}` targets, grant runtime access, then set
GitHub repository variable `UOA_DIRECTORY_WEBHOOKS_CONFIGURED=true` when both
ends are ready. The workflow binds it as `DIRECTORY_WEBHOOK_TARGETS_JSON` through
`--set-secrets` on each deploy and enables a minimum of one instance with
unthrottled CPU for durable background delivery. The flag defaults to `false`;
unconfigured deployments require no new secret or scaling change. Manual
bindings are overwritten by the workflow's complete secret list. The migration creates the RLS-protected
transactional outbox and change triggers. Deploy the exact-subject resolver before
consumers remove profile copies, configure their matching dedicated secret, and
verify an actual profile and membership change. See
[the wire contract and rollout order](Auth/directory-webhooks.md).

### Existing Google Admin configuration

The signed Google-only Admin configuration may predate `2fa_enabled`. For the Admin domain alone, UOA treats an omitted flag as true and requires TOTP. The original signed JWT stays unchanged. Explicit false still fails Admin configuration validation. Set true when issuing a replacement. Other products retain their existing defaults. Since 2026-12-17 the flag no longer turns on TOTP for Admin: two-factor is off for the Admin domain.
