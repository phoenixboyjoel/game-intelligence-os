# Universal Ingestion & System State Machines

> "Source item created immediately; failures are visible states, not lost work."

## Source

Derived verbatim from the spec **"Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1"**:

- **§5 Universal Ingestion Workflows** — page 7 (intake state machine; the seven per-input workflows).
- **§19 Detailed System States and Workflows** — page 30, page 31 (object state tables: `source_item`, `research_run`, `claim`, `dossier`, `asset/code`, with required UI behavior).
- **§19.1 End-to-End Workflow Contracts** — page 31 (the ten workflow rows: contract / artifacts / non-negotiable rule).
- **§19.2 Job Queue, Budgets, and Backpressure** — pages 31–32 (referenced for cancellation/idempotency/dead-letter touchpoints that ingestion must honor; full treatment lives in the job-queue doc).
- Supporting context: §1 Principles + §1.1 Product Requirements (page 3), §2 Correctness Model — confidence/NA/tier tables (page 4), §4 Component Specification — Inbox & Source Item Store (page 6), §6 Adapters & Platform Constraints (pages 8–11), §11 Data Model SQL (pages 19–20), §13 UI Spec — Inbox/Evidence Library trust UI (page 22), §20 Adapter Field Maps (pages 33+).

**Requirement IDs served:** **PR-001** (universal intake → a `source_item` exists immediately), **PR-002** (entity resolution / ambiguity-as-state), **PR-008** (provider abstraction — adapters return typed results, no agent binds to one SDK), **PR-009** (revision history — runs/claims/dossiers versioned). Indirectly supports **PR-003**, **PR-004**, **PR-005** by defining the states those workflows transition through.

This document is the build-ready contract for the **first trust boundary**. It does not specify adapter internals (see the adapter doc) or the verifier/agent prompts (see the agent doc); it specifies the **state machine that surrounds every model call** — which the spec calls the most important implementation detail (§19, page 30).

---

## 1. First principles for ingestion

The spec is explicit (§5, page 7): *"Ingestion is the first trust boundary. It captures what the user provided, normalizes it without losing the original, and schedules the smallest safe processing chain. The source item is created immediately. Downstream failures become visible states, not lost work. Every workflow should produce a source card that explains what succeeded, what failed, and what the next action is."*

These rules are non-negotiable and bind every section below:

| # | Rule | Spec anchor |
|---|------|-------------|
| I-1 | **Create the `source_item` before validation.** A row with an immutable ID exists the instant the user submits. | §19.1 URL capture: *"System stores source_item before validation"*; §4 Inbox: *"never waits for research before preserving the input"*; PR-001. |
| I-2 | **Never reject at paste time** unless the input is empty or unsafe to store. | §19.1 URL capture non-negotiable rule. |
| I-3 | **Schedule the smallest safe processing chain** — the minimum jobs the input warrants, respecting policy and budget. | §5 intro. |
| I-4 | **Failures are visible states, not lost work.** Every terminal/transient failure keeps the source card. | §5 intro; §19 `failed_retryable`/`failed_terminal`; §18 DoD "Source ledger". |
| I-5 | **Every state renders a source card** explaining what succeeded, what failed, and the next action. | §5 intro; §13 Inbox "Failure/empty state". |
| I-6 | **Idempotency:** resubmitting the same URL finds the existing source unless the user explicitly asks for a new snapshot. | §19.2 Idempotency. |
| I-7 | **Observations are separated from inferences;** facts cite sources, interpretations are labeled, unknowns become NA-with-reason. | §1, §2; Extractor guardrail (§7). |
| I-8 | **Private studio data is read-only and opt-in to upload.** Local indexing never modifies project files. | §1; PR-005; §15 Data boundaries. |

**Implementation choice (beyond spec):** the immutable ID is a UUID v7 (time-ordered) so the Inbox can sort by capture order without a separate sequence column; the spec only requires "an immutable ID" (§19 `source_item created`).

---

## 2. Universal intake state machine

### 2.1 The canonical chain (verbatim from §5, page 7)

```
submitted -> normalized -> fetch_queued
  -> fetched | fetch_failed | permission_required | blocked_by_policy | rate_limited
  -> extraction_queued -> extracted | partial_extraction | extraction_failed
  -> entity_resolution_queued -> resolved | ambiguous | unresolved
  -> research_queued -> research_complete | research_partial | research_failed
  -> dossier_draft_created -> verifier_queued
  -> ready_for_review | needs_review | rejected
  -> human_approved | human_rejected | archived
```

