# API & Backend Specification

## Source

- **Primary spec section:** §14 "API and Backend Specification" (PDF page 25) — the 12-endpoint table that this document expands.
- **Grounding context:**
  - §3 "Reference Architecture" (p. 5) — "The API owns permissions and canonical write paths. The job orchestrator runs long operations with retries and durable state."
  - §4 "Component Specification" (p. 6) — Inbox, Source Item Store, Entity Registry, Claim Store, Dossier Builder, Patch System, Asset/Code Catalog, Market Signal Store, Admin.
  - §5 "Universal Ingestion Workflows" (p. 7) — intake state machine; "The source item is created immediately."
  - §7 / §21 "Agent System Design" + "Agent Runbooks" (pp. 12–15, 35) — agent pipeline, adapter result contract.
  - §9 "Studio Asset and Code Library" (p. 17) — asset/code metadata.
  - §10 "Market Intelligence Methodology" (p. 18) — signal classes.
  - §11 "Data Model and Storage Architecture" (pp. 19–20) — `source_items`, `entities`, `claims`, `claim_sources`, `game_dossiers`, `assets`, `code_blocks` DDL.
  - §15 "Security, Privacy, Compliance" (p. 26) — Secrets, RBAC, Data boundaries, Adapter policy, Local files, Audit.
  - §19 "Detailed System States and Workflows" + §19.1 contracts + §19.2 "Job Queue, Budgets, and Backpressure" (pp. 30–32).
  - §20.1 "Adapter Output Contract" (p. 34) — canonical adapter result shape.
  - §2 "Correctness Model" (p. 4) — NA reason codes, source tiers, claim confidence.
- **Spec requirement IDs served:** PR-001 (immediate source capture), PR-003 (complete dossiers with NA), PR-004 (verifier queue), PR-006 (inspiration graph), PR-007 (market signals/refresh), PR-008 (provider independence), PR-009 (revision history). Also the cross-cutting NON-NEGOTIABLE: *"agents propose patches and humans approve canonical truth"*, *"the API owns permissions and canonical write paths."*

---

## 1. Topology: what is local, what is IPC, what is HTTP

