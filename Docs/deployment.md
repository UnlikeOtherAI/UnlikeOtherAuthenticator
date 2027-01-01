# Deployment across the UOA product estate

For coordinated LIVE-default team billing, see
[Team billing modes](Billing/team-billing-modes.md): named credentials,
consumer protocol, webhook routing and the immutable monthly hold.

How every product that uses this SSO actually reaches production, where it runs, and what to check
when a change is on `main` but not live.

Scoped to deployment. UOA's own Cloud Run specifics — env vars, migration behaviour, rollback —
stay in [`deploy.md`](./deploy.md); this file says how each *product* ships and how they relate.

Written 2026-08-06 from the running systems, not from memory: workflow definitions on each
`origin/main`, `gh run list` history, and the server itself. Re-verify before trusting it — the
"How to check" sections exist so you can.

---

## The two halves

### 2026-10-22 operational verification

Enterprise custody now has the dedicated symmetric KMS key
`projects/gen-lang-client-0561071620/locations/europe-west1/keyRings/uoa-enterprise-sso/cryptoKeys/wrapping`,
with 90-day rotation and key-scoped encrypt/decrypt permission for the Cloud Run
runtime service account. Both deployment variables described in `Docs/deploy.md`
are configured. Cloud Run job `uoa-enterprise-custody-audit-vkq2f`, using the
deployed application image and runtime identity, passed a real seal/open round
trip and refused a different authenticated context at 20:05 UTC. This verifies
custody, not product preparation, a key-rotation drill or customer activation.

The billing incident at 19:49 UTC was Stripe `api_key_expired` during configured
account resolution. The configured key is **test mode**. Its Secret Manager
binding is `uoa-auth-stripe-secret-key:latest`; no live key is required or used.
The API maps provider account authentication, permission, connection, rate-limit
and upstream failures to `503 BILLING_PAYMENT_PROVIDER_UNAVAILABLE`. Consumers
retain sessions and do not substitute a zero balance or admit paid work. Actual
sandbox Checkout remains unverified until a valid sandbox credential is supplied;
this does not prevent independent deployment or verification work.

SalesNerd note: the historical inventory below predates the UOA credit catalog
addition in PR #108 and SalesNerd's integration in PR #107. The 22 October runtime
still lacked its dedicated lifecycle app key and billing actor signing key;
source support alone does not establish commercial enrollment or live credits.

Registration verification requires the additive `20261022120000_pending_registrations`
migration and the API/Auth release together. No consuming-product config flag or
native release is required for the hosted registration screen. Cloud Run must forward
WebSocket upgrades; clients retain polling when upgrades or connections fail. Database
state and original HttpOnly registration cookies remain authoritative across replicas.
No production credentials or operator records are provisioned by this change.