The §5 chain (the **pipeline-phase machine**) and the §19 object-state tables (page 30–31) describe the same lifecycle at two granularities. §5 names the *phases a submission passes through*; §19 names the *persisted state of each object*. They must be reconciled in one enum per object. Section 3 below is the authoritative reconciliation; the table here maps the §5 phase vocabulary onto the persisted `source_item.status`.

### 2.2 §5 phase → persisted `source_item` state crosswalk

| §5 phase token | Persisted `source_item.status` (§19) | Notes |
|----------------|--------------------------------------|-------|
| `submitted` | `created` | Immutable ID assigned. |
| `normalized` | `created` (sub-step) | URL canonicalized, platform classified; still `created` until adapters chosen. |
| `fetch_queued` | `queued` | Adapters selected, extraction jobs enqueued. |
| `fetched` | `fetching` → `extracted` | `fetching` is the active-collector state; payloads land then extraction runs. |
| `fetch_failed` | `failed_retryable` or `failed_terminal` | Transient → retryable; gone/malformed → terminal. |
| `permission_required` | `blocked_auth` | Needs auth / OAuth scope / owner access / user approval. |
| `blocked_by_policy` | `blocked_policy` | Collection path violates a configured policy/platform boundary. |
| `rate_limited` | `failed_retryable` (`na_reason = NA_RATE_LIMITED`) | 429 → jittered backoff; remains retryable. |
| `extraction_queued` → `extracted` | `extracted` | Text/metadata/media/links/visible claims extracted. |
| `partial_extraction` | `extracted` (`partial = true`) | Some artifacts extracted; gaps marked NA. |
| `extraction_failed` | `failed_retryable` / `failed_terminal` | Parser/OCR failure; classify by transience. |
| `entity_resolution_*`, `resolved`/`ambiguous`/`unresolved` | `linked` (+ entity-resolution record) | Resolution is the Entity Resolver agent's output; `ambiguous` is a first-class state (PR-002, §19.1). |
| `research_*` | tracked on `research_run`, not `source_item` | A source_item can be `linked` while its `research_run` is `running`. |
| `dossier_draft_created` … `archived` | tracked on `dossier` | Dossier lifecycle (§3.4). |

**Reconciliation decision:** `source_item.status` uses the **§19 vocabulary** (`created, queued, fetching, extracted, blocked_auth, blocked_policy, failed_retryable, failed_terminal, linked`) because §19 is the table the spec marks "Required UI behavior" against. The §5 finer tokens (`normalized`, `partial_extraction`, `ambiguous`, `rate_limited`) are preserved as **sub-fields** (`normalized_at`, `partial`, `resolution_state`, `na_reason`) so no §5 distinction is silently dropped (honoring the source-of-truth mandate).

### 2.3 State diagram (source_item)

```
                         ┌─────────────┐
        submit ─────────▶│   created   │  (immutable ID, card shown instantly)  [I-1, I-2]
                         └──────┬──────┘
                normalize + classify + choose adapters
                                │
                         ┌──────▼──────┐
                         │   queued    │  (adapters known, jobs enqueued)
                         └──────┬──────┘
                                │ collector picks up
                         ┌──────▼──────┐
                  ┌──────│  fetching   │──────┐  (live job trace + cost/quota warning)
                  │      └──────┬──────┘      │
        transient │            │ payload      │ auth/policy
        / 429      │            │ landed       │
            ┌──────▼──────┐  ┌──▼────────┐  ┌─▼──────────────┐   ┌──────────────┐
            │failed_      │  │ extracted │  │ blocked_auth   │   │blocked_policy│
            │retryable    │  └──┬────────┘  └────────────────┘   └──────────────┘
            └──────┬──────┘     │ entity resolution           (offer permitted
        retry ◀────┘            │                              alternative: meta-
            │ exhausted /        │                             data-only / note)
            │ gone               ▼
     ┌──────▼──────┐      ┌────────────┐
     │failed_      │      │   linked   │  resolution_state ∈ {resolved, ambiguous, unresolved}
     │terminal     │      └────────────┘  (source graph + dependent claims)
     └─────────────┘
```

**Every leaf keeps the source card.** `failed_retryable` shows a retry button + backoff time + last error; `failed_terminal` marks "unavailable" but allows manual notes; `blocked_auth` explains the exact missing permission; `blocked_policy` offers permitted alternatives (§19, page 30).

### 2.4 `source_item.status` transition table

