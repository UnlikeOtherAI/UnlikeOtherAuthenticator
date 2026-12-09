# Credit budgets that warn

A credit budget in `warn` mode is advice. It never refuses, degrades or delays a
paid dispatch. When usage crosses its warning threshold or its limit, UOA tells
the product once, with a signed event, so the product can alert whoever set the
cap.

Budgets never replace funding. An organisation without credits is still refused
by prepaid admission (`PREPAID_CREDIT_EXHAUSTED`, voice/SMS/browser equivalents)
unless it is on a free tariff. Warn mode changes none of those paths.

## Writing a warn budget

`PUT /billing/v1/credit-budgets` (customer-lifecycle app key, `X-UOA-Actor`)
accepts `mode: "warn"` with a finite `limit_credits`. A warn policy without a
limit is refused with `BUDGET_LIMIT_REQUIRED`. `degrade` is still refused with
`BUDGET_MODE_UNSUPPORTED`.

| Writer | Allowed |
| --- | --- |
| Organisation billing manager | `warn` at `organization` scope |
| Team billing manager | `warn` at `team`, `project` and `run` scope |
| Run owner (not a manager) | `scope_type: "run"`, `period: "per_run"`, `mode: "warn"` on their own registered run; may raise or lower their own advice |
| Run owner (not a manager) | Cannot turn a manager's `enforce` cap on their run into `warn` (`BUDGET_RUN_OWNER_REQUIRED`) |

Each write records the actor's subject on the policy (`updated_by_user_id`). The
alert names that subject as `setBySub`.

## Dispatch behaviour

Paid admission (`reserveBudgetDispatch`) still evaluates `enforce` and `degrade`
policies exactly as before. `warn` policies:

- never raise `BUDGET_CREDITS_EXHAUSTED`, `BUDGET_EVIDENCE_INCOMPLETE` or
  `BUDGET_COST_BOUND_REQUIRED`;
- never make run or project context mandatory (`BUDGET_CONTEXT_INCOMPLETE` only
  considers stopping caps);
- are measured inside a database savepoint. Any failure while measuring or
  recording an alert is discarded and the dispatch continues.

Usage for a crossing is the known spend plus active holds in the policy window,
plus this dispatch's own hold (zero when its bound is unknown). That is a lower
bound, so a crossing is never reported on a guess. It matches `percent_used` in
`GET /billing/v1/credit-budgets`, which also counts holds.

A level is crossed when:

- `threshold`: `0 < warn_threshold_percent < 100` and
  `used * 100 >= limit * warn_threshold_percent`;
- `limit`: `used >= limit`.

Nothing is crossed while usage is zero. One dispatch can cross both levels; UOA
then records both.

## Once per crossing

UOA stores one alert per policy id, policy version, window start and level
(`billing_credit_budget_alerts`, unique on those four). The row commits in the
same transaction as the dispatch that crossed the level; a refused or rolled-back
dispatch leaves no alert. Later dispatches in the same window never repeat it.
A new calendar window, or an edit to the policy (which bumps its version), can
alert again. `per_run` windows start at the run's registered birth and never
roll.

## Delivery

The alert goes to the product's existing signed receiver: the
`DIRECTORY_WEBHOOK_TARGETS_JSON` entry for the organisation's source domain.
UOA posts to the sibling path of that target, replacing the trailing
`/directory-webhook` with `/budget-alerts` (for Nessie,
`https://api.nessie.works/api/auth/uoa/budget-alerts`). A target whose path
does not end in `/directory-webhook` gets no budget alerts.

Signing is the directory scheme: `X-UOA-Timestamp` is the delivery's Unix time
in seconds, and `X-UOA-Signature` is the lowercase hex HMAC-SHA256 of
`<timestamp>.<raw body>` keyed with that product's directory secret. Receivers
verify the raw bytes and at most five minutes of skew before parsing.

Any 2xx acknowledges. Anything else keeps the alert pending and retries with
capped backoff (at most five minutes between attempts) under the same `id`.
Alerts for a domain without a configured target stay pending until one is
configured. Deduplicate on `id`.

```http
POST /api/auth/uoa/budget-alerts
content-type: application/json
x-uoa-timestamp: 1765281600
x-uoa-signature: <hex hmac>
```

```json
{
  "id": "0b8f0d2e-6a77-4d38-9f43-5a0f0f0b2a1c",
  "type": "billing.budget_alert",
  "version": 1,
  "occurredAt": "2026-12-09T12:00:00.000Z",
  "domain": "api.nessie.works",
  "organizationId": "org-id",
  "teamId": "team-id",
  "alert": {
    "level": "threshold",
    "policyId": "policy-id",
    "policyVersion": 3,
    "product": "nessie",
    "scopeType": "run",
    "scopeId": "run-id",
    "period": "per_run",
    "windowStart": "2026-12-09T11:00:00.000Z",
    "windowEnd": null,
    "limitCredits": "25",
    "warnThresholdPercent": 80,
    "usedCredits": "20.5",
    "percentUsed": 82,
    "ownerSub": "run-owner-subject",
    "setBySub": "subject-who-last-wrote-the-policy",
    "dispatchId": "dispatch-id"
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable alert id; the same on every retry |
| `occurredAt` | When the crossing dispatch was admitted |
| `domain` | The organisation's source domain; must equal the receiver's own UOA domain |
| `teamId` | Team of the dispatch that crossed the level (for an organisation-scope policy, any of its teams) |
| `alert.level` | `threshold` or `limit` |
| `alert.policyId`, `alert.policyVersion` | The policy as it was when crossed |
| `alert.product`, `scopeType`, `scopeId`, `period` | The policy's scope |
| `alert.windowStart`, `windowEnd` | The policy window (UTC); `windowEnd` is `null` for `per_run` |
| `alert.limitCredits`, `usedCredits` | Decimal credit strings, up to six decimals |
| `alert.percentUsed` | `usedCredits / limitCredits * 100`, two decimals; `100` when the limit is zero |
| `alert.ownerSub` | Run owner for a run-scope policy, otherwise `null` |
| `alert.setBySub` | Subject who last wrote the policy; `null` for policies written before this field existed |
| `alert.dispatchId` | The dispatch whose admission crossed the level |

## Nessie conversion

Migration `20261209120100_nessie_credit_budgets_warn` converts every
`enforce` and `degrade` policy with `product = 'nessie'` to `warn`, bumps its
version, and records the previous mode and both versions in
`billing_credit_budget_mode_migrations` under the name `nessie-warn-2026-12`.
Other products are untouched. Re-running converts nothing twice. To revert,
run the `UPDATE` in that migration's header comment; it restores only policies
that nobody has edited since.