The spec's reference architecture (§3) draws one logical boundary: **UI → [API + RBAC + Audit] → [Job Orchestrator] + [Search/RAG] → [Workers] → [Postgres / Object store / Secrets]**. The locked architecture decisions make this a **single-user Tauri 2 desktop app**, so we map that logical API onto a concrete process topology rather than a public web service.

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Tauri 2 desktop process (Windows-first)                                   │
│                                                                           │
│  ┌────────────────────────┐        Tauri IPC (invoke / events)           │
│  │ React 19 + Vite + TW v4 │ <───────────────────────────────────┐       │
│  │  (renderer / UI)        │                                      │       │
│  └────────────────────────┘                                      │       │
│              │ window.__TAURI__.invoke('api', {...})             │       │
│              ▼                                                   │       │
│  ┌──────────────────────────────────────────────────────────┐  │       │
│  │ src-tauri (Rust core)                                      │  │       │
│  │  - read-only file walker, content hashing                 │  │       │
│  │  - OS-keychain secret storage, secret scanner             │  │       │
│  │  - spawns + supervises the TS core sidecar                 │  │       │
│  └──────────────────────────────────────────────────────────┘  │       │
│              │ localhost loopback (127.0.0.1, random port, token)│       │
│              ▼                                                   │       │
│  ┌──────────────────────────────────────────────────────────┐  │       │
│  │ packages/core  — TS API service (Node sidecar)            │──┘       │
│  │  THE API: owns RBAC, data-boundary checks, audit log,     │          │
│  │  canonical write paths, provider-adapter orchestration.   │          │
│  │  Enqueues jobs into pg-boss. Never bypassed by the UI.    │          │
│  └──────────────────────────────────────────────────────────┘          │
│              │ SQL + pg-boss (LISTEN/NOTIFY + polling)                    │
│              ▼                                                            │
│  ┌──────────────────────────────────────────────────────────┐           │
│  │ PostgreSQL + pgvector (bundled local instance)            │           │
│  │  canonical tables • pg-boss job tables • FT + vector index │           │
│  └──────────────────────────────────────────────────────────┘           │
│              ▲ claims jobs, writes adapter-results                        │
│  ┌──────────────────────────────────────────────────────────┐           │
│  │ services/workers — Python worker fleet (uv)               │           │
│  │  pg-boss consumers: fetch, extract, resolve, research,    │           │
│  │  synthesize, verify, index. Propose PATCHES only.         │           │
│  └──────────────────────────────────────────────────────────┘           │
└──────────────────────────────────────────────────────────────────────────┘
```

**Transport decisions (Implementation choice, beyond spec — the spec lists REST-style endpoints but never says HTTP-over-network):**

| Caller → Callee | Transport | Rationale |
|---|---|---|
| React UI → TS core API | **Tauri IPC** (`invoke`) as the primary path. The TS core registers a single `api` command that routes by `{ method, path, body }`, plus an `api_subscribe` channel for job-trace SSE-style events emitted over Tauri events. | No network surface exposed; auth is implicit (the renderer is the only client). The 12 endpoints below are the *logical* contract carried inside the IPC envelope, so the same handlers can be re-exposed as real HTTP later for a future multi-user/server mode (PR scale-up path). |
| TS core ↔ Python workers | **Postgres as the bus**: jobs via **pg-boss**, results via canonical/staging tables and the `adapter_result` JSONB. No direct RPC. | Durable, inspectable, idempotent (§19.2 "Every job has a durable ID … idempotency key … retry policy"). Survives worker crashes; the TS core never blocks on a worker. |
| Rust core ↔ TS core | Tauri sidecar lifecycle + a thin loopback channel (random port + per-launch bearer token) for native-only calls: keychain get/set, file-walk results, hash batches. | Keeps secrets in Rust/OS keychain; the TS core requests a *decision* ("does the configured provider have a key?") and a *handle*, never the raw secret in normal flows. |

**Why not BullMQ/Redis or a public HTTP server:** locked decision — pg-boss eliminates the Redis dependency for a single-user desktop app while preserving durable jobs, priority lanes, retries + jittered backoff, scheduling, idempotency, dead-letter queue, cancellation tokens, and trace retention (§19.2). Temporal/BullMQ are noted only as a future scale-up path.

**Endpoint addressing.** Throughout this doc an endpoint like `POST /sources` denotes the logical operation `{ method: "POST", path: "/sources", body }` delivered over Tauri IPC. The UI calls a typed client (`packages/core` exports `apiClient.sources.create(...)`) that serializes to this envelope. Keeping REST verbs/paths verbatim from §14 means the future HTTP adapter is a thin router with no contract change.

---

## 2. Cross-cutting rules every endpoint obeys

These are enforced **in the TS core API layer**, before any write or any job enqueue. They are not optional per-endpoint behavior; they are the gate the spec assigns to the API ("owns permissions and canonical write paths").

### 2.1 RBAC (§15 "RBAC")

The spec mandates RBAC restricting *private analytics, local project metadata, approval rights, admin settings, and source policy controls*. For a solo desktop app there is one human operator, so we model **capability scopes** rather than multi-user accounts, checked on every call and recorded in the audit log. (Implementation choice, beyond spec: roles are configuration, future-proofed for collaboration in Phase 6.)

| Role | Capabilities |
|---|---|
| `owner` (default sole user) | All scopes. |
| `researcher` (future) | `source:write`, `research:run`, `claim:review`, `dossier:read`. No `approve`, no `admin`, no private-analytics read. |
| `viewer` (future) | read-only on canonical, no private analytics. |

Scope checks used below: `source:write`, `source:read`, `research:run`, `dossier:read`, `dossier:approve`, `claim:review`, `verifier:read`, `index:run`, `asset:read`, `code:read`, `market:read`, `analytics:private:read`, `admin:providers`, `admin:policy`.

Every response that is denied returns `403` (logical) with an RBAC reason code; the audit log records `actor`, `scope`, `decision`.

### 2.2 Data boundaries (§15 "Data boundaries")

Per-source and per-project setting, one of: `local_only`, `metadata_only`, `summaries_allowed`, `external_model_allowed`, `full_upload_allowed`. The API evaluates the **most restrictive applicable boundary** before any provider/external call or any payload leaving the machine. A research run on a `local_only` project may still index and summarize internally but **must not** send raw content to an external model; the API short-circuits such jobs into a `blocked_policy` state with reason `NA_BLOCKED_BY_TERMS` or a policy note rather than failing silently.

### 2.3 Patch-not-write (NON-NEGOTIABLE; §4 Patch System; §7)

No worker and no agent writes canonical truth. Workers write to **staging/proposal tables** (`claim_proposals`, `dossier_patches`, `inspiration_edge_proposals`, `market_signal_drafts`). Canonical rows in `claims`, `game_dossiers`, etc. change only through the **approve/review endpoints** invoked by a human (or explicitly configured low-risk automation). Every such transition writes an `audit_log` row (§15 Audit: "Log canonical changes, approvals, overrides, provider settings, policy changes, and secret rotations").

### 2.4 Secrets (§15 Secrets, PR-008)

Provider keys, Steam publisher keys, OAuth tokens live in the OS keychain via Rust. They are **never** in prompts, traces, logs, request bodies, or responses. `POST /settings/providers` accepts a secret once, hands it to Rust, and thereafter the system references it by handle only.

### 2.5 Envelope, errors, idempotency

All responses share an envelope. Errors use NA reason codes where the failure is a *data-availability* fact and HTTP-style codes where it is an *operation* fact.

```ts
// packages/shared — response envelope (zod-validated both ends)
type ApiResponse<T> = {
  ok: boolean;
  data?: T;
  error?: {
    code: string;          // e.g. "RBAC_DENIED", "POLICY_BLOCKED", "NOT_FOUND", "VALIDATION"
    message: string;
    na_reason?: NaReason;  // when the failure is a data-availability fact
    retryable?: boolean;
    details?: unknown;
  };
  meta: {
    request_id: string;
    trace_id?: string;     // links to job/agent traces (§19.2 Trace retention)
    last_checked_at?: string;
  };
};