| From | Event | To | Guard / side-effect | UI requirement (§19) |
|------|-------|----|--------------------|-----------------------|
| — | `submit` | `created` | Persist row + UUID + `submitted_at`; compute `content_hash` after first fetch. Reject only if empty/unsafe (I-2). | Card instantly; allow tag, privacy boundary, cancel, priority change. |
| `created` | `normalized` | `queued` | Canonicalize URL, classify platform/source_type, intake classifier picks adapters, enqueue jobs. | Show expected adapters, queue position, permission requirements. |
| `created` | `dup_detected` | (re-point to existing) | Idempotency: same canonical URL+hash → return existing source unless `force_new_snapshot` (I-6). | Show "existing source" with link. |
| `queued` | `collector_start` | `fetching` | Acquire rate-limit token; check budget. | Live job trace + quota/cost warning for expensive APIs. |
| `fetching` | `payload_ok` | `extracted` | Store `raw_json_uri`, `snapshot_uri`, media URIs; run extraction. `partial=true` if gaps. | Extracted artifacts **side-by-side with raw snapshot**. |
| `fetching` | `auth_needed` | `blocked_auth` | Set `access_status`, `na_reason ∈ {NA_PERMISSION_REQUIRED, NA_USER_PRIVATE}`. **Preserve original source.** | Explain exact missing permission. |
| `fetching` | `policy_block` | `blocked_policy` | `na_reason = NA_BLOCKED_BY_TERMS`; record `policy_notes`. | Offer permitted alternative (metadata-only / manual note). |
| `fetching` | `transient_err` / `429` | `failed_retryable` | Record `last_error`, `retry_after` (jittered backoff); `na_reason = NA_RATE_LIMITED` for 429. | Retry button + backoff time + last error; **do not delete**. |
| `fetching` | `terminal_err` | `failed_terminal` | URL gone/malformed/unsupported. | Keep card; mark unavailable; allow manual notes. |
| `failed_retryable` | `retry` | `queued` | Honor backoff; increment attempt; respect max retries → `failed_terminal`. | Show attempt count. |
| `extracted` | `resolve` | `linked` | Entity Resolver links to entities/claims/dossiers/projects; sets `resolution_state`. **Prefer ambiguity over wrong merge** (PR-002). | Show source graph + all dependent claims. |
| any | `cancel` | (frozen) | Observe cancellation token between expensive steps (§19.2); state stays, jobs stop. | Source remains; show "cancelled". |
| any non-terminal | `archive` | `archived`* | Manual hide; keep for audit. | Read-only. |

\* `archived` lives at the **submission/dossier** level in §5; for a bare `source_item` it is an Inbox visibility flag (`archived_at`), not a deletion — failures and originals are never lost (I-4).

---

## 3. §19 object state tables (authoritative)

The spec (§19, pages 30–31) defines five object lifecycles with **required UI behavior**. These are reproduced exactly, then encoded as TypeScript enums + a Postgres `CHECK`-friendly mapping. The "Required UI behavior" column is a hard acceptance criterion, not a suggestion.

### 3.1 `source_item`

| State | Meaning (verbatim) | Required UI behavior (verbatim) |
|-------|--------------------|---------------------------------|
| `created` | A raw URL/file/note/screenshot has been captured and assigned an immutable ID. | Show card instantly; allow tagging, privacy boundary, cancel, and priority change. |
| `queued` | The system has selected adapters and queued extraction jobs. | Show expected adapters, queue position, and permission requirements. |
| `fetching` | One or more collectors are retrieving metadata, HTML, API payloads, thumbnails, transcript references, screenshots, or local file metadata. | Show live job trace and quota/cost warning for expensive APIs. |
| `extracted` | Text, metadata, media references, links, and visible claims have been extracted. | Show extracted artifacts side-by-side with raw snapshot. |
| `blocked_auth` | The source requires authorization, unavailable API access, private data permission, or user approval. | Explain exact missing permission; preserve original source. |
| `blocked_policy` | The requested collection path would violate a configured policy or platform boundary. | Offer permitted alternatives, such as metadata-only or manual note. |
| `failed_retryable` | Network, rate-limit, timeout, parser, or transient service failure. | Show retry button, backoff time, and last error without deleting source. |
| `failed_terminal` | The URL is gone, malformed, unsupported, or permanently unavailable. | Keep source card; mark as unavailable; allow manual notes. |
| `linked` | The source is linked to one or more entities, claims, dossiers, or projects. | Show source graph and all dependent claims. |

### 3.2 `research_run`

| State | Meaning (verbatim) | Required UI behavior (verbatim) |
|-------|--------------------|---------------------------------|
| `planned` | A planner has proposed scope, source tiers, budgets, and stopping rules. | Show plan before expensive or external-heavy work. |
| `running` | Agents are executing adapter calls and synthesis tasks. | Show steps, costs, sources found, and uncertainty count. |
| `paused` | Run stopped due to budget, auth, rate limit, or human review need. | Allow resume with changed budget or permission. |
| `completed_draft` | A dossier patch and verifier report exist, but nothing canonical has changed. | Route to review queue. |
| `abandoned` | Run was superseded or manually cancelled. | Keep trace for audit; do not affect canonical truth. |

