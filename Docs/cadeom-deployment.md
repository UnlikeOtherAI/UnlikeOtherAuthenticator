# cadeom self-hosted deployment

The `cadeom/UnlikeOtherAuthenticator` fork deploys three isolated provider instances through
`.github/workflows/deploy-cadeom.yml`:

| GitHub environment | Provider origin                   | Host stack       | Consuming product linkage |
| ------------------ | --------------------------------- | ---------------- | ------------------------- |
| `dev`              | `https://dev-auth.cadeom.com`     | `uoa-dev`        | cadeom dev only           |
| `staging`          | `https://staging-auth.cadeom.com` | `uoa-staging`    | Not linked                |
| `production`       | `https://auth.cadeom.com`         | `uoa-production` | Not linked                |

The upstream `.github/workflows/deploy-main.yml` is guarded so it can run only in
`UnlikeOtherAI/UnlikeOtherAuthenticator`; the cadeom fork cannot target the upstream Google Cloud
project, database or domain.

## GitHub environment secrets

Each environment holds the same three names with its own values:

- `UOA_DEPLOY_HOST`
- `UOA_DEPLOY_KNOWN_HOSTS`
- `UOA_DEPLOY_SSH_KEY`

It also holds the runtime inputs under their application names:

- `SHARED_SECRET`
- `ADMIN_ACCESS_TOKEN_SECRET`
- `CONFIG_SIGNING_PRIVATE_JWK`
- `POSTGRES_ROOT_PASSWORD`
- `UOA_APP_DB_PASSWORD`
- `UOA_ADMIN_DB_PASSWORD`
- `ENTERPRISE_SSO_KEYRING`
- `EMAIL_PROVIDER`
- `EMAIL_FROM`
- `EMAIL_REPLY_TO`
- SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`
- or SendGrid: `SENDGRID_API_KEY`

The non-secret environment variable `ADMIN_REGISTRATION_ENABLED` defaults to `false`. An operator
sets it to `true` only while the allowlisted initial administrator completes verified email/password
registration, then returns it to `false` and redeploys. Set the non-secret `TRUST_PROXY` variable to
the exact Caddy/Docker proxy network or CIDR so API rate limits and login/audit logs see the real
client address; do not leave the Cloud Run/local default on the self-hosted stack.

For dev only, the default setting now resolves the single Caddy container through Docker DNS.
The receiver uses the container named `caddy` on the external `edge` network. The API accepts
the rightmost forwarded address only from that private peer after the forward lookup and
`caddy.edge` reverse lookup agree. It checks again on the first request after five seconds.
Missing or ambiguous results disable forwarded addresses and log a warning. An explicit proxy
IP or CIDR overrides discovery. Staging and production still use the configured list.

After deploying dev, confirm the API logs report "Dev Caddy peer verified on edge". Compare
two test sign-ins from different networks in the login log. Each should show the corresponding
client address. Keep addresses, tokens and codes out of issue comments.

## Session-record custody key

The API seals session records under a key it must be able to find (`ENTERPRISE_SSO_CUSTODY_PROVIDER`).
Upstream's Cloud Run deployment uses Cloud KMS; the self-hosted cadeom stack has no KMS, so the
workflow sets `ENTERPRISE_SSO_CUSTODY_PROVIDER=local` and supplies the key from the
`ENTERPRISE_SSO_KEYRING` environment secret. Without it every token issuance, including the Admin
sign-in, fails with `SSO_CUSTODY_PROVIDER_REQUIRED`.

Generate a different keyring for each environment and store it only as that environment's secret:

```sh
node -e 'const k=require("crypto").randomBytes(32).toString("base64");console.log(JSON.stringify({current:"k1",keys:{k1:k}}))'
```

The deploy fails before any change if the value is not `{"current":"<id>","keys":{"<id>":"<base64 of 32 bytes>"}}`.
To rotate, add a new id to `keys`, point `current` at it, and keep the old id until nothing sealed
under it remains. Because the key lives on the same host as the database, a host compromise exposes
both; this trade-off is tracked in the risk register (R-41 in the HOLSTEIN ISMS).

The private key belongs only to that environment's forced-command deploy account. It is not a
personal operator key and cannot obtain an interactive shell.

## Runtime secret custody

Runtime values originate as encrypted GitHub environment secrets. The workflow derives the public
JWKS and signed, registration-disabled Admin config from the private config-signing JWK, transports
the runtime environment only inside the live SSH stream, and installs it as
`/srv/uoa-<environment>/deploy/server/.env`, owned by root with mode `0600`. It is never uploaded as
an Actions artifact or printed. Generate independent secrets and signing keys for every
environment. Secrets containing `$` are rejected before deployment because Compose interpolation can
alter them; generate URL-safe/base64 secret material instead. Database passwords are additionally
URL-encoded into connection strings, and the Compose services consume the rendered file through
`env_file:` rather than raw password interpolation. The signed Admin config enables only
`email_password`; Google is disabled.
`ADMIN_BOOTSTRAP_EMAILS` is pinned to `jeromej@cadeom.com` before the first admin login. While the
registration gate is open, the API enforces that exact email allowlist for the initial SUPERUSER,
including `request_access=true`, email-link/token completion, and concurrent first-login attempts.
Another `cadeom.com` address cannot create the initial Admin identity or win the bootstrap role race.
After the first SUPERUSER exists, the gate must be closed; later Admin access is granted only through
the existing Super-users administration path.

The environment file must never be committed. The deployment receiver refuses to start without it.

## Trusted receiver installation

For each environment, an operator reviews a merged release, generates a dedicated Ed25519 key,
then runs the root-owned installer with the public key:

```bash
sudo deploy/server/install-trusted-deploy dev /tmp/uoa-dev-deploy.pub
```

The installer creates `uoa-<environment>-deploy`, a forced command, a single-command sudo rule,
root-owned Compose/Caddy/PostgreSQL bootstrap files, and no general remote shell capability.

## Release and rollback

The workflow sends a four-file deployment bundle containing the `git archive`, its raw Git commit
object, the mode-`0600` API environment, and a separate mode-`0600` DB-only environment. The receiver caps bundle/content sizes and rejects
unexpected paths, links, devices, FIFOs, sockets, setuid/setgid members, and duplicate entries. It
verifies the commit object SHA and the extracted tree hash before syncing source, builds an image
labelled with that 40-character SHA, starts the isolated database, runs migrations
during API startup, verifies `/health`, validates and reloads Caddy, and retains the previous image
and environment for rollback. Caddy is changed only after the new API is healthy.

Before upgrading an instance with live sessions, install the updated trusted receiver and follow
[the digest migration and manual recovery procedure](./deploy.md#cadeom-automatic-rollback-and-manual-recovery).
If API startup or Caddy activation fails, the receiver skips automatic API rollback unless the
previous image explicitly supports the migrated refresh and debug-grant bindings. An older
receiver can silently restore an incompatible image and force users to sign in again.

### Release routing

Previously, a cadeom release owner selected any environment manually from `main`.
The release owners remain `JDJ82` and `richsalt`. Environment approvals still apply.
A successful push CI run triggers the deployment of the exact commit.

| Source | Environment |
| --- | --- |
| `delivery` | dev |
| `main` | staging |
| Published GitHub Release on a CI-verified `main` commit | production |

A pull request, tag push, draft or prerelease cannot trigger a deployment. The resolver
checks the repository, release owner, CI workflow and commit again after queueing. For
manual retries, run **Deploy cadeom UOA** from `main` and select the target environment.
Dev uses the current `delivery` tip, staging uses the current `main` tip, and production
requires the tag of an existing published release. A manual run cannot change the mapping.
The runtime renderer comes from the reviewed policy on `main`. The archive contains the
selected release source.

When enabling this workflow, a release owner must create `delivery` from the reviewed
commit containing the CI branch triggers. Protect the branch and promote changes to
`main` by pull request. The initial merge to `main` is itself eligible for staging, so
schedule it accordingly. Staging and production remain standalone providers until their
separate product cutovers are reviewed and approved.

## Identity database recovery

The UOA schema, migration, RLS, validation, and restore requirements are documented in
[the identity database backup and restore runbook](./cadeom-restore-runbook.md). cadeom owns the
scheduled backup mechanism, durable storage, and a tested restore onto a clean environment. Do not
claim G11 readiness until that cadeom-operated restore drill and its evidence are complete.