type NaReason =
  | "NA_UNKNOWN" | "NA_NOT_APPLICABLE" | "NA_PERMISSION_REQUIRED"
  | "NA_RATE_LIMITED" | "NA_BLOCKED_BY_TERMS" | "NA_SOURCE_CONFLICT"
  | "NA_USER_PRIVATE";
```

Mutating endpoints accept an **`Idempotency-Key`** field in the envelope (§19.2 Idempotency: "Submitting the same URL should find the existing source unless the user explicitly requests a new snapshot"). The API stores `(actor, route, idempotency_key) → result_ref` and replays the prior result on retry.

---

## 3. The 12 endpoints

Legend for **Side effects**: `R` = relational write, `J` = enqueues pg-boss job(s), `A` = audit-log entry, `O` = object-store write, `K` = keychain access.

### 3.1 `POST /sources` — Submit URL, note, file, screenshot, or path

| Field | Value |
|---|---|
| **Purpose** | Capture a source *immediately* as an immutable `source_item`, then schedule the smallest safe processing chain (PR-001; §4 Inbox "never waits for research before preserving the input"; §5; §19.1 URL-capture contract: "Never reject at paste time unless it is empty or unsafe to store"). |
| **Auth/RBAC** | `source:write`. |
| **Side effects** | `R` (`source_items`), `O` (uploaded file/screenshot → object store, plus hash), `J` (intake-classifier job on the correct priority lane), `A`. |

**Request**

```ts
type CreateSourceRequest = {
  kind: "url" | "note" | "file" | "screenshot" | "local_path";
  url?: string;                 // kind=url
  text?: string;                // kind=note
  file_ref?: string;            // staged upload handle (file/screenshot)
  local_path?: string;          // kind=local_path (read-only)
  project_id?: string;          // associate + inherit data boundary
  privacy_mode?: "local_only" | "metadata_only" | "summaries_allowed"
               | "external_model_allowed" | "full_upload_allowed";
  tags?: string[];
  priority?: "user" | "normal";  // §19.2 priority lanes; default "user" for interactive paste
  request_new_snapshot?: boolean; // override idempotency to force a fresh fetch
};
```

**Behavior**

1. Validate input is non-empty and safe to store; **never** reject a well-formed URL at submit time.
2. Compute `content_hash` (Rust) for files/screenshots; for URLs compute a canonical-URL hash.
3. **Idempotency** (§19.2): if an existing `source_item` matches the canonical URL / content hash and `request_new_snapshot` is false, return the existing item (`ok:true`, `meta.idempotent:true`) instead of creating a duplicate.
4. Insert `source_items` row in state `created` (the immutable ID is assigned here — §19 "assigned an immutable ID").
5. Resolve the effective data boundary (explicit `privacy_mode` → project setting → default `metadata_only` *(Implementation choice, beyond spec — §15 lists the five boundaries but specifies no default; `metadata_only` is chosen as the most restrictive non-uploading default consistent with the opt-in-upload mandate)*).
6. Enqueue the **intake-classifier** job; the classifier (§21) decides adapters and `next_jobs`. For `local_path`, route to the read-only engine indexer path, not external fetch.

**Response**

```jsonc
{
  "ok": true,
  "data": {
    "id": "uuid",
    "state": "created",          // §19 source_item lifecycle
    "source_type": "url",
    "canonical_url": "https://store.steampowered.com/app/...",
    "content_hash": "sha256:...",
    "privacy_mode": "metadata_only",
    "selected_adapters": [],     // filled once classifier runs
    "jobs": [{ "id": "job-uuid", "type": "intake_classify", "lane": "user", "state": "queued" }],
    "submitted_at": "2026-06-14T00:00:00Z"
  },
  "meta": { "request_id": "...", "idempotent": false }
}
```

---

### 3.2 `GET /sources/{id}` — Source card, snapshots, artifacts, claims, jobs

| Field | Value |
|---|---|
| **Purpose** | Read the full source card: original/canonical URL, status, snapshots, extracted artifacts, observed claims, and live job traces (§4 Source Item Store; §19 state table requires showing live job trace, extracted artifacts side-by-side with raw snapshot, policy/permission state). |
| **Auth/RBAC** | `source:read`. Private-analytics-derived fields gated by `analytics:private:read`. |
| **Side effects** | None (read). |

**Response shape (composed across `source_items`, `adapter_result`s, `claim_proposals`, pg-boss job state):**

```jsonc
{
  "ok": true,
  "data": {
    "id": "uuid",
    "source_type": "url",
    "original_url": "...", "canonical_url": "...",
    "platform": "steam", "title": "...",
    "access_status": "fetched",          // §20.1 fetch_status union
    "state": "extracted",                 // §19 lifecycle
    "snapshot_uri": "object-store://...", // null if not captured
    "raw_json_uri": "object-store://...",
    "media": [{ "kind": "image", "uri": "...", "hash": "..." }],
    "extracted_artifacts": { "text": "...", "tables": [], "external_ids": { "steam_appid": "..." } },
    "policy_notes": [{ "boundary": "metadata_only", "decision": "snapshot_only" }],
    "claims_observed": [{ "claim_id": "...", "claim_text": "...", "confidence": "likely",
                          "verifier_status": "proposed", "na_reason": null }], // §2 confidence scale
    "linked_entities": [{ "entity_id": "...", "entity_type": "game", "canonical_name": "..." }],
    "jobs": [{ "id": "...", "type": "extract", "lane": "user", "state": "active",
               "trace_id": "...", "cost_usd_estimate": 0.0, "last_error": null }],
    "last_checked_at": "2026-06-14T00:00:00Z"
  },
  "meta": { "request_id": "..." }
}
```

The failure/empty-state contract (§13 UI spec, applies to every read): when something is missing the response must say *what is missing, what failed, what permission is needed, what the user can do next* — e.g. `access_status:"blocked_auth"` carries `na_reason:"NA_PERMISSION_REQUIRED"` and a `policy_notes` entry describing the exact missing scope.

---

### 3.3 `POST /games/{id}/research` — Start/resume a research run

| Field | Value |
|---|---|
| **Purpose** | Plan and launch (or resume) a bounded research run over the agent pipeline for a game entity (§7 agent pipeline; §19 `research_run` states `planned → running → paused → completed_draft`; §19.2 budgets). Produces a dossier *patch* + verifier report — nothing canonical changes (§19.1 dossier-generation contract). |
| **Auth/RBAC** | `research:run`. External-model steps additionally require the effective data boundary to permit them. |
| **Side effects** | `R` (`research_runs`), `J` (planner → expansion → analyst → composer → verifier chain on the appropriate lane), `A`. No canonical write. |

**Request**

```ts
type StartResearchRequest = {
  mode: "start" | "resume";
  run_id?: string;                 // required for resume
  intent?: string;                 // user research intent (planner input)
  budgets?: {                      // §19.2 Budgets; API clamps to admin maxima
    max_sources?: number; max_tokens?: number; max_api_calls?: number;
    max_browser_pages?: number; max_wall_seconds?: number; max_cost_usd?: number;
  };
  source_tiers_allowed?: (0 | 1 | 2 | 3)[]; // §2 source tiers
  require_plan_approval?: boolean; // §19: "Show plan before expensive or external-heavy work"
};
```

**Behavior**

1. API validates the entity exists and resolves the project/source data boundaries.
2. Enqueue the **research planner** (§7) which emits `queries, adapter calls, budgets, stop conditions`. If `require_plan_approval` (or admin policy for expensive runs — §19.2 Human gates), the run enters `planned` and waits; the UI shows the plan before any external-heavy work.
3. On approval / auto-proceed, the planner's `next_jobs` fan out across **priority lanes** so a large scheduled refresh cannot block this user-initiated run (§19.2).
4. Each agent call records a **trace** (prompt version, schema version, source IDs, model, cost, output hash — §19.2 Trace retention) and respects **cancellation tokens** between expensive steps.
5. Terminal result: a `research_run` in `completed_draft` with a `dossier_patch` and `verifier_report`, routed to the review queue.

**Response**

```jsonc
{
  "ok": true,
  "data": {
    "run_id": "uuid",
    "state": "planned",          // or "running" if auto-proceeded
    "plan": { "queries": [...], "adapter_calls": [...], "stop_conditions": [...],
              "estimated_cost_usd": 1.20, "source_tiers": [0,1,2] },
    "budgets_effective": { "max_sources": 20, "max_cost_usd": 5.0, "...": "..." },
    "jobs": [{ "id": "...", "type": "research_plan", "lane": "user", "state": "queued" }],
    "trace_id": "..."
  },
  "meta": { "request_id": "..." }
}
```

---

### 3.4 `GET /dossiers/{id}` — Dossier with evidence and verifier report

| Field | Value |
|---|---|
| **Purpose** | Read a versioned dossier as a *view over claims* (§2 "A dossier is a formatted view over claims; it is not the source of truth"), with evidence table, per-field confidence/source-count/`last_checked_at`/`stale_after`, NA reasons, and the verifier report (PR-003, PR-009; §8/§19.1). |
| **Auth/RBAC** | `dossier:read`. |
| **Side effects** | None (read). |

Query params: `version` (default = latest approved, else latest draft), `include=verifier_report,evidence,diff`.

**Response**

```jsonc
{
  "ok": true,
  "data": {
    "id": "uuid", "game_id": "uuid", "version": 3,
    "status": "verified",                     // §19 dossier states: draft|verified|approved|superseded (the §8 skeleton's "archived" was reconciled to §19's "superseded")
    "dossier_json": { /* every field present; unknowns are NA + reason (PR-003) */ },
    "fields": [
      { "path": "release.date", "kind": "fact", "value": "2024-08-20",
        "confidence": "confirmed", "source_count": 2, "verifier_status": "supported", // §2 scale; 2 sources + supported -> confirmed
        "claim_ids": ["..."], "last_checked_at": "...", "stale_after": "..." },
      { "path": "design.player_fantasy", "kind": "interpretation", "value": "...",
        "confidence": "likely", "labeled_inferred": true, "source_count": 1 }, // interpretation capped at very_likely w/o first-party corroboration (06-dossier-spec)
      { "path": "market.current_players", "kind": "fact", "value": null,
        "na_reason": "NA_RATE_LIMITED", "verifier_status": "stale" }
    ],
    "evidence_table": [{ "claim_id": "...", "source_item_id": "...",
                         "relationship": "supports", "quote_or_pointer": "..." }],
    "verifier_report": { "blockers": [...], "findings": [...], "suggested_patches": [...] },
    "open_questions": ["..."],
    "generated_at": "...", "approved_at": null
  },
  "meta": { "request_id": "..." }
}
```

`kind` separates **facts vs interpretations vs predictions vs internal claims** (NON-NEGOTIABLE). Interpretations carry `labeled_inferred:true`.

---

### 3.5 `POST /dossiers/{id}/approve` — Approve dossier / version / fields

| Field | Value |
|---|---|
| **Purpose** | Promote a draft/verified dossier (or specific fields) to **canonical** studio truth (PR-009; §19.1 human-approval contract; §19 `dossier approved` "Version locked; future changes become proposed patches"). This is a canonical write path the API owns. |
| **Auth/RBAC** | `dossier:approve`. |
| **Side effects** | `R` (insert new approved `game_dossiers` version; mark prior `superseded`; promote referenced `claim_proposals` → `claims`), `A` (approval record: user, timestamp, version, diff, rationale). |

**Request**

```ts
type ApproveDossierRequest = {
  version: number;                         // version under review
  scope: "whole_version" | "fields";
  field_paths?: string[];                  // required when scope="fields"
  rationale?: string;
  override_verifier_blockers?: {           // §19.2 overrides are audited
    finding_ids: string[]; reason: string; // explicit reason required
  };
};
```

**Behavior**

1. Refuse if the verifier report has open **blockers** unless `override_verifier_blockers` provides explicit `finding_ids` + `reason` (the verifier is rewarded for blocking false confidence — NON-NEGOTIABLE; override is logged as an audited exception, §15 Audit "overrides").
2. For `scope:"fields"`, promote only the named field claims; the dossier version status remains `verified` for the rest.
3. For `whole_version`, write a new `game_dossiers` row with `status:'approved'`, `approved_at=now`, mark the previous approved version `superseded` (UNIQUE(game_id, version) — §11 DDL).
4. Write an immutable approval/audit record with the full diff and rationale.

**Response**

```jsonc
{ "ok": true,
  "data": { "id": "uuid", "version": 3, "status": "approved",
            "approved_at": "...", "superseded_version": 2,
            "promoted_claims": ["..."], "overrides_recorded": [] },
  "meta": { "request_id": "...", "audit_id": "..." } }