### 3.3 `claim`

| State | Meaning (verbatim) | Required UI behavior (verbatim) |
|-------|--------------------|---------------------------------|
| `proposed` | An agent extracted or inferred a claim. | Needs source IDs, confidence, and verifier status. |
| `supported` | Verifier found adequate evidence. | Eligible for human approval or automatic low-risk acceptance if configured. |
| `contradicted` | Sources conflict or an existing canonical claim disagrees. | Route to contradiction view; never silently overwrite. |
| `stale` | Claim exceeded freshness window. | Show stale badge and schedule refresh. |
| `rejected` | Human or verifier rejected the claim. | Keep rejection reason; prevent re-proposal loops unless new evidence exists. |

> `claim.confidence` is an orthogonal label (§2, page 4): `confirmed` (0.90–1.00) · `very_likely` (0.75–0.89) · `likely` (0.60–0.74) · `speculative` (0.30–0.59) · `unsupported` (0.01–0.29) · `contradicted` (0.00) · `NA` (not scored). A claim in `supported` state may still carry `likely` confidence; state ≠ confidence. NA reason codes: `NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE`.

### 3.4 `dossier`

| State | Meaning (verbatim) | Required UI behavior (verbatim) |
|-------|--------------------|---------------------------------|
| `draft` | Complete template exists but is not approved. | Editable with source drawers and verifier findings. |
| `verified` | Verifier found no blocking issues. | Human can approve field-level or whole-version. |
| `approved` | Studio canonical version. | Version locked; future changes become proposed patches. |
| `superseded` | A newer approved version exists. | Read-only history. |

> Maps to §8 dossier JSON `status: "draft | verified | approved | archived"` (page 16). The §19 lifecycle adds `superseded`; treat §8 `archived` as the user-initiated retirement of a `superseded`/old version. PR-009: every version is row-versioned in `game_dossiers(game_id, version)` and field diffs are inspectable.

### 3.5 `asset` / `code` (internal library objects)

| State | Meaning (verbatim) | Required UI behavior (verbatim) |
|-------|--------------------|---------------------------------|
| `indexed` | Local metadata and summaries are stored. | Show provenance, path hash, license, dependencies, privacy boundary. |
| `changed` | Hash or metadata differs from last index. | Schedule re-summarization, dependency update, and link refresh. |

> Read-only, hash-based (§9, page 17; PR-005 acceptance: *"No project file changes after scan."*). `changed` is detected by comparing `content_hash` to `last_indexed_at` snapshot.

### 3.6 Encoded enums (TypeScript — `packages/shared`)

```ts
// packages/shared/src/states.ts — single source of truth for object states (§19).
// Mirrored to JSON Schema for the Python worker fleet.

export const SOURCE_ITEM_STATES = [
  "created", "queued", "fetching", "extracted",
  "blocked_auth", "blocked_policy",
  "failed_retryable", "failed_terminal", "linked",
] as const;
export type SourceItemState = (typeof SOURCE_ITEM_STATES)[number];

export const RESEARCH_RUN_STATES = [
  "planned", "running", "paused", "completed_draft", "abandoned",
] as const;
export type ResearchRunState = (typeof RESEARCH_RUN_STATES)[number];

export const CLAIM_STATES = [
  "proposed", "supported", "contradicted", "stale", "rejected",
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

// state ≠ confidence; confidence is the §2 label band.
export const CONFIDENCE_LABELS = [
  "confirmed", "very_likely", "likely",
  "speculative", "unsupported", "contradicted", "NA",
] as const;
export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number];

export const NA_REASONS = [
  "NA_UNKNOWN", "NA_NOT_APPLICABLE", "NA_PERMISSION_REQUIRED",
  "NA_RATE_LIMITED", "NA_BLOCKED_BY_TERMS", "NA_SOURCE_CONFLICT",
  "NA_USER_PRIVATE",
] as const;
export type NaReason = (typeof NA_REASONS)[number];

export const DOSSIER_STATES = [
  "draft", "verified", "approved", "superseded", "archived",
] as const;
export type DossierState = (typeof DOSSIER_STATES)[number];

export const LIBRARY_OBJECT_STATES = ["indexed", "changed"] as const;
export type LibraryObjectState = (typeof LIBRARY_OBJECT_STATES)[number];

// resolution sub-state on a linked source_item (§5 resolved|ambiguous|unresolved)
export const RESOLUTION_STATES = ["resolved", "ambiguous", "unresolved"] as const;
export type ResolutionState = (typeof RESOLUTION_STATES)[number];
```

