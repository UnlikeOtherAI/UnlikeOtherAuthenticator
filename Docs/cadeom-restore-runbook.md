# cadeom identity database backup and restore runbook

This runbook defines the UOA-specific schema and migration requirements for cadeom's backup
mechanism. cadeom operates the scheduled backup job, durable/off-site storage, retention, encryption,
and the clean-environment restore drill. This document does not claim that those operational checks
have already passed.

## What the database contains

The identity database is the authoritative state for people and their access, not merely login
settings. A complete restore must include every schema and row, including:

- users, domain roles, provider identities, credential epochs, 2FA enrollment, lifecycle state,
  verified contact details, avatars, settings, bans, login/audit history, and registration/login
  capabilities;
- client domains and **digests** of domain credentials, signing/configuration metadata, native app
  registrations, product participation, delegation mappings, and integration state;
- organisations, teams, memberships, invitations, enterprise connections, SCIM/external identity
  bindings, and organisation/team policies;
- authorization codes, hashed refresh-token families, original-assurance evidence, signing/agreement
  evidence, debug grants, machine enrollment, revocation/fence state, and deletion jobs/receipts;
- billing services, immutable tariffs and assignments, app-key digests, subscriptions, credits,
  invoices, payment evidence, usage/funding state, feature flags, and commercial audit records;
- transactional outboxes and operational schedules, including directory webhooks, enterprise
  revocation, product deletion, and retention/reconciliation state;
- database functions, triggers, and constraints used for tenant isolation and authorization,
  including `product_erasure_admission`, lifecycle/entity-deletion guards, billing evidence guards,
  machine-authority fences, and their exact definitions; and
- `_prisma_migrations`, including successful and failed migration history and migration checksums.

The database does not contain the plaintext config-signing private JWK, GitHub environment secrets,
SMTP credentials, or the host's SSH keys. Those require separate secret-manager recovery. Restoring a
database does not restore an Admin login by itself: current Admin MFA and registration/bootstrap
rules still apply. Never weaken those gates during recovery.

## Backup requirements

Use a single consistent PostgreSQL database dump, not a copy of selected tables or a filesystem snapshot
of an active container. `pg_dump` custom format is suitable:

```bash
pg_dump --dbname="$DATABASE_ADMIN_URL" --format=custom --create --file=uoa-dev.pgdump
```

The connection secret must come from cadeom's protected runtime secret store and must not appear in
logs, command output, CI artifacts, or this document. Store the dump encrypted with retention and
off-host recovery controls. Record the source environment, UOA release SHA, dump time, PostgreSQL
version, and migration head beside it. Test restoration of the exact artifact produced by the
scheduled job.

Back up before every migration-bearing deployment. Keep the pre-upgrade dump until the new revision
and a subsequent restore drill are both healthy. A dump taken while the old revision serves traffic
must not be represented as proof of a successful restore.

## Restore onto a clean environment

Stop all writers and do not restore over a serving production database. Provision the same PostgreSQL
major version and the standard UOA roles through the reviewed Compose initialization, then restore the
whole dump as the migration-capable Admin role:

```bash
pg_restore --dbname="$DATABASE_ADMIN_URL" --no-owner --verbose uoa-dev.pgdump
```

`--no-owner` preserves the restored deployment's role assignments while retaining grants and row-level
security policies. Do not use `--no-privileges`: UOA's runtime role separation and RLS grants are part
of the recovery contract. Do not restore as the non-BYPASSRLS runtime account. Confirm `uoa_app_login`
and `uoa_admin_login` are distinct, and that only the latter has BYPASSRLS.

Restore the UOA image/source recorded with the dump first. Never delete failed migration rows, rewrite
published migrations, or mark an unapplied migration as applied. After the database is available, run
the ordinary production migration path and allow it to move the schema **forward** from the restored
migration head:

```bash
docker compose --project-name uoa-dev --project-directory /srv/uoa-dev/deploy/server \
  --env-file /srv/uoa-dev/deploy/server/.env \
  -f /etc/uoa/deploy/docker-compose.yml up -d postgres api
```

The normal API startup supplies `DATABASE_ADMIN_URL` only to the migration subprocess and leaves the
API on the non-BYPASSRLS runtime connection. A failed migration must follow the established recovery
procedure, including exact-checksum validation where applicable; it must not be bypassed with manual
SQL or a second database. If the dump predates a required backward-incompatible release, stop and
review the migration path instead of starting the newest API blindly.

## Validation and cutover

Before exposing the provider or relying products, verify all of the following against the restored
instance:

1. `/health` succeeds and migration history is complete, with no unfinished migration.
2. RLS remains enabled and forced where expected; `uoa_app_login` cannot bypass it or read denied
   control-plane tables. Runtime and Admin database principals are distinct. Restored functions and
   triggers, including `product_erasure_admission` and lifecycle/machine-authority fences, exist with
   their original definitions and execute successfully; do not accept a rows-only schema check.
3. User counts, organisation/team counts, current memberships, domain-role rows, native apps, and
   active ClientDomain registrations match the backup record.
4. An allowlisted test operator completes current Admin MFA; no bootstrap registration window is
   opened. Existing users complete sign-in and refresh rotation without issuing legacy authority.
5. Domain-authenticated reads, current-team checks, revocation, and one non-destructive refresh replay
   check work. Digest-only credential storage remains intact; no old plaintext bearer is reintroduced.
6. Outbox/reconciliation workers do not repeat commercial or deletion effects. Review in-flight Stripe,
   deletion, invoice, and machine-enrollment rows before enabling schedulers. Keep externally visible
   effects paused until their original state is understood.
7. Public signing keys and the restored Admin config agree. Replace or rotate environment secrets
   independently when required by the recovery incident; database restoration alone does not rotate
   credentials or prove that outside products accept the restored provider.

Record the restore operator, source dump, release SHA, migration head, validation evidence, remaining
follow-up, and the time relying products were allowed to reconnect. A successful clean-environment
restore performed by cadeom without UOA engineering involvement is required before claiming G11
readiness.