**UOA (this repo) runs on Scaleway since 2026-12-10.** One instance runs the Docker container
`uoa-scaleway-production` behind Caddy, with PostgreSQL on the same host. Merging to `main` does
**not** deploy: the Deploy workflow is disabled and still points at the deleted Google Cloud
project. Deploy by hand as described in
[deploy.md](deploy.md#production-on-scaleway-since-2026-12-10). The rest of this paragraph
describes the retired Google Cloud setup.

**Before 2026-12-10, UOA ran on Google Cloud.** Cloud Run service `uoa-auth`, fronted by
`authentication.unlikeotherai.com`, with Cloud SQL `gen-lang-client-0561071620:europe-west1:uoa-auth-db`.
Pushing to `main` triggers [`deploy-main.yml`](../.github/workflows/deploy-main.yml), which builds,
migrates and shifts traffic. `authentication.unlikeotherai.com` resolves to `ghs.googlehosted.com` —
if you are looking for its database on the product server, it is not there.

**Every consuming product runs on one Hetzner box: `178.105.82.46`.** Each is a Docker Compose
stack on shared `edge` (Caddy) and `db` networks, with product sources under `/srv/<product>/`.
Several databases share one `postgres` container; a few products run their own
(`nessie-postgres`, `docgen-postgres`).

The consequence worth internalising: **a UOA feature is not usable until the product redeploys.**
Capabilities are carried in each product's signed config JWT, which UOA fetches from that product's
live host. Ship a flag to a product's `main`, leave the product undeployed, and UOA keeps reading
the old config and correctly behaves as though the flag does not exist.

---

## Per-product deployment

DeepTest's Nessie executor provider requires the additive
`20261016150000_deeptest_nessie_inference_access` migration and UOA API/Admin
release before the consuming DeepTest release. No permission is seeded or granted
by deployment. In Admin → Users → selected person → Security, a platform superuser
may enable **Allow Nessie executor inference**. The person still selects an
available paired computer and consents to the run in DeepTest. Revocation is live
on the next dispatch; every request uses DeepTest's existing dedicated lifecycle
key and a fresh exact-endpoint actor. A UOA outage denies this provider.

| Product | Repo | Trigger | Mechanism |
| --- | --- | --- | --- |
| UOA | `UnlikeOtherAuthenticator` | manual (Deploy workflow disabled) | Builderella image → Scaleway host → recreate `uoa-scaleway-production` ([deploy.md](deploy.md#deploying-a-release-by-hand)) |
| Nessie | `Nessie` | push to `main` (`deploy.yml`) | GitHub Actions → SSH to Hetzner → `deploy.sh` |
| DeepWater | `water` | push to `main` (`deploy.yml`) | GitHub Actions → SSH → `docker compose` |
| DeepSignal | `deepsignal.live` | push to `main` (`deploy.yml`) | GitHub Actions → SSH → `docker compose` |
| AdGoes | `AdGoes.live` | push to `main` (`deploy.yml`), `paths-ignore` docs | GitHub Actions → SSH → `docker compose` |
| DeepTest | `DeepTest` | push to `main`, **gated on full CI** | `deploy` job inside `ci.yml` → hardened receiver |
| DocGen / BuildMe | `docgen` | push to `main` (`deploy.yml`) | GitHub Actions → SSH → `/srv/docgen/deploy/server/ci-receive.sh` |

`buildme.live` has no deployment: it is docs and an iOS prototype, with no API. The product behind
the BuildMe name is `docgen`.

### DocGen control-plane registration

Before enabling DocGen paid inference or its Billing screen, a UOA superuser
must register the canonical product identifier `docgen` as an active Billing
Service through `/internal/admin/billing/services`, with its initial immutable
tariff, before DocGen sells credits. While the service is absent the
provisioner skips it and names it (`billing_service_not_registered`), and the
next run after registration provisions it beside Nessie, DeepWater, DeepTest
and SalesNerd; this does not alter runtime billing merely by deploying UOA. It
does not create a service, tariff, Stripe product, or Price on an operator's
behalf.

After the `buildme.live` client domain is active, create exactly one enabled
confidential-delegation mapping with `source_domain=buildme.live`,
`product=docgen`, `resource=https://ledger.unlikeotherai.com`, and only
`scopes=["ai.invoke"]`. UOA rejects a DocGen mapping that points at a different
resource, domain, or scope. The deployment also needs its own
`customer_lifecycle` UOA app key, bound to DocGen's independently generated
RS256 actor public JWK and its exact HTTPS return origin(s). Store that key and
private signer only in DocGen's backend secret store; it is distinct from the
Ledger runtime `lk_…` key, the UOA-to-Ledger collector key, all provider keys,
and every other product's app key.

The UOA Billing Service, delegation mapping, and app key are operator state,
not seed data. They must be provisioned before a DocGen deployment serves the
new configuration; UOA being deployed alone cannot make the product live.

### SalesNerd Ledger delegation

SalesNerd uses its own product credit allowance and does not currently enroll
in UOA customer billing. UOA accepts `salesnerd` in the raw Ledger metering
schemas so its product attribution does not invalidate a usage or portfolio
response. That acceptance does not create a UOA Billing Service, tariff, billing
app key, Stripe catalog entry, or customer charge; those are separate
commercial enrollment decisions and remain absent until explicitly requested.

After the `app.salesnerd.live` ClientDomain is active and its config JWKS is
serving the current assertion-signing key, create exactly one enabled
confidential-delegation mapping with `source_domain=app.salesnerd.live`,
`product=salesnerd`, `resource=https://ledger.unlikeotherai.com`, and only
`scopes=["ai.invoke"]`. UOA now enforces that exact tuple in code, like
DocGen's Ledger binding. The exchanged UOA access token has `azp` and
`source_domain` equal to `app.salesnerd.live`; `product=salesnerd` remains a
separate claim. This mapping is operator state and is not seeded or created by
deploy.

### Brewski Ledger delegation

Brewski is a registered UOA Billing Service with its own prepaid tariff. Its
image generation is charged to the organisation's shared credits through
Ledger, so UOA accepts `brewski` in the Ledger metering schemas, organisation
accruals and the shared-credit catalog.

Ledger must not record `brewski` usage before this release of UOA is live: an
older UOA rejects an organisation's whole usage response when it names a
product it does not know.

Brewski has two confidential-delegation mappings from
`source_domain=api.brewskiapp.com`, both operator state: `ai.invoke` for
`https://ledger.unlikeotherai.com`, and `agent.connection` for its own MCP
resource. Because it needs both, it is not in the code-enforced
single-binding list that DocGen and SalesNerd use.

### The two hardened receivers

DeepTest and DocGen do not take a general root shell. Their CI keys are pinned in
`/root/.ssh/authorized_keys` with forced commands:

- `/usr/local/sbin/deeptest-github-deploy`
- `/srv/docgen/deploy/server/ci-receive.sh`

DeepTest's is the strictest in the estate and worth reading before touching it
([`DeepTest/docs/deployment.md`](/Volumes/External/Projects/deeptest/docs/deployment.md), "Routine
release"): it requires a GitHub Actions OIDC token bound to the repository, workflow, `production`
environment, branch, event and release SHA; keeps a replay ledger of used token ids; stages
credentials outside the source tree; tags images with the seven-character SHA; runs a signed UOA
customer-lifecycle canary; and rolls back source, containers, Caddy block and credentials together
if any step fails.

The other products' workflows SSH in and drive `docker compose` directly.

---

## When `main` is not what is running

This happens, and it is the first thing to check when a change "did not work".

```bash
# What each product actually serves — the config JWT is the source of truth for UOA behaviour
curl -fsS https://api.deeptest.live/auth/config | cut -d. -f2 | tr '_-' '/+' \
  | python3 -c "import sys,base64,json;s=sys.stdin.read().strip();s+='='*(-len(s)%4);\
d=json.loads(base64.b64decode(s));print(json.dumps(d.get('org_features'),indent=2))"
```

```bash
# Has this product deployed since the commit you care about?
gh run list --workflow deploy.yml --branch main --limit 5 \
  --json conclusion,createdAt,displayTitle
```

```bash
# What image is the host running?
ssh root@178.105.82.46 'grep IMAGE_TAG /srv/<product>/source/deploy/.env; \
  docker ps --filter name=<product> --format "{{.Names}}\t{{.Image}}\t{{.Status}}"'
```

A green deploy tick is not proof. Decode the served config — that is what UOA reads.

### Known failure modes, seen in practice

- **A red gate silently freezes deployment.** DeepTest's deploy job `needs: build`, and `build`
  included a Playwright browser suite. With 32 of those failing, the host sat 75 commits behind
  `main` for days while every merge looked successful in the repo, and it happened again from
  2026-09-10 for two weeks. Nothing warns you; the deploy job simply never runs. The browser suite
  has since left the deploy gate (it runs by hand), but any failing required step does the same.
- **One lint error blocks everything.** AdGoes' deploy failed on a single `no-empty` violation in a
  test file and stayed broken for ~2 months, so config changes merged to `main` never shipped.
- **A push may not trigger the run.** Observed on AdGoes: a push to `main` produced no workflow run
  at all. `gh workflow run deploy.yml --ref main` dispatches it manually where the workflow declares
  `workflow_dispatch`.
- **`paths-ignore` skips deploys.** AdGoes ignores `**.md` and `Docs/**`, so a docs-only commit
  deliberately does not deploy. Correct, but confusing if you expected a run.

---

## Manual deploy (Hetzner products)

Use only when the pipeline is blocked and the change must ship. It **bypasses** whatever safety the
normal path provides — for DeepTest that means the OIDC binding, the UOA canary, the Caddy re-render
and automatic rollback. Prefer fixing the pipeline.

The stack's Compose project name comes from the directory holding `compose.yml` (`deploy` for
DeepTest). Build from a path with a different basename and you create a *second* project running
duplicate containers against the same networks. Replace the source in place instead:

```bash
# 1. Archive the commit and stage it, preserving the live .env (it points at staged secrets)
cd <repo> && git archive --format=tar origin/main -o /tmp/<product>-main.tar
scp /tmp/<product>-main.tar root@178.105.82.46:/tmp/
ssh root@178.105.82.46 'mkdir -p /srv/<product>/source-new && \
  tar -xf /tmp/<product>-main.tar -C /srv/<product>/source-new && \
  cp /srv/<product>/source/deploy/.env /srv/<product>/source-new/deploy/.env'

# 2. Build with the target SHA as the tag — running containers are untouched until step 3
ssh root@178.105.82.46 'cd /srv/<product>/source-new && \
  sed -i "s/^.*IMAGE_TAG=.*/<PRODUCT>_IMAGE_TAG=<sha7>/" deploy/.env && \
  docker compose --env-file deploy/.env -f deploy/compose.yml build'

# 3. Swap the source aside (keep it — it is the rollback) and recreate
ssh root@178.105.82.46 'cd /srv/<product> && mv source source-prev-<oldsha> && \
  mv source-new source && cd source && \
  docker compose --env-file deploy/.env -f deploy/compose.yml up -d --no-build'

# 4. Verify — health, then the served config
ssh root@178.105.82.46 'docker ps --filter name=<product> --format "{{.Names}}\t{{.Image}}\t{{.Status}}"'
```

**Rollback:** the previous images stay on the host. Point the tag back and recreate without
building:

```bash
ssh root@178.105.82.46 'cd /srv/<product>/source && \
  sed -i "s/^.*IMAGE_TAG=.*/<PRODUCT>_IMAGE_TAG=<oldsha>/" deploy/.env && \
  docker compose --env-file deploy/.env -f deploy/compose.yml up -d --no-build'
```

A manual deploy is **not** a divergence from source as long as you deploy a commit that is already
on `main`: the next successful pipeline run ships the same code and converges. It is a way to make
the server catch up, never a way to run something `main` does not contain.

---

## Database access

Since 2026-12-10 UOA's database is PostgreSQL 16 on the Scaleway host, reachable only on loopback.
SSH to the host and use `sudo -u postgres psql` against the database named in the container's
`DATABASE_URL`; never print the URL itself. The Cloud SQL instance below belonged to the deleted
Google Cloud project.

Before the move, UOA's database was Cloud SQL, reachable through the Auth Proxy without opening the instance to your
IP. The instance has an authorized-networks allowlist; use the proxy rather than adding yourself.

```bash
cloud-sql-proxy --port 5434 --token "$(gcloud auth print-access-token)" \
  gen-lang-client-0561071620:europe-west1:uoa-auth-db
```

Credentials live in Secret Manager: `uoa-auth-database-admin-url` (the `uoa_admin` BYPASSRLS role,
needed for anything crossing tenants) and `uoa-auth-database-url` (`uoa_app`, RLS-bound).

**The billing tables defend themselves.** `billing_credit_accounts` is immutable outside a
balance/auto-top-up whitelist and refuses `DELETE` as commercial history; portfolio snapshots are
append-only; credit accounts and Stripe customers must agree on `org_id`, `team_id`, scope `TEAM`
and a derived `scope_key` of `org_id || ':' || team_id`. Data surgery that moves organisations will
hit these in sequence. They are deliberate — do not disable them without saying so out loud.

Product databases live on the Hetzner host, most inside the shared `postgres` container:

```bash
ssh root@178.105.82.46 'docker exec postgres psql -U postgres -tAc \
  "SELECT datname FROM pg_database WHERE datistemplate = false"'
```

## Entity deletion adapter deployment (2026-10-03)

Deploy the forward lifecycle migration before the API/Admin release. No production erasure is part of development or migration. Back up and exercise the deployment in staging. Registered products need an adapter for GET `/domain/deletion-jobs?domain=<exact identity>` and POST `/domain/deletion-jobs/:id/acknowledge?domain=<same identity>` using that product's existing domain bearer. Process effectiveScope/effectiveTargetId and committed accountsToDelete; persist idempotent job revision handling. Acknowledge PURGED only after content cleanup commits, or RETAINED_EVIDENCE when restricted records remain. Never treat receipt as purge. UOA holds the entity/candidates terminal while awaiting acknowledgement. The API/Admin build alone does not install adapters elsewhere; outstanding participants remain visible and block completion. Lifecycle changes require live checks in consuming products; offline access tokens remain valid until their bounded expiry absent introspection/revocation integration.

Deletion jobs use a two-minute renewable executor lease and commit at most20 local cleanup stages per retry. READY means additional stages remain; repeat the authenticated retry endpoint until COMPLETE or a visible blocker. Each audit stage processes at most100 matching operational records and atomically saves its cursor. A restarted executor waits for an outstanding lease to expire, then resumes committed progress. Products return optional bounded retained-evidence summaries (label/count/reason, no unrelated PII); absent summaries are explicitly unavailable. Billing access inventory derives the exact registered HTTPS host from the actual app key actor issuer, including revoked access history; a product label is not an authority. Never-recorded product use cannot be inferred from UOA: operators must reconcile missing registrations/history before declaring an estate-wide purge. Deployment of adapters and their cleanup policies remains external to this repository.

## Self-service account deletion requests

Apply `20261119210000_self_service_account_deletion` with the UOA Auth, API and Admin build. The public `/auth/delete-account` form requires the existing transactional email configuration and serves from the canonical auth origin. Verify same-browser confirmation and the Admin Users **Deletion requested** filter using an isolated account. A request alone leaves the account’s lifecycle unchanged.

Privacy operators review this queue oldest first and use the normal USER deletion preview and job. Complete connected-product cleanup and resolve any ownership or billing prerequisites through that workflow. Share progress or required follow-up with the user through the verified email address before it is erased.

## UOA access-status diagnostics

The UOA auth service's `AUTH_ACCESS_STATUS_ENABLED` environment setting defaults
to `false`. Normal deployment omits “Check access status” from login and refuses
all website/native status-proof start/verify requests with 404 before side
effects. An intentional auth-server `true` opt-in retains the existing mailbox,
TOTP and membership/privacy checks. Changing it requires a restart/redeploy;
disabling also closes outstanding proof redemption. See [the environment example](deploy.md#access-status-diagnostic-environment-example).

### Operator provisioning of Ledger runtime keys

A current platform superuser opens Admin **Billing → Product billing → selected
product → Ledger runtime keys**. Review the exact product, original source config
domain (for Nessie production, `api.nessie.works`) and Ledger audience before issuing.
Transfer the one-time plaintext only to the approved Ledger deployment secret store;
the UI does not install it or restart Ledger. Do not reuse ordinary product app keys,
domain credentials, delegation tokens or another product's runtime key. Lists contain
metadata only; UOA cannot retrieve the plaintext later. If issuance response is lost,
inspect the list and revoke an unused key before issuing a replacement. Production
provisioning and installation remain deliberate operator actions.

### Voice prepaid admission

Deploy the additive Voice enum and financial migrations before the API. The runtime
remains disabled unless the explicit evidence policy in
[Voice prepaid](Requirements/voice-pricing-and-prepaid.md) is configured. No values or
provider resources are seeded. Provision VOICE_RUNTIME only for the consuming backend.
Receipt/release recovery remains available when new Voice admission is disabled.

### Settings WebSocket capacity

The settings stream adds at most one lazy PostgreSQL LISTEN session per active API instance, outside the Prisma application/admin pools. Account for rolling-deployment overlap. It uses DATABASE_ADMIN_URL (or DATABASE_URL when no admin URL is configured), removes Prisma-only connection parameters and preserves Cloud SQL socket routing. Apply migration `20261104160000_settings_change_notifications` before serving subscriptions. PostgreSQL NOTIFY carries only user ID, namespace and key; consumers always reauthorize and read the row.

The implementation caps subscriptions at 32 per instance and serializes their reads, reserving capacity under the observed Cloud Run concurrency of 80. The observed service timeout is 300 seconds; streams recycle at 240–280 seconds with client jitter. If those deployment limits change, reassess admission and recycling together. Existing HTTP settings operations continue working when subscriptions are unavailable; clients reconnect with bounded backoff and may explicitly refresh. No Redis or extra durable service is required.

### DeepWater failed-attempt continuation

Apply `20261106003000_job_compute_continuation` and deploy UOA before Ledger's
continuation caller, then deploy Water's automatic recovery worker. Existing
grants are not rewritten and no new credential or delegation mapping is needed.
The existing original-product Ledger runtime key and Water recipient lifecycle
key keep their separate roles. Verify one exact continuation, conflict/replay,
ancestor revocation and membership loss through the real HTTP contract before
enabling the Water reconciler. A deployed endpoint or a queued successor is not
proof that the original research recovered: watch that same Water UUID through
its full report and inspect the exact Ledger provider receipts.

### Embedded Kelpie consumer rollout

Deploy UOA's original-proof host grant before Nessie's backend and native consumers. No migration, public native registration or new credential is required; existing source-domain, gateway-resource and original-proof custody must be live. The public native profile remains separately gated. See [embedded host sessions](Auth/embedded-kelpie.md); API coverage does not prove an installed native flow.


### Machine enrollment v1 rollout

Ship additive migrations `20261110120000_machine_enrollment_authority`,
`20261110121000_machine_authority_fences` and
`20261110122000_preserve_config_signing_state` with API/Auth/Admin through the normal
Cloud Run `deploy-main.yml` workflow. No new cloud resource, production seed or
manual DB repair is required. Existing human/native family/assurance contracts
stay intact. No native application source or build input changes in this release.
The third migration aligns the existing config-JWT signing constraint with
canonical opaque-state persistence. It retains public/confidential profile
separation and confines machine intents to config-JWT continuations. It does not
rewrite original states or edit the released July migration.

Before consumer activation, verify merged source, resolved image digest, serving
revision/traffic, health, exact compiled public `/api` capability
`machine_enrollment_v1` version 1 and `/schemas/machine-enrollment-v1.json`.
Planning pins, build success and image publication are separate evidence.
Nessie must ship its protected native installation agreement and exact consumer
fences before deliberate real human enrollment/adoption. Never enroll a
production machine as a deployment health probe.

Push reuses an existing enabled operator-provisioned revocation consumer and
dedicated encrypted HMAC key, with explicit machine readiness after complete
checkpoint/reconciliation. It adds no global lock or dedicated DB listener.
Pull remains required every 15 seconds; decisions expire within 30 seconds,
including delivery outages. Expired push cursors require readiness repair, never
authority fallback. See [the exact contract](Auth/machine-enrollment.md).

## Invitation return rollout

Deploy UOA's invitation-target producer and Nessie's consuming login entry.
Nessie enables signed `login_flow.invitation_return_target`; old email links
read the current config. No database migration, new credential or native release
is needed. See [Invitation return](Auth/invitation-return.md).

### Product account deletion

Deploy the additive product-erasure migration before serving the new API, Auth and Admin assets. Configure each product in Admin → Native apps → Product account deletion. Use the same policy for all editions sharing a product account. Inventory each backend and exact UOA setting key, review retention and completion timing, and verify consumer revocation and deletion adapters before enabling requests. A native identifier is not a backend credential. A product with no backend domains declares that all its server-side account data is covered by the UOA inventory. Update the product's account button to the generated product-specific form. Existing global requests retain their original consent and queue position.

Poll the distinct product-person feed and acknowledge the exact job and revision after committed erasure. Erase personal content even if it had been shared. In an organisation-aware product retain only disclosed, justified company records, detached from personal attribution wherever possible. A shared flag never permits erasing colleagues or a workspace. Optional container deletion produces its own existing entity job; finish that job in Admin lifecycle. Jobs that receive no acknowledgements stay pending. Exercise a two-product test account on the actual app before release. Validate Sign in with Apple revocation boundaries, Apple subscription messaging and guest access for each applicable client.

Consumer backends must authenticate the UOA subject and bind the generation returned by `GET /domain/product-participation?domain=…&subject=…` to each new product registration. Compare that generation before admitting a session, background provisioner or offline sync. Refuse inactive or stale registrations, including during an outage of the authority. Only an explicit fresh sign-up can bind a new generation. To start fresh after erasure, use the hosted product URL with `&action=rejoin`. Completion and a 61-minute credential-expiry window are required. The settings namespace and key for Kelpie's synced bookmarks are `browser/bookmarks`.

UOA emails completion and retries transient mail failures. A receipt is also available immediately. The UOA platform administration team owns outstanding requests, including the original global queue in Admin Users. Review requests within one day, using the original request timestamp. Monitor the `PRODUCT_ERASURE_PENDING` warning for product requests awaiting action for more than one day. Admin Apps lists pending backend IDs and named workspace requests. Approve a container only after verifying all product and provisioning dependencies. A disappearing backend or an unavailable independent authentication factor requires operator reconciliation.

The hosted mailbox form verifies global UOA email identities. Managed mailboxes require an enrolled authenticator or an existing personal UOA password in addition to mailbox verification. An app with guest saves, separate per-domain identities, or its own Apple provider grant must handle those account types and verify provider revocation before it advertises deletion. UOA's shared Apple client registration does not establish a product-exclusive provider grant.