```sql
-- packages/db migration: enforce §19 states at the DB boundary.
-- (source_items / claims / game_dossiers / assets / code_blocks DDL is in the data-model doc;
--  these are the CHECK constraints ingestion adds.)
ALTER TABLE source_items
  ADD COLUMN status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','queued','fetching','extracted',
                      'blocked_auth','blocked_policy',
                      'failed_retryable','failed_terminal','linked')),
  ADD COLUMN resolution_state TEXT
    CHECK (resolution_state IN ('resolved','ambiguous','unresolved')),
  ADD COLUMN partial BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN na_reason TEXT
    CHECK (na_reason IN ('NA_UNKNOWN','NA_NOT_APPLICABLE','NA_PERMISSION_REQUIRED',
                         'NA_RATE_LIMITED','NA_BLOCKED_BY_TERMS','NA_SOURCE_CONFLICT',
                         'NA_USER_PRIVATE')),
  ADD COLUMN last_error JSONB,        -- {category, message, retry_after, adapter}
  ADD COLUMN privacy_mode TEXT NOT NULL DEFAULT 'local_only'
    CHECK (privacy_mode IN ('local_only','metadata_only','summaries_allowed',
                            'external_model_allowed','full_upload_allowed'));

CREATE TABLE research_runs (
  id UUID PRIMARY KEY,
  game_id UUID,
  source_item_id UUID REFERENCES source_items(id),
  state TEXT NOT NULL DEFAULT 'planned'
    CHECK (state IN ('planned','running','paused','completed_draft','abandoned')),
  plan_json JSONB,            -- scope, source tiers, budgets, stopping rules (§19 planned)
  budget_json JSONB,          -- max sources/tokens/api calls/pages/wall time/cost (§19.2)
  cost_so_far NUMERIC DEFAULT 0,
  uncertainty_count INT DEFAULT 0,
  idempotency_key TEXT,       -- §19.2: prevents duplicate research
  trace_uri TEXT,             -- retained even when abandoned (§19 abandoned)
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
```

**Implementation choice (beyond spec):** `privacy_mode` on `source_items` is lifted from §15's per-source data-boundary enum (`local_only … full_upload_allowed`, page 26) and surfaced at ingestion time so the Inbox can set the boundary on the very first card (the spec mentions "privacy mode" in the Inbox UI, §13 page 22, but does not enumerate it on `source_items` — this binds the two).

---

## 4. Per-input workflows (§5, page 7)

The spec defines seven inputs. Each one **still creates a `source_item` first** (I-1), then runs its own normalization/fetch/extract chain. The table below is the §5 "Input → Workflow" matrix, expanded into the concrete adapter, captured fields (from §6/§20), and the failure states that route to the §3.1 machine.

| Input | §5 workflow (verbatim intent) | Primary adapter(s) | Key captured fields | Failure states → source_item state |
|-------|-------------------------------|--------------------|---------------------|------------------------------------|
| **URL** | Classify platform, preserve original URL, canonicalize, choose adapter, fetch metadata/snapshot, extract text/media/IDs, resolve entities. | Generic web/article; or platform adapter after classification. | `url, title, author, publish date, extracted text, html snapshot, screenshot`, outgoing links. | paywall/robots → `blocked_policy`; dynamic-site/invalid-HTML → `failed_retryable`/`failed_terminal`. |
| **Screenshot** | Store image, hash, thumbnail, visible text, visual observations, speculative inferences, possible game/entity matches. | Vision extractor (provider adapter) + image store. | `file hash, dimensions, visible text, UI/art/camera observations, uncertainty`, candidate entities. | OCR error → `failed_retryable`; unsupported/malicious file → `failed_terminal`. |
| **YouTube video** | Collect metadata/statistics; **do not assume captions**; request authorized transcript or user transcript when needed. | YouTube Data API adapter. | `video_id, channel_id, title, description, published_at, duration, thumbnails, statistics`, caption availability. | quota → `failed_retryable` (`NA_RATE_LIMITED`); unauthorized captions → `blocked_auth` (`NA_PERMISSION_REQUIRED`); deleted/private/region → `failed_terminal`. |
| **X post** | Collect post/user/media/metrics per access tier and policy; **treat engagement as volatile**. | X/Twitter API adapter. | `post_id, author_id, created_at, text, media, metrics, expansions`, context annotations. | 429 → `failed_retryable`; tier missing → `blocked_auth`; deleted/private → `failed_terminal`; policy → `blocked_policy`. |
| **Steam / itch / Roblox page** | Resolve game identity and store page metadata; **trigger dossier path when enough context exists**. | Steam public, itch.io, Roblox public/cloud adapters → IGDB for resolution. | Steam: `app_id, store_url, tags, reviews, current_players`. itch: `game_id, creator, url, title, tags, price/status, media`. Roblox: `universe_id, place_id, creator, …`. | invalid id / private universe → `failed_terminal`/`blocked_auth`; stale public metrics flagged via `stale_after`. |
| **Local project** | Detect engine, run **read-only** parser, compute hashes, summarize assets/code, **respect privacy boundary**. | Godot/Unity/Roblox local indexer (Rust walker + Python parser, per locked stack; spec says only "read-only parser"). | Godot: `project.godot, .tscn, .tres, .gd, .gdshader`. Unity: `Assets, Packages/manifest.json, ProjectSettings, .meta, .unity, .prefab, .cs`. Roblox: Rojo files, Luau, module graph. | parse error / case mismatch → `failed_retryable`; **secret in file → secret-scanner halt + `blocked_policy`**. Library/generated artifacts ignored. |
| **Manual note** | Store as user annotation; **do not treat as verified fact without sources**. | None (direct store). | `raw_text`, tags, `privacy_mode`. Enters as a Tier-0 input but claims stay `proposed`/`unsupported` until sourced. | n/a — note cannot "fail"; it lands `created` → `linked`. |

