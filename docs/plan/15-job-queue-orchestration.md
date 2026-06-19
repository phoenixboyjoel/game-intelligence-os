# Job Queue, Budgets & Orchestration

**Source:** PDF section **19.2 "Job Queue, Budgets, and Backpressure"** (pp. 31–32), grounded by section **19** state machine + **19.1 End-to-End Workflow Contracts** (pp. 30–31), the **research_run** lifecycle states (p. 30), the **Section 3** stack table "Jobs: BullMQ … or Temporal … [S39],[S40]" (p. 5) and the architecture diagram's `[Job Orchestrator] → [Workers: fetch, extract, resolve, research, synthesize, verify, index]` (p. 5), the **Section 18 Risk Register** rows "API cost runaway → Budgets, quotas, max iterations, caching, admin dashboard" and "Agent sprawl → … traces, eval gates" (p. 29), and the **Admin** component "Providers, secrets, policies, local paths, rate limits, RBAC, schedules, evals" (p. 7). Adapter-result `fetch_status` / `quota_usage` shapes from **20.1** (p. 34).

Spec requirement IDs served (per the locked architecture decisions): durable jobs, priority lanes, retries + jittered backoff, scheduling, idempotency, dead-letter queue, cancellation tokens, trace retention — all of section 19.2 — re-platformed onto **pg-boss** (Postgres-backed) per the locked decision to drop Redis. Provider independence (**PR-008**) is preserved: this layer never imports a provider SDK directly; it dispatches to the provider-adapter orchestration in `packages/core`.

> **Platform note.** The spec lists BullMQ (Redis) *or* Temporal as job options [S39],[S40]. The locked architecture replaces both with **pg-boss** on the existing PostgreSQL+pgvector instance to eliminate the Redis dependency for a single-user desktop app, while preserving every spec-mandated property of 19.2. Temporal/BullMQ remain a documented future scale-up path only. Every place this doc adds mechanism the spec does not literally state, it is marked **Implementation choice (beyond spec)**.

---

## 1. Scope and the one rule that drives this layer

The spec's framing (p. 30) is the design contract for this entire document:

> "The most important implementation detail is not the model prompt; it is the **state machine that surrounds each model call**. A source can fail and still remain valuable. A dossier can be partially researched and still be useful. A claim can be true but stale. A source can be official but inaccessible."

Therefore the queue layer is not a thin wrapper around a worker pool. It is the durable state machine that:

- never loses the original input (source_item is created *before* validation, per 19.1 "URL capture");
- turns every failure into a **visible state with a next action**, not lost work (19.2 "Failures become product feedback");
- bounds cost so deep research is **bounded and resumable rather than uncontrolled** (19.2 Budgets);
- keeps a user paste responsive even while a bulk refresh of thousands of items runs (19.2 Priority lanes);
- records enough trace per model call to regression-test a future prompt change against an old source pack (19.2 Trace retention; 21 "replayable enough").

The ten concerns from the 19.2 table map 1:1 to the sections below.

| 19.2 Concern | Spec one-liner | This doc |
|---|---|---|
| Job identity | Durable ID, source/entity/dossier relation, idempotency key, retry policy | §3, §4 |
| Priority lanes | Manual / verifier-blocking / scheduled refresh / bulk import as separate queues | §5 |
| Budgets | Max sources, tokens, API calls, browser pages, wall time, cost | §6 |
| Rate limits | Per-provider/per-endpoint cooldowns; 429 → jittered backoff | §7 |
| Caching | Raw fetches, API payloads, normalized metadata, embeddings, model drafts by stable keys | §8 |
| Idempotency | Same URL finds existing source unless user requests new snapshot | §4, §9 |
| Dead-letter queue | Terminal failures retained with payload, adapter, error category, next action | §10 |
| Human gates | External private-file uploads, high-cost runs, policy-sensitive actions can require confirmation | §11 |
| Trace retention | Prompt version, schema version, source IDs, model, cost, output hash per agent call | §12 |
| Cancellation | Jobs observe cancellation tokens between expensive steps | §13 |

---

## 2. Where this layer lives in the monorepo

```
packages/core/                 # TS — the orchestrator owns the queue
  src/queue/
    pg-boss-client.ts          #  pg-boss singleton, schema bootstrap, lane registration
    job-identity.ts            #  durable ID + idempotency-key derivation
    budget-ledger.ts           #  per-run budget meters + enforcement
    rate-limiter.ts            #  per-provider/per-endpoint cooldown store + 429 backoff
    cache.ts                   #  stable-key cache facade (raw/payload/metadata/embeddings/drafts)
    dead-letter.ts             #  DLQ writer + error-category classifier
    human-gate.ts              #  gate evaluation + pause/resume
    cancellation.ts            #  cancellation-token issue/observe
    trace.ts                   #  agent-call trace writer (PR-008 boundary lives downstream)
    lanes.ts                   #  queue/lane definitions + dispatch
packages/db/                   # SQL migrations for the tables below
packages/shared/               # zod + JSON Schema for job-payload, dead-letter-entry, agent-trace
services/workers/              # Python fleet — consumes jobs, reports usage, observes cancel token
apps/desktop/src-tauri/        # Rust — native file walker emits index jobs; OS-keychain secrets
```