```

---

### 3.6 `POST /claims/{id}/review` — Approve / reject / mark NA / request source

| Field | Value |
|---|---|
| **Purpose** | Human disposition of a single claim — the granular canonical-write path that feeds the verifier queue and dossiers (PR-004; §19 claim states `proposed/supported/contradicted/stale/rejected`; §19.1 verifier + approval contracts). |
| **Auth/RBAC** | `claim:review`. |
| **Side effects** | `R` (`claims` / `claim_proposals` transition; optionally a refresh `J` for `request_source`/`refresh`), `A`. |

**Request**

```ts
type ReviewClaimRequest = {
  action: "approve" | "reject" | "mark_na" | "request_source" | "refresh";
  na_reason?: NaReason;          // required when action="mark_na"
  reason?: string;               // required for "reject" (kept to prevent re-proposal loops)
  source_query?: string;         // hint for "request_source"
};
```

**Behavior per action**

| Action | Effect |
|---|---|
| `approve` | Promote proposal → canonical `claims` row (`verifier_status='supported'`); requires adequate evidence or it is refused with a verifier-style reason. |
| `reject` | Mark `rejected`, store `reason`; **prevents re-proposal loops unless new evidence exists** (§19). |
| `mark_na` | Set `na_reason`, value null; valid per §2 ("NA is valid; blank fields are defects"). |
| `request_source` | Enqueue a bounded source-expansion job for this claim (lane = `verifier-blocking`). |
| `refresh` | Enqueue refresh agent on the stale claim; refresh **creates a new observation, never erases old evidence** (§19.1 Refresh). |

**Response:** updated claim with `verifier_status`, `na_reason`, `first_seen_at`, `last_verified_at`, `stale_after`, and any enqueued `jobs[]`.

---

### 3.7 `GET /verifier-queue` — List unresolved findings

| Field | Value |
|---|---|
| **Purpose** | The quality-control queue of **unsupported, contradicted, stale, policy-risk, and human-review-needed** items (PR-004; §13 Verifier Queue screen; §19.1 verifier pass). |
| **Auth/RBAC** | `verifier:read`. |
| **Side effects** | None (read). |

Query params: `status` (`unsupported|contradicted|stale|policy_risk|needs_review`, repeatable), `entity_id`, `dossier_id`, `project_id`, `sort` (`severity|stale_after|first_seen_at`), `cursor`, `limit` (default 50).

**Response**

```jsonc
{
  "ok": true,
  "data": {
    "items": [
      { "finding_id": "uuid", "kind": "stale", "severity": "high",
        "subject": { "type": "claim", "id": "...", "claim_text": "Current players ..." },
        "dossier_id": "...", "entity_id": "...",
        "blocker": true,
        "recommended_actions": ["resolve","request_source","mark_na","refresh","merge_duplicate","override_with_reason"],
        "recommended_sources": [{ "tier": 1, "url_hint": "..." }],
        "last_checked_at": "...", "stale_after": "..." }
    ],
    "next_cursor": "..."
  },
  "meta": { "request_id": "..." }
}
```

The `recommended_actions` enumerate exactly the §13 Verifier Queue primary actions (resolve, request source, mark NA, refresh, merge duplicate, override with reason); the UI invokes them through `POST /claims/{id}/review`, `POST /dossiers/{id}/approve` (override), or entity-merge calls.

---

### 3.8 `POST /projects/{id}/index` — Schedule a local/repo index run

| Field | Value |
|---|---|
| **Purpose** | Schedule a **read-only, hash-based** index of a local engine project (Godot/Unity/Roblox) to populate the Asset & Code libraries (§9; §5 Local project workflow "read-only parser, compute hashes … respect privacy boundary"; §19 `asset/code indexed`/`changed`). |
| **Auth/RBAC** | `index:run` (private studio data is opt-in; §15 Local files). |
| **Side effects** | `J` (Rust file-walk + Python engine-parser jobs), `R` (`index_runs`), `A`. Writes `assets`/`code_blocks` rows only as **indexed metadata + summaries** — never modifies project files. |

**Request**

```ts
type IndexProjectRequest = {
  root_path: string;                 // validated read-only
  engine?: "godot" | "unity" | "roblox" | "auto";
  mode: "full" | "incremental";      // incremental = changed-hash only (§19 asset/code changed)
  ignore_patterns?: string[];        // honored alongside engine defaults (Library/, .import/, etc.)
  data_boundary?: "local_only" | "metadata_only" | "summaries_allowed";
  run_secret_scan?: boolean;         // default true (§15 secret scanning)
};
```

**Behavior**

1. Rust read-only walker enumerates files, computes content hashes, runs the **secret scanner** (any hit produces a finding, not an upload).
2. Python engine parsers (Godot `.tscn/.gd/.tres/.gdshader`; Unity YAML/`.meta` GUIDs/asmdef; Roblox Rojo/Luau require-graph) produce summaries, `public_api`, dependencies, `reuse_notes`.
3. Boundary enforced: under `local_only`/`metadata_only`, **no raw external upload by default** (§15) — summaries stay local; only metadata/summaries are stored.
4. `incremental` mode re-summarizes only changed hashes and refreshes links (§19 `asset/code changed`).

**Response:** `index_run` id + `jobs[]` + counts (`files_seen`, `assets_indexed`, `code_blocks_indexed`, `secret_findings`, `changed_since_last`).

---

### 3.9 `GET /assets` — Search/filter assets

| Field | Value |
|---|---|
| **Purpose** | Search/filter the internal asset catalog with previews, engine compatibility, license, dependencies, tags, reuse notes (§9 Asset metadata; §13 Asset Library screen; §11 `assets` DDL). |
| **Auth/RBAC** | `asset:read`. |
| **Side effects** | None (read). |

Query params: `q` (FT over name/tags/reuse_notes), `engine`, `asset_type`, `license`, `tags` (repeatable, AND), `project_id`, `linked_mechanic`, `has_preview`, `sort` (`relevance|last_indexed_at`), `cursor`, `limit`. Hybrid retrieval = Postgres full-text + pgvector (locked decision; §12). Each result carries `last_indexed_at` (freshness) and provenance (path hash).

**Response item:** `{ id, project_id, engine, asset_type, path_or_uri, content_hash, preview_uri, license, tags, dependencies, reuse_notes, last_indexed_at }` plus `score` and `linked_inspiration_edges[]`.

---

### 3.10 `GET /code-blocks` — Search/filter code blocks

| Field | Value |
|---|---|
| **Purpose** | Search reusable systems/scripts by summary, public API surface, dependencies, tests, linked mechanics (§9 Code metadata; §13 Code Library screen — "search function/class, dependency graph"; §11 `code_blocks` DDL). |
| **Auth/RBAC** | `code:read`. |
| **Side effects** | None (read). |

Query params: `q` (FT over module_name/summary/public_api + semantic over summary), `engine`, `language`, `module_name`, `symbol` (function/class name within `public_api`), `reusable_pattern`, `project_id`, `linked_mechanic`, `tests_present`, `include=dependency_graph`, `cursor`, `limit`.

**Response item:** `{ id, project_id, engine, language, module_name, file_path, summary, public_api, reusable_pattern, dependencies, tests_present, quality_notes, last_indexed_at }`. When `include=dependency_graph`, an adjacency list of `code_blocks` ids is returned (powers the §13 "dependency graph" action). All read-only; "copy reference"/"open in project" are UI actions over this data.

---

### 3.11 `GET /market/signals` — Query sourced market signals

| Field | Value |
|---|---|
| **Purpose** | Query mutable market signals with **source, freshness, and confidence** (PR-007; §4 Market Signal Store; §10 signal classes; §13 — "Signals show source and freshness"). |
| **Auth/RBAC** | `market:read`. Own-game Steamworks/partner analytics (wishlists, UTM) require `analytics:private:read` and are stored separately with access controls (§10). |
| **Side effects** | None (read). |

Query params: `entity_id` / `game_id`, `signal_class` (`identity|attention|store|player|launch|comparable|risk|opportunity` — §10, repeatable), `since`, `include_stale` (default false), `confidence_min`, `comparable_to` (returns comparables with similarity/difference basis), `cursor`, `limit`.

**Response item**

```jsonc
{
  "signal_id": "uuid", "entity_id": "uuid", "signal_class": "player",
  "label": "current_players", "value": 1234, "value_kind": "fact",
  "confidence": "speculative",               // §2 confidence scale; volatile signals fall in the low score band -> speculative (§10)
  "source_item_ids": ["..."], "source_tier": 2, // numeric tier per §2 (tiers 0-5); NOTE: sibling 08-market-intelligence DDL types source_tier as a text-label enum (official/platform/press/community/social/derived) — the two representations should be reconciled.
  "observed_at": "...", "last_checked_at": "...", "stale_after": "...",
  "is_stale": false,
  "na_reason": null,                          // e.g. NA_PERMISSION_REQUIRED for private analytics
  "comparable_basis": { "similar_on": ["camera","loop"], "different_on": ["scale","monetization"] }
}
```

**Guardrail enforced on read:** never present invented sales/revenue; values absent for policy/permission reasons return `value:null` + `na_reason` (e.g. `NA_PERMISSION_REQUIRED` for unauthorized partner analytics). Signals are observations, not prophecy (§10).

---

### 3.12 `POST /settings/providers` — Configure provider adapters and keys

| Field | Value |
|---|---|
| **Purpose** | Configure provider adapters (Claude-first, OpenAI second; PR-008 provider independence), keys, rate limits, and source policies via the secret manager (§13 Admin Settings; §15 Secrets/Adapter policy). |
| **Auth/RBAC** | `admin:providers` (+ `admin:policy` for rate-limit/policy edits). |
| **Side effects** | `K` (key → OS keychain via Rust), `R` (`provider_configs` — non-secret config only), `A` (provider settings + secret rotation are audited; §15 Audit). |

**Request**

```ts
type ConfigureProviderRequest = {
  provider: "claude" | "openai" | string;   // open set behind the adapter interface
  enabled: boolean;
  is_default?: boolean;
  api_key?: string;                           // accepted ONCE, forwarded to keychain, never stored/echoed
  rotate_key?: boolean;                       // rotation event is audited
  endpoint?: string;
  models?: { synthesis?: string; verifier?: string; embeddings?: string };
  rate_limits?: { rpm?: number; tpm?: number; max_cost_usd_day?: number };
  source_policies?: Record<string, unknown>; // per-adapter policy-as-code (§20)
};
```

**Behavior**

1. The API **never** persists the raw `api_key`. It passes the secret to Rust which stores it in the OS keychain and returns a **handle**; `provider_configs` stores only the handle reference + non-secret config.
2. Response **redacts** all secrets (no key material, ever — §15: not in responses).
3. Enabling a provider validates the adapter implements the normalized interface (no agent depends directly on one SDK — PR-008).
4. Rate-limit/policy edits are written as **policy-as-code** consumed by adapters (§20 "treat adapter policy as code") and audited.

**Response**

```jsonc
{ "ok": true,
  "data": { "provider": "claude", "enabled": true, "is_default": true,
            "key_present": true, "key_last_rotated_at": "...",   // booleans/timestamps only
            "models": { "synthesis": "claude-...", "verifier": "claude-..." },
            "rate_limits": { "rpm": 60, "max_cost_usd_day": 25 } },
  "meta": { "request_id": "...", "audit_id": "..." } }