### 4.1 Worked sequences (the three highest-value paths)

**URL capture (the §19.1 reference path):**

```
1. POST /sources {original_url, privacy_mode}      → source_item.created     [I-1, store BEFORE validate]
2. normalize: canonical_url, content_hash; idempotency check                 [I-6]
3. intake classifier: platform, source_type, candidate adapters, next_jobs   [agent: Intake Classifier]
4. enqueue fetch jobs (priority lane = "manual user request")  → queued
5. collector fetches snapshot + metadata (Playwright/Readability if allowed) → fetching
   ├─ paywall/robots-disallowed                  → blocked_policy (offer metadata-only)
   ├─ 5xx/timeout                                 → failed_retryable (backoff)
   └─ ok                                          → extracted (artifacts ∥ raw snapshot)
6. entity resolver maps to canonical game/studio  → linked (resolution_state)
7. if "enough context" (store/game page): open research_run.planned
```

**Screenshot capture:** store image + hash + thumbnail → vision extractor produces **visual observations and OCR-like text only when needed** (§19.1) → candidate game/entity matches as `proposed` claims at `speculative`/`unsupported` confidence. **Non-negotiable: never identify private people; focus on interface, art, mechanics, and text** (§19.1).

**Local project:** Rust read-only file walker enumerates files honoring ignore patterns (`.gdignore`; Unity `Library/`) → content-hash each file → Python engine parser summarizes → assets/code land `indexed`. **The secret scanner runs before any summary leaves the boundary;** a detected secret blocks upload and is never written to a trace (§15; Roblox guardrail "never store secrets in source traces"). No file is modified (PR-005).

---

## 5. §19.1 End-to-End Workflow Contracts (authoritative)

Reproduced exactly from §19.1 (page 31). The **Non-negotiable rule** column is an acceptance gate — a workflow implementation that violates it is a defect, not a tradeoff.

| Workflow | Contract | Artifacts produced | Non-negotiable rule |
|----------|----------|--------------------|---------------------|
| **URL capture** | User pastes a URL. System stores `source_item` **before validation**. Intake classifier determines adapter candidates. | `original_url, submitted_by, privacy_mode, selected adapters, job IDs` | **Never reject at paste time unless it is empty or unsafe to store.** |
| **Screenshot capture** | User uploads or drags image. Vision extraction creates visual observations and OCR-like text **only when needed**. | `image hash, dimensions, visible text, UI/art/camera observations, uncertainty` | **Never identify private people; focus on interface, art, mechanics, and text.** |
| **YouTube research** | System fetches permitted metadata and only uses captions/transcripts through compliant access. | `video ID, channel, title, description, publish date, stats, caption availability, quota notes` | **Do not assume transcript availability for arbitrary public videos** [S11][S12]. |
| **Tweet/X post research** | System uses available API access or manual snapshot rules. | `post ID, author, text, media, public metrics, context, access tier, rate-limit status` | **Respect developer policy, rate limits, and display/retention rules** [S13]–[S16]. |
| **Game entity resolution** | System maps evidence to canonical game/studio/person/mechanic entities. | `aliases, external IDs, confidence, possible duplicates` | **Ambiguity is a first-class state, not a failure.** |
| **Dossier generation** | Composer fills every field using the claim ledger and NA reason codes. | `dossier_json, claim references, source references, confidence, open questions` | **No blank fields. Interpretations must say they are interpretations.** |
| **Verifier pass** | Verifier attacks the dossier for weak citations, contradictions, staleness, and policy issues. | `finding list, blockers, field patches, recommended sources` | **Verifier is rewarded for blocking false confidence.** |
| **Human approval** | User approves field/version after reviewing source drawers. | `approval record, user, timestamp, version, diff, rationale` | **Canonical truth changes only through approval or explicit configured automation.** |
| **Refresh** | Scheduled job re-checks stale mutable data and proposes patches. | `stale claims, refreshed source items, updated confidence, comparison diff` | **Refresh never erases old evidence; it creates a new observation.** |
| **Project linkage** | Approved inspiration connects to internal project pillars, assets, code, and prototypes. | `inspiration edge, source claim IDs, target project, implementation notes` | **Ethical adaptation notes are required for close inspirations.** |