**Division of labor.**
- **TypeScript (`packages/core`)** owns the queue, lanes, budgets, rate-limit accounting, cache keys, DLQ, human gates, cancellation issuance, and trace persistence. This is the orchestration layer and it is the only place that talks to pg-boss.
- **Python workers (`services/workers`)** are queue *consumers*. They do the fetch/extract/resolve/research/synthesize/verify/index work, report `quota_usage` back, poll the cancellation token between expensive steps, and never touch provider SDKs except through the core adapter interface (PR-008).
- **Rust (Tauri)** is a *producer* for local-index jobs (file walker + content hashing) and the keychain holder for secrets. It enqueues, it does not consume agent work.

**Implementation choice (beyond spec):** the spec does not prescribe a folder layout; the above follows the locked monorepo conventions (kebab-case flat file names, TS for orchestration, Python worker fleet).

---

## 3. Job identity, durability and the retry policy

> 19.2 Job identity: "Every job has a durable ID, source/entity/dossier relation, idempotency key, and retry policy." Why: "Prevents duplicate research and makes failures inspectable."

### 3.1 The `job` table

pg-boss keeps its own internal job tables in the `pgboss` schema. We do **not** overload those with domain meaning; instead we keep an application-owned `job` projection that carries the spec-mandated relations and survives even after pg-boss archives/deletes its row. The pg-boss job `id` (uuid) is stored as `pgboss_job_id` so the two can always be re-joined while the pg-boss row is live.

```sql
-- packages/db migrations
CREATE TYPE job_lane AS ENUM ('manual', 'verifier_blocking', 'scheduled_refresh', 'bulk_import');
CREATE TYPE job_status AS ENUM (
  'created','queued','active','completed',
  'failed_retryable','failed_terminal','dead_letter','cancelled','paused_gate'
);

CREATE TABLE job (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),  -- durable, app-owned, never reused
  pgboss_job_id    uuid,                                        -- link to pgboss row while live
  lane             job_lane     NOT NULL,
  job_type         text         NOT NULL,    -- 'fetch' | 'extract' | 'resolve' | 'research' | 'synthesize' | 'verify' | 'index'
  idempotency_key  text         NOT NULL,    -- see §3.2; UNIQUE per (job_type, key)
  -- spec: "source/entity/dossier relation"
  source_item_id   uuid REFERENCES source_item(id),
  entity_id        uuid REFERENCES entity(id),
  dossier_id       uuid REFERENCES dossier(id),
  research_run_id  uuid REFERENCES research_run(id),
  parent_job_id    uuid REFERENCES job(id),   -- step lineage within a run
  status           job_status   NOT NULL DEFAULT 'created',
  priority         int          NOT NULL DEFAULT 0,
  attempt          int          NOT NULL DEFAULT 0,
  max_attempts     int          NOT NULL,
  payload          jsonb        NOT NULL,     -- validated by packages/shared job-payload schema
  cancel_token     uuid         NOT NULL DEFAULT gen_random_uuid(),  -- §13
  human_gate       jsonb,                     -- §11, null when no gate required
  last_error       jsonb,                     -- {category, message, retryable, occurred_at}
  not_before       timestamptz,               -- rate-limit cooldown / scheduled start (§7, refresh)
  created_at       timestamptz  NOT NULL DEFAULT now(),
  updated_at       timestamptz  NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX job_idem_uq ON job (job_type, idempotency_key);
CREATE INDEX job_relation_idx  ON job (source_item_id, entity_id, dossier_id);
CREATE INDEX job_lane_status_idx ON job (lane, status, not_before);
```

The `job` row is the spec's "makes failures inspectable" surface: it is never deleted on failure (only its pg-boss twin is), it keeps `last_error`, it keeps the relation columns so the UI can show "the source graph and all dependent claims" (p. 30, `source_item linked`) and route a failed run to the right card.

### 3.2 Idempotency keys

The idempotency key is what makes "submitting the same URL find the existing source" (19.2 Idempotency) and "prevents duplicate research" (19.2 Job identity) the same mechanism. Keys are deterministic and content-derived:

| Job type | Idempotency key recipe |
|---|---|
| `fetch` | `sha256(adapter_name + ":" + adapter_version + ":" + canonical_url_or_file_hash + ":" + privacy_mode)` |
| `extract` | `sha256(source_item_id + ":" + raw_payload_hash + ":" + extractor_version)` |
| `resolve` | `sha256(candidate_entity_fingerprint + ":" + entity_registry_version)` |
| `research` | `sha256(research_run_id + ":" + plan_hash)` |
| `synthesize` | `sha256(dossier_id + ":" + claim_ledger_hash + ":" + prompt_version)` |
| `verify` | `sha256(dossier_version_id + ":" + verifier_prompt_version)` |
| `index` | `sha256(absolute_path + ":" + content_hash)`  ← Rust file walker supplies content_hash |

```ts
// packages/core/src/queue/job-identity.ts
export function idempotencyKey(jobType: JobType, parts: string[]): string {
  return sha256([jobType, ...parts].join(":"));
}
```

Re-submission rule (19.2 "idempotent re-submission" + Idempotency): on enqueue we `INSERT … ON CONFLICT (job_type, idempotency_key) DO NOTHING RETURNING id`. If nothing is returned, the existing `job` (and its source_item) is the answer and is surfaced to the user — **unless** the user set `force_new_snapshot: true`, which appends a monotonic `snapshot_seq` to the key so a genuinely new observation is created. This honors the spec's exact carve-out: "unless the user explicitly requests a new snapshot." A new snapshot **never** erases the old one (cross-ref 19.1 Refresh: "Refresh never erases old evidence; it creates a new observation.").

### 3.3 Retry policy

pg-boss provides `retryLimit`, `retryDelay`, and `retryBackoff` (exponential) natively. We layer a per-job-type policy table so retry counts are auditable and tunable from Admin (p. 7 "rate limits, schedules") without code changes.

```ts
// packages/core/src/queue/lanes.ts
export const RETRY_POLICY: Record<JobType, { retryLimit: number; baseDelaySec: number; backoff: true }> = {
  fetch:      { retryLimit: 5, baseDelaySec: 4,  backoff: true },
  extract:    { retryLimit: 3, baseDelaySec: 2,  backoff: true },
  resolve:    { retryLimit: 2, baseDelaySec: 2,  backoff: true },
  research:   { retryLimit: 2, baseDelaySec: 8,  backoff: true },
  synthesize: { retryLimit: 2, baseDelaySec: 8,  backoff: true },
  verify:     { retryLimit: 2, baseDelaySec: 8,  backoff: true },
  index:      { retryLimit: 3, baseDelaySec: 1,  backoff: true },
};
```

A retry is only scheduled when `last_error.category` is in the **retryable** set (§10.1); a terminal category short-circuits straight to the dead-letter queue without consuming retries. This maps the spec's two source states `failed_retryable` vs `failed_terminal` (p. 30) onto queue behavior. Exhausting `retryLimit` on a retryable error also routes to the DLQ (§10). **Implementation choice (beyond spec):** the specific retry counts/delays above are defaults; the spec mandates "retry policy" and jittered backoff for 429s but not exact numbers.

---

## 4. Lifecycle / state machine

The `job_status` enum binds directly to the spec's object states. The orchestrator is the only writer of `job.status`; workers report outcomes and the orchestrator transitions.

```
created ──enqueue──▶ queued ──worker pick──▶ active
                                              │
        ┌─────────────────────────────────────┼───────────────────────────────┐
        ▼                 ▼                     ▼                ▼               ▼
   completed       failed_retryable        paused_gate     cancelled     failed_terminal
                        │                      │ (§11)        (§13)            │
              (retryable? & attempts left)     │                              ▼
                        │ yes ──not_before=now+backoff──▶ queued        dead_letter (§10)
                        │ no / terminal cat. ─────────────────────────────────▲
                        └─────────────────────────────────────────────────────┘
```

Mapping to spec states (pp. 30–31):

| Queue status | Spec source/run state it drives | Required UI behavior (spec) |
|---|---|---|
| `queued` | `source_item.queued` / `research_run.planned` | "Show expected adapters, queue position, permission requirements" / "Show plan before expensive work" |
| `active` | `source_item.fetching` / `research_run.running` | "Show live job trace and quota/cost warning" / "Show steps, costs, sources found, uncertainty count" |
| `failed_retryable` | `source_item.failed_retryable` | "Show retry button, backoff time, and last error without deleting source" |
| `failed_terminal` → `dead_letter` | `source_item.failed_terminal` | "Keep source card; mark as unavailable; allow manual notes" |
| `paused_gate` | `research_run.paused` (also `blocked_auth`/`blocked_policy`) | "Allow resume with changed budget or permission" / "Explain exact missing permission" / "Offer permitted alternatives" |
| `cancelled` | `research_run.abandoned` | "Keep trace for audit; do not affect canonical truth" |
| `completed` | `source_item.extracted` / `research_run.completed_draft` | "Show extracted artifacts side-by-side with raw" / "Route to review queue" |