```

---

## 4. TS core ↔ Python worker contract (how the API drives the fleet)

The API never calls a worker directly. The contract is the **job row + the shared schemas** in `packages/shared` (zod + JSON Schema mirrored to Python).

```
POST /sources ──► TS core: insert source_item (R) ──► pg-boss.enqueue('intake_classify', {source_item_id, boundary, lane})
                                                          │
   Python worker (consumer) ◄────────────────────────────┘
     1. read job payload + source_item
     2. run agent (Claude/OpenAI behind adapter), respect budget + cancellation token
     3. write adapter_result JSONB (§20.1 shape) + claim_proposals / dossier_patches (PROPOSALS ONLY)
     4. record trace row (prompt ver, schema ver, source IDs, model, cost, output hash)
     5. pg-boss.complete or .fail(error_category) ──► dead-letter on terminal failure
                                                          │
   TS core ◄── pg-boss completion / state ───────────────┘
     emits Tauri event to UI (job trace, cost, new findings) for the source card / research run view
```

**Job lanes (§19.2 priority lanes), all in pg-boss:** `user` (interactive paste / manual research), `verifier-blocking` (request-source for a blocking finding), `scheduled-refresh`, `bulk-import`. Each job carries an **idempotency key**, **retry policy** (jittered backoff on 429 — §19.2 Rate limits), and a **cancellation token** observed between expensive steps. Terminal failures land in the **dead-letter queue** with payload + adapter + error category + next action (§19.2), surfaced to the user as `failed_terminal` source state with actionable text.

**Shared schemas (the wire types between TS and Python):** `source-item`, `claim`, `dossier`, `adapter-result` (§20.1), `verifier-report`. These live in `packages/shared` as zod schemas, exported as JSON Schema for Python validation, so an agent output that fails schema validation triggers repair/retry (§21) rather than polluting canonical tables.

---

## 5. Endpoint → spec/PR/component traceability

| Endpoint | Spec source | PR | Owning component (§4) | Canonical write? |
|---|---|---|---|---|
| `POST /sources` | §14, §5, §19.1 | PR-001 | Inbox / Source Item Store | Yes (source_item only) |
| `GET /sources/{id}` | §14, §4, §19 | PR-001 | Source Item Store | No |
| `POST /games/{id}/research` | §14, §7, §19, §19.2 | PR-003 | Dossier Builder / orchestrator | No (patch + report) |
| `GET /dossiers/{id}` | §14, §8, §19.1 | PR-003/009 | Dossier Builder | No |
| `POST /dossiers/{id}/approve` | §14, §19.1, §19 | PR-009 | Patch System | **Yes** |
| `POST /claims/{id}/review` | §14, §19, §19.1 | PR-004 | Claim Store / Patch System | **Yes** |
| `GET /verifier-queue` | §14, §13, §19.1 | PR-004 | Evaluation/Verifier | No |
| `POST /projects/{id}/index` | §14, §9, §5 | (library) | Asset/Code Catalog | Yes (indexed metadata) |
| `GET /assets` | §14, §9, §11 | (library) | Asset Catalog | No |
| `GET /code-blocks` | §14, §9, §11 | (library) | Code Catalog | No |
| `GET /market/signals` | §14, §10, §4 | PR-007 | Market Signal Store | No |
| `POST /settings/providers` | §14, §15, §13 | PR-008 | Admin | Yes (config + keychain) |

---

## Open questions / TODO

1. **HTTP exposure timing.** Spec §14 writes REST endpoints but the locked desktop architecture argues for Tauri-IPC-first. Decided IPC-first with verbatim REST verbs so a future HTTP adapter is a thin router. Confirm we never need a localhost HTTP surface in Phase 1 for any out-of-process tool (e.g., a CLI). *(Spec ambiguity: §14 does not state transport.)*
2. **Entity-merge endpoint.** §13 Verifier Queue lists "merge duplicate" and §7 Entity Resolver emits "merge suggestions," but §14's 12-endpoint table has no explicit merge endpoint. Need to decide whether merge is a sub-action of `POST /claims/{id}/review` / a verifier-queue action, or a 13th endpoint (`POST /entities/{id}/merge`). Currently modeled as a verifier-queue recommended action; confirm.
3. **Inspiration-edge approval (PR-006).** §19.1 "Project linkage" and §13 Inspiration Graph ("approve edge / reject edge") require a canonical write path, but §14 lists none. Likely a `POST /inspiration-edges/{id}/review` analogous to claim review — out of the 12 named here. Confirm scope for which doc owns it.
4. **`POST /games/{id}/research` vs source-driven research.** §14 keys research off a *game* id; the §5 ingestion flow also auto-triggers research from a `source_item` (Steam/itch/Roblox page). Need a defined rule for when source intake auto-enqueues a run vs. when a user must call this endpoint, and whether a `source_item` with no resolved game can start a run (it should create/resolve the entity first).
5. **Low-risk auto-acceptance.** §19 (`claim supported`) allows "automatic low-risk acceptance if configured," which is a canonical write *not* triggered by a human endpoint. Define the admin policy shape and where the audit boundary sits, since it bypasses `POST /claims/{id}/review`.
6. **Pagination convention.** Cursor-based pagination assumed for all list endpoints (`GET /verifier-queue`, `/assets`, `/code-blocks`, `/market/signals`); spec is silent. Confirm cursor vs offset and default/limit caps.
7. **Snapshot-refresh semantics.** `POST /sources` `request_new_snapshot:true` overrides idempotency (§19.2). Confirm whether a new snapshot creates a new `source_item` row (new immutable ID) or appends a snapshot to the existing item — affects evidence provenance and the §19 source graph.
8. **Budget clamping authority.** `POST /games/{id}/research` lets the caller pass budgets that the API clamps to admin maxima. Where are admin maxima stored and edited — implied under `POST /settings/providers` `rate_limits`/policy, but §14 has no `/settings/budgets`. Confirm.