### 5.1 Contract → artifact JSON shapes

These give the workflow artifacts a concrete, build-ready shape (zod in `packages/shared`, mirrored to JSON Schema for Python). Field names track the §19.1 artifact column and §11 SQL.

```ts
// URL capture artifact (§19.1 row 1)
export const UrlCaptureArtifact = z.object({
  source_item_id: z.string().uuid(),
  original_url: z.string(),                 // preserved verbatim, never mutated
  canonical_url: z.string().nullable(),
  submitted_by: z.string(),
  privacy_mode: z.enum(["local_only","metadata_only","summaries_allowed",
                        "external_model_allowed","full_upload_allowed"]),
  selected_adapters: z.array(z.string()),   // classifier output, not yet run
  job_ids: z.array(z.string()),
});

// Screenshot capture artifact (§19.1 row 2)
export const ScreenshotArtifact = z.object({
  source_item_id: z.string().uuid(),
  image_hash: z.string(),
  dimensions: z.tuple([z.number(), z.number()]),
  visible_text: z.string().nullable(),      // OCR-like, only when needed
  observations: z.array(z.object({          // UI / art / camera — NOT people
    kind: z.enum(["ui","art","camera","mechanic","text"]),
    note: z.string(),
  })),
  uncertainty: z.array(z.string()),         // explicit unknowns, not hidden
  candidate_entities: z.array(z.object({ entity_hint: z.string(),
                                         confidence: z.enum(CONFIDENCE_LABELS) })),
});

// Entity resolution artifact (§19.1 row 5) — ambiguity is first-class
export const EntityResolutionArtifact = z.object({
  source_item_id: z.string().uuid(),
  resolution_state: z.enum(["resolved","ambiguous","unresolved"]),
  resolved_entity_id: z.string().uuid().nullable(),
  aliases: z.array(z.string()),
  external_ids: z.record(z.string(), z.string()), // {igdb, steam_appid, ...}
  confidence: z.enum(CONFIDENCE_LABELS),
  possible_duplicates: z.array(z.object({ entity_id: z.string().uuid(),
                                          similarity_basis: z.string() })),
});

// Refresh artifact (§19.1 row 9) — additive, never destructive
export const RefreshArtifact = z.object({
  claim_id: z.string().uuid(),
  prior_observation_id: z.string().uuid(),  // old evidence retained
  new_source_item_id: z.string().uuid(),    // refresh = NEW observation
  updated_confidence: z.enum(CONFIDENCE_LABELS),
  comparison_diff: z.object({ field: z.string(),
                              before: z.unknown(), after: z.unknown() }),
});
```

### 5.2 Cross-cutting backpressure obligations ingestion must honor (§19.2)

§19.2 (pages 31–32) defines **ten** job-system concerns. The full treatment lives in the job-queue doc; the bullets below are the §19.2 touchpoints **most relevant to ingestion**, which apply to every workflow above and are enforced here, not optional. All ten concerns are represented so nothing is silently dropped:

- **Job identity & idempotency** — every fetch/extract job carries a durable ID + `idempotency_key` + source relation. Resubmitting a URL finds the existing source (I-6) and does **not** spawn duplicate research. (§19.2 *Job identity* + *Idempotency*.)
- **Priority lanes** — manual user requests and verifier-blocking fetches use **separate queues** from scheduled refreshes and bulk imports. *"A huge scheduled refresh must not block a user-pasted link."* (pg-boss priority lanes per locked architecture.)
- **Budgets** — each `research_run` carries max sources, max tokens, max API calls, max browser pages, max wall time, and max cost so *"deep research is bounded and resumable rather than uncontrolled"* (§19.2 *Budgets*; stored in `research_runs.budget_json`).
- **Rate limits** — adapters store per-provider/per-endpoint cooldowns; 429 → jittered backoff → `failed_retryable`.
- **Caching** — raw fetches, API payloads, normalized metadata, embeddings, and model drafts are cached by stable keys so re-submitted/re-run ingestion is cost-bounded and reproducible (§19.2 *Caching* — *"reduces cost and makes research reproducible"*). This pairs with idempotency (I-6): a cache hit on a stable fetch key must **not** trigger a duplicate paid fetch.
- **Dead-letter queue** — `failed_terminal` items are retained with payload, adapter, error category, and next action. *"Failures become product feedback, not lost work."* (= I-4 at the queue level.)
- **Human gates** — external upload of private local files, high-cost runs, and policy-sensitive actions can require confirmation before the job proceeds.
- **Cancellation** — jobs observe cancellation tokens **between expensive steps**; cancelling never corrupts state (the source card and partial artifacts survive).
- **Trace retention** — each agent call stores prompt version, schema version, source IDs, model, cost, output hash (enables PR-009 regression + audit).

---

## 6. Acceptance checklist (ingestion slice)

Derived from §18 Definition of Done (page 29) + the §19.1 non-negotiable rules. A reviewer signs ingestion off only when all pass.

- [ ] A `source_item` row with an immutable ID exists **before any validation** for every input type (PR-001, I-1).
- [ ] Empty/unsafe input is the **only** paste-time rejection; everything else lands a card (I-2).
- [ ] Every failure leaf (`blocked_auth`, `blocked_policy`, `failed_retryable`, `failed_terminal`) keeps the source card and renders the §19 required UI (I-4, I-5).
- [ ] Resubmitting the same URL returns the existing source unless `force_new_snapshot` (idempotency, I-6).
- [ ] Screenshot workflow never produces a person-identification claim; observations are UI/art/mechanics/text only.
- [ ] YouTube/X workflows mark captions/transcripts and missing tiers as `NA_PERMISSION_REQUIRED`/`blocked_auth` rather than fabricating content.
- [ ] Entity resolution can land `ambiguous` and the UI treats it as a state, not an error (PR-002).
- [ ] Local index runs read-only; a post-scan hash comparison proves no project file changed (PR-005); secret scanner halts on detected secrets and writes nothing to traces.
- [ ] Refresh creates a **new** observation and the prior observation is still queryable (no overwrite).
- [ ] No adapter result is consumed by an agent bound to a single SDK; all flow through the provider/adapter typed result (PR-008).

---

## Open questions / TODO

1. **`source_item` vs submission scope of `archived`/`human_approved`.** §5's tail (`ready_for_review … human_approved | human_rejected | archived`) clearly targets the *dossier/research* layer, but the tokens read as if they belong to the same chain as the early `source_item` states. This doc routes them to `research_run`/`dossier`; confirm with the data-model + agent docs that `source_item` itself never carries `human_approved`. **Spec ambiguity.**
2. **"Enough context exists" threshold (Steam/itch/Roblox → dossier path).** §5 says "trigger dossier path when enough context exists" but never defines the predicate. Proposed: ≥1 resolved canonical game entity + ≥1 Tier-0/Tier-1 source. Needs product confirmation. **Spec ambiguity.**
3. **`partial_extraction` representation.** §5 names `partial_extraction` as a distinct phase; §19 has no `partial` `source_item` state. This doc encodes it as `extracted` + `partial=true`. Confirm the Inbox renders a "partial" badge distinctly so the §5 distinction is not lost in the UI.
4. **`rate_limited` as state vs reason.** §5 lists `rate_limited` as a fetch-phase outcome peer to `fetch_failed`; §19 folds rate limits into `failed_retryable`. We preserve it via `na_reason = NA_RATE_LIMITED`. Verify the Verifier Queue / Inbox filters can target rate-limited items specifically (the §13 Inbox filters list "policy risk" and "freshness" but not rate-limit explicitly).
5. **Automatic low-risk claim acceptance.** §19 `claim supported` allows "automatic low-risk acceptance **if configured**." The configuration surface, the definition of "low-risk," and whether it is on by default are unspecified — must be settled in the agent/verifier doc and Admin Settings, since auto-acceptance bypasses the "humans approve canonical truth" principle.
6. **Manual-note privacy default.** A manual note is Tier-0 internal; should its default `privacy_mode` be `local_only` (safest) or `summaries_allowed` (so the design agents can read it)? Not stated in §5/§19. Defaulting to `local_only` pending decision.
7. **Screenshot "only when needed" OCR trigger.** §19.1 says OCR-like text is produced "only when needed" — the heuristic for *when* (e.g., detected text density, user opt-in) is undefined. **Spec ambiguity.**