Crucially, a `failed_terminal`/`dead_letter` job leaves the `source_item` row intact — the spec's "Original inputs are preserved and visible even after failures" definition of done (p. 29) is enforced at the queue boundary, not left to UI.

---

## 5. Priority lanes (separate queues)

> 19.2 Priority lanes: "Manual user requests, verifier-blocking fetches, scheduled refreshes, and bulk imports use separate queues." Why: "A huge scheduled refresh must not block a user-pasted link."

Each lane is a **distinct pg-boss queue name**, not just a priority integer, because the spec says "separate queues" and because pg-boss fetches per-queue — a 5,000-item bulk import sitting in `bulk_import` can never starve a single paste sitting in `manual`. Within a lane we still use pg-boss `priority` for fine ordering.

| Lane (queue name) | Feeds | Concurrency | Within-lane priority | Spec intent |
|---|---|---|---|---|
| `manual` | User paste / upload / "research this now" | high (e.g. 4) | newest user action first | The paste that must never be blocked |
| `verifier_blocking` | Fetches the verifier needs to resolve a blocker before a dossier can pass | high (e.g. 3), pre-empts scheduled/bulk | by blocker severity | Verifier is adversarial; its evidence needs must not wait behind bulk work |
| `scheduled_refresh` | Stale-claim re-checks (19.1 Refresh) | low (e.g. 2) | by `stale_after` overdue-ness | Background freshness, yields to humans |
| `bulk_import` | Mass URL/file ingest | lowest (e.g. 1), heavily rate-aware | FIFO | Big batch, lowest priority |

```ts
// packages/core/src/queue/lanes.ts
export const LANES = {
  manual:            { queue: "manual",            teamConcurrency: 4 },
  verifier_blocking: { queue: "verifier_blocking", teamConcurrency: 3 },
  scheduled_refresh: { queue: "scheduled_refresh", teamConcurrency: 2 },
  bulk_import:       { queue: "bulk_import",        teamConcurrency: 1 },
} as const;

// Each worker registers per lane; the desktop app's foreground action always
// enqueues to `manual`, so a paste is picked by a manual worker independent of
// how deep `bulk_import` is.
for (const { queue, teamConcurrency } of Object.values(LANES)) {
  await boss.work(queue, { teamSize: teamConcurrency, teamConcurrency }, handler);
}
```

**Implementation choice (beyond spec):** the concurrency numbers and the pre-emption ordering (verifier_blocking above scheduled/bulk) are defaults tuned for a single-user desktop machine; the spec mandates only that the four lanes are separate queues with the paste-never-blocked guarantee. On a constrained machine these are Admin-configurable.

A single research_run fans out child jobs that may land in different lanes (e.g. the run is `manual`, but a follow-up verifier evidence fetch goes to `verifier_blocking`). `parent_job_id` + `research_run_id` keep the lineage intact across lanes.

---

## 6. Per-run budgets

> 19.2 Budgets: "Each run has max sources, max tokens, max API calls, max browser pages, max wall time, and max cost." Why: "Deep research is bounded and resumable rather than uncontrolled." Reinforced by Risk Register "API cost runaway → Budgets, quotas, max iterations, caching, admin dashboard" (p. 29) and the planner output "budgets, stop conditions" (p. 31/35).

Budgets are attached to a **research_run** (the planner proposes them — 19.1 "A planner has proposed scope, source tiers, budgets, and stopping rules", p. 30) and metered by a ledger that every worker debits *before* doing an expensive step.

### 6.1 The six meters (exactly the spec's six)

```ts
// packages/shared — research-run-budget schema (zod)
export const RunBudget = z.object({
  maxSources:     z.number().int().positive(),   // distinct source_items the run may create/touch
  maxTokens:      z.number().int().positive(),   // provider input+output tokens, summed across calls
  maxApiCalls:    z.number().int().positive(),   // external adapter + provider calls
  maxBrowserPages:z.number().int().positive(),   // Playwright page loads
  maxWallTimeSec: z.number().int().positive(),   // since run start; enforced by reaper + worker checks
  maxCostUsd:     z.number().positive(),         // summed cost_usd_estimate (provider + metered adapters)
});
```

### 6.2 Budget ledger table and enforcement

```sql
CREATE TABLE run_budget_ledger (
  research_run_id uuid PRIMARY KEY REFERENCES research_run(id),
  budget          jsonb NOT NULL,          -- the RunBudget above
  used_sources       int    NOT NULL DEFAULT 0,
  used_tokens        bigint NOT NULL DEFAULT 0,
  used_api_calls     int    NOT NULL DEFAULT 0,
  used_browser_pages int    NOT NULL DEFAULT 0,
  started_at         timestamptz NOT NULL DEFAULT now(),
  used_cost_usd      numeric(12,4) NOT NULL DEFAULT 0,
  pause_reason       text                  -- set when a meter trips → run goes to research_run.paused
);
```

```ts
// packages/core/src/queue/budget-ledger.ts — debit BEFORE the expensive call
export async function reserve(runId: string, cost: Partial<BudgetCost>): Promise<BudgetVerdict> {
  // atomic UPDATE … RETURNING; if any meter would exceed, do not debit
  const v = await db.tx(async t => {
    const l = await t.one(`SELECT * FROM run_budget_ledger WHERE research_run_id=$1 FOR UPDATE`, [runId]);
    const exceeded = checkMeters(l, cost);            // also checks wall time vs started_at
    if (exceeded) return { ok: false, meter: exceeded };
    await t.none(`UPDATE run_budget_ledger SET used_tokens=used_tokens+$2, ... WHERE research_run_id=$1`, [...]);
    return { ok: true };
  });
  return v;
}
```

When a meter trips, the run does **not** crash and does **not** lose work — it transitions to `research_run.paused` with `pause_reason`, exactly satisfying the spec's "bounded **and resumable**" and the p. 30 paused-state UI "Allow resume with changed budget or permission." The user (or Admin policy) can raise the meter and resume; the ledger keeps the spent amounts so a resumed run continues, not restarts.

**Cost estimation** uses the adapter result's `quota_usage.cost_usd_estimate` and provider usage reported back through the adapter (p. 34, 20.1). Because PR-008 forbids SDK coupling here, the orchestrator reads cost from the normalized adapter-result, never from a provider response object directly.

---

## 7. Rate-limit cooldowns and jittered 429 backoff

> 19.2 Rate limits: "Adapters store per-provider/per-endpoint cooldowns and respond to 429 with jittered backoff." Why: "Protects accounts and avoids policy violations."

### 7.1 Cooldown store

```sql
CREATE TABLE rate_limit_state (
  provider   text NOT NULL,           -- 'claude' | 'openai' | 'youtube' | 'x' | 'steam_store' | 'igdb' | ...
  endpoint   text NOT NULL,           -- per-endpoint granularity per spec
  cooldown_until timestamptz,         -- jobs for this (provider,endpoint) must wait until this
  remaining  int,                     -- from rate-limit headers when available
  reset_at   timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, endpoint)
);
```

Before dispatching a `fetch`/`research` job, the orchestrator checks `rate_limit_state`; if `cooldown_until > now()`, it sets the job's `not_before = cooldown_until` and re-queues rather than burning an attempt. This keeps account-protection ahead of retries.

### 7.2 Jittered backoff on 429

```ts
// packages/core/src/queue/rate-limiter.ts
// Full-jitter exponential backoff (AWS-style) — avoids thundering-herd retries.
export function backoffDelaySec(attempt: number, base = 1, cap = 300): number {
  const exp = Math.min(cap, base * 2 ** attempt);
  return Math.random() * exp;                 // full jitter in [0, exp)
}

export async function on429(provider: string, endpoint: string, retryAfterSec?: number) {
  const wait = retryAfterSec ?? backoffDelaySec(currentAttempt);
  await db.none(
    `INSERT INTO rate_limit_state(provider,endpoint,cooldown_until)
     VALUES($1,$2, now() + ($3 || ' seconds')::interval)
     ON CONFLICT (provider,endpoint) DO UPDATE SET cooldown_until=EXCLUDED.cooldown_until`,
    [provider, endpoint, wait]
  );
}
```

A `Retry-After` header, when present, wins over computed jitter (it is the provider's explicit instruction). Otherwise full-jitter exponential backoff is used. A 429 maps to `last_error.category = 'rate_limit'` which is **retryable** (§10.1), so the job re-queues after `cooldown_until`. This is consistent with the source state `failed_retryable` → "Show retry button, backoff time, and last error" (p. 30) and with the X/Twitter adapter's "429 rate limit" common failure and "Respect … rate limits" guardrail (p. 33).

**Implementation choice (beyond spec):** full-jitter formula, the 300s cap, and respecting `Retry-After` are concrete choices; the spec mandates "jittered backoff" without a formula.

---

## 8. Caching by stable keys

> 19.2 Caching: "Raw fetches, API payloads, normalized metadata, embeddings, and model drafts are cached by stable keys." Why: "Reduces cost and makes research reproducible."

Five cache namespaces, exactly the spec's five, each keyed by a stable, content/version-derived key so the same input never pays twice and a run is reproducible.

| Namespace | Stable key | Stored | Backed by |
|---|---|---|---|
| `raw_fetch` | `sha256(adapter+version+canonical_url_or_file_hash)` | raw HTML/API bytes | local object store (`raw_payload_uri`) |
| `api_payload` | `sha256(provider+endpoint+normalized_request)` | normalized JSON response | object store + `cache_entry` row |
| `normalized_metadata` | `sha256(source_item_id+extractor_version)` | extractor output | `cache_entry` (jsonb) |
| `embedding` | `sha256(model+chunk_text)` | pgvector vector | `cache_entry` + pgvector column |
| `model_draft` | `sha256(prompt_version+schema_version+input_bundle_hash)` | dossier draft / agent output | `cache_entry` (jsonb) |

```sql
CREATE TABLE cache_entry (
  namespace  text NOT NULL,
  stable_key text NOT NULL,
  value_uri  text,                      -- object-store:// for large blobs
  value_json jsonb,                     -- inline for small normalized results
  cost_saved_usd numeric(12,4),         -- attributed on hit, feeds admin cost dashboard
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (namespace, stable_key)
);
```

A cache hit on `model_draft` (keyed by **prompt_version + schema_version + input hash**) is what makes section 21's "replayable enough that a future prompt change can be tested against old source packs" work in practice: change the prompt version and the key changes, so you re-run; keep it and you replay for free. Cache hits debit **zero** budget (§6) and credit `cost_saved_usd` to the Admin cost dashboard (Risk Register: "caching, admin dashboard").

Caches do not bypass freshness: a cached raw fetch is still subject to a source's `stale_after`; the scheduled-refresh lane (§5) re-fetches with `force_new_snapshot` when stale, creating a new observation rather than mutating the cached one.

---

## 9. Idempotent submission and re-submission

Covered mechanically by §3.2 (the unique index + `ON CONFLICT DO NOTHING`). The product behavior the spec demands (19.2 Idempotency, 19.1 URL capture):

- Pasting a URL already in the catalog returns the **existing** `source_item` and surfaces its current state/graph — it does **not** create a duplicate ("Prevents catalog pollution").
- The user can override with **"capture a new snapshot,"** which sets `force_new_snapshot` and bumps `snapshot_seq`, producing a fresh observation while keeping the prior one (consistent with Refresh "creates a new observation").
- Re-submitting a job mid-flight (double-click, retry storm) is a no-op because the in-flight job's idempotency key already occupies the unique index — "idempotent re-submission."

---

## 10. Dead-letter queue

> 19.2 Dead-letter queue: "Terminal failures are retained with payload, adapter, error category, and next action." Why: "Failures become product feedback, not lost work."

### 10.1 Error categories and routing

Every failure is classified into a category. The category decides retryable vs terminal and the **next action** the spec requires.

| Category | Retryable? | Maps to source state | Typical adapter cause (p. 33) | Default next action |
|---|---|---|---|---|
| `rate_limit` | yes (after cooldown, §7) | failed_retryable | "429 rate limit", "Quota exhaustion" | auto re-queue after cooldown |
| `network_timeout` | yes | failed_retryable | "Network, rate-limit, timeout, transient" (p. 30) | backoff + retry |
| `transient_service` | yes | failed_retryable | provider 5xx | backoff + retry |
| `parser_error` | limited (1) — *Implementation choice (beyond spec)* | failed_retryable→terminal | "Parser errors", "OCR error, table loss" | fall back to manual note / metadata-only |
| `schema_violation` | no | failed_terminal | "Schema violations" (provider) | route to eval harness + Admin |
| `blocked_auth` | no (needs human) | source_item.blocked_auth | "Permission denied", "missing scope" | human gate: "Explain exact missing permission" |
| `blocked_policy` | no (needs human) | source_item.blocked_policy | policy boundary | "Offer permitted alternatives (metadata-only / manual note)" |
| `gone_or_malformed` | no | failed_terminal | "private/deleted video", "deleted project" | "Mark as unavailable; allow manual notes" |
| `budget_exceeded` | no (resumable) | research_run.paused | meter trip (§6) | pause; resume with raised budget |
| `cancelled` | no | research_run.abandoned | user cancel (§13) | keep trace; no canonical change |

The spec (p. 30) groups parser failures under `failed_retryable` and does not prescribe how many retries precede terminal escalation; the **limited (1) retry then terminal** rule for `parser_error` above is an **Implementation choice (beyond spec)** — a tuned default that avoids burning budget on deterministically broken inputs.

`blocked_auth` and `blocked_policy` are **not** failures in the lossy sense — they are pause-and-explain states (the spec keeps the original source either way). They go to the gate handler (§11), not the DLQ.

### 10.2 DLQ table

```sql
CREATE TABLE dead_letter (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid NOT NULL REFERENCES job(id),
  lane            job_lane NOT NULL,
  adapter         text,                       -- which adapter/provider failed (spec: "adapter")
  error_category  text NOT NULL,              -- one of §10.1 (spec: "error category")
  payload         jsonb NOT NULL,             -- full original job payload (spec: "payload")
  error_detail    jsonb NOT NULL,             -- message, stack class, last header snapshot
  next_action     text NOT NULL,              -- spec: "next action" — human-readable + machine code
  source_item_id  uuid REFERENCES source_item(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,                -- set when retried/converted to manual note
  resolution      text
);
```

A DLQ entry **always** preserves the originating `source_item` and is reachable from its card ("Failures become product feedback, not lost work"; p. 29 "Original inputs are preserved and visible even after failures"). The Admin surface (p. 7) lists DLQ entries grouped by `error_category` and `adapter` so recurring adapter problems become visible product feedback. A DLQ entry can be **replayed** (re-enqueue same payload) once the underlying cause — auth granted, policy changed, parser fixed — is resolved; replay reuses the original idempotency key unless a new snapshot is requested.

---

## 11. Human gates

> 19.2 Human gates: "External uploads of private local files, high-cost runs, and policy-sensitive actions can require confirmation." Why: "Trust beats automation speed."

A gate is evaluated **before** dispatch. If a gate fires, the job goes to `paused_gate` (driving `research_run.paused` / `blocked_*` UI) and waits for an explicit confirmation record — it never silently proceeds.

| Gate trigger (spec) | Condition | What the user confirms |
|---|---|---|
| External upload of private local file | `privacy_mode = private` AND job would send file bytes off-device | Explicit opt-in to upload this specific file (consistent with the locked rule "private studio data is read-only and opt-in to upload") |
| High-cost run | run's `maxCostUsd` (or projected cost) ≥ Admin threshold | Approve the spend before the expensive/external-heavy work (cf. 19.1: "Show plan before expensive or external-heavy work") |
| Policy-sensitive action | adapter `policy_notes` flag (e.g. Steamworks private, secrets-adjacent, scope escalation) | Approve the specific scoped action |

```ts
// packages/core/src/queue/human-gate.ts
export interface HumanGate {
  reason: "private_upload" | "high_cost" | "policy_sensitive";
  detail: string;                 // shown verbatim in UI (e.g. exact file path, projected $ cost)
  required: true;
  satisfiedBy?: { user: string; at: string; decision: "approve" | "deny" };
}
```

```sql
CREATE TABLE human_gate_decision (
  job_id     uuid NOT NULL REFERENCES job(id),
  reason     text NOT NULL,
  decision   text NOT NULL,         -- 'approve' | 'deny'
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  rationale  text,
  PRIMARY KEY (job_id, reason)
);
```

A denied gate transitions the job to `cancelled`/`failed_terminal` while preserving the source (the input is never lost). Gate thresholds (cost level, which actions require confirmation) live in **Admin → policies/rate limits** (p. 7). Gates are distinct from canonical-truth approval: the **patch approval** human gate (19.1 Human approval, "Canonical truth changes only through approval") is a separate review-queue mechanism documented in the dossier/approval plan; here we only gate *job execution*.

---

## 12. Trace retention

> 19.2 Trace retention: "Each agent call stores prompt version, schema version, source IDs, model, cost, and output hash." Why: "Enables regression testing and audit." Cross-ref Section 7 of the spec: each agent has "… tool permissions, budget, trace, and evals" (p. 12), and §21 "replayable enough that a future prompt change can be tested against old source packs" (p. 35).

Every agent/provider call (extract, resolve, research, synthesize, verify) writes one immutable trace row. The trace is written by `packages/core` from the **normalized adapter result** — it never reaches into a provider SDK object, preserving PR-008.

```sql
CREATE TABLE agent_trace (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id         uuid REFERENCES job(id),
  research_run_id uuid REFERENCES research_run(id),
  agent          text NOT NULL,            -- 'intake' | 'extractor' | 'resolver' | 'planner' | 'composer' | 'verifier'
  prompt_version text NOT NULL,            -- spec
  schema_version text NOT NULL,            -- spec
  source_ids     uuid[] NOT NULL,          -- spec: "source IDs"
  model          text NOT NULL,            -- spec: provider+model id (e.g. 'claude-...', 'gpt-...')
  provider       text NOT NULL,            -- adapter identity (PR-008 boundary)
  cost_usd       numeric(12,4) NOT NULL,   -- spec: "cost" — from quota_usage.cost_usd_estimate
  token_usage    jsonb,                    -- input/output tokens
  output_hash    text NOT NULL,            -- spec: sha256 of the structured output
  input_bundle_hash text NOT NULL,         -- enables model_draft cache key reuse (§8)
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_trace_replay_idx ON agent_trace (prompt_version, schema_version, agent);
```

The trace is the join between three spec features: **regression testing** (replay a stored `input_bundle_hash`/`source_ids` against a new `prompt_version` and diff `output_hash`), **audit** (who/what/which model/how much it cost), and the eval harness (p. 6) which uses traces as fixtures. **Secrets never appear in traces** (locked rule + Risk Register "no secrets in traces"); the trace stores hashes and version strings, not prompt bodies or keys — raw prompt/response bodies, when retained for debugging, live in the object store behind the same privacy boundary and are redaction-scanned, never inlined here.

---

## 13. Cancellation tokens

> 19.2 Cancellation: "Jobs must observe cancellation tokens between expensive steps." Why: "User can stop runaway research without corrupting state."

Each `job` row carries a `cancel_token` (uuid). The run-level cancel sets a flag the workers poll **between expensive steps** — never mid-write — so cancellation is safe with respect to state (the spec's "without corrupting state").

```sql
CREATE TABLE cancellation (
  research_run_id uuid PRIMARY KEY REFERENCES research_run(id),
  requested_at    timestamptz NOT NULL DEFAULT now(),
  requested_by    text NOT NULL
);
```

```python
# services/workers — worker checks the token at each step boundary, not inside a step
def checkpoint(run_id: str) -> None:
    if cancellation_requested(run_id):
        flush_partial_results()        # partial extraction/sources remain valuable (spec p.30)
        raise Cancelled()              # → job status 'cancelled', run → 'abandoned'

# research loop
for step in plan.steps:
    checkpoint(run_id)                 # between expensive steps (spec)
    budget.reserve(run_id, step.cost)  # §6 gate
    result = run_step(step)            # the expensive call
    persist(result)                    # atomic; never interrupted by cancel
```

On cancel, the run becomes `research_run.abandoned` and the spec's rule holds: "Keep trace for audit; do not affect canonical truth" (p. 30). Already-fetched sources and partial claims are retained (they "can fail and still remain valuable"), but no canonical dossier change occurs. Cancellation composes with budgets: a `budget_exceeded` pause and a user cancel both stop forward motion safely; the difference is pause is resumable, cancel is terminal-but-non-destructive.

---

## 14. End-to-end: how a single paste flows through this layer

Tying §3–§13 to the 19.1 "URL capture" contract:

1. **Paste** → `source_item` row created *before validation* (never rejected unless empty/unsafe) → `fetch` job enqueued to **`manual`** lane (§5).
2. **Idempotency** check (§3.2): if the URL exists, return the existing source; else proceed.
3. **Rate-limit** check (§7): if the target provider/endpoint is in cooldown, set `not_before` and wait — the paste stays responsive because it is in the `manual` lane regardless of a running bulk import.
4. **Human gate** (§11): only fires for private uploads / high cost / policy-sensitive; a public URL paste passes straight through.
5. **Cache** check (§8): a recent `raw_fetch` hit returns immediately at zero budget.
6. Worker runs the adapter; **budget** debited before the call (§6); **trace** written after (§12); **cancellation** observed between steps (§13).
7. Outcome → `completed` (source_item.extracted, artifacts shown side-by-side) or classified failure → retry / DLQ / gate (§10–§11), always preserving the source card.

---

## Open questions / TODO

- **Budget defaults & high-cost threshold:** the spec mandates the six meters and the high-cost gate but no numbers. Need Admin-configurable defaults per lane (esp. for a single-user desktop machine) and the dollar threshold that flips the high-cost human gate. (Beyond spec.)
- **pg-boss archival vs. `job` projection retention:** pg-boss deletes/archives completed jobs on its own schedule; confirm the retention window for the app-owned `job` + `agent_trace` tables so regression replay (§12) always has fixtures. Spec says "replayable enough" but gives no horizon.
- **Wall-time enforcement mechanism:** worker self-checks at step boundaries (§13) cover most cases, but a stuck worker between checkpoints needs a reaper. Decide reaper interval and whether a hard kill is allowed given "without corrupting state."
- **Cross-lane fairness under bulk import:** verify on the developer's actual machine that `bulk_import` at concurrency 1 + rate-aware scheduling never visibly delays `manual`; tune `teamConcurrency` if so. The spec's guarantee is qualitative ("must not block").
- **DLQ replay idempotency:** when an `blocked_auth` entry is replayed after auth is granted, confirm whether the user expects the *same* snapshot (reuse key) or a fresh one. Spec's snapshot carve-out implies reuse-by-default; needs UX confirmation.
- **Trace body retention & redaction:** the trace row stores hashes only; raw prompt/response bodies (if kept for debugging) need a defined object-store location, privacy boundary, and secret-scanner pass. Spec forbids secrets in traces but doesn't define where (if anywhere) full bodies live.
- **Scheduled-refresh trigger source:** the `scheduled_refresh` lane needs a scheduler (pg-boss `schedule`/cron) driven by `stale_after`; confirm whether scheduling lives here or in the dossier/refresh plan doc to avoid double-ownership.
