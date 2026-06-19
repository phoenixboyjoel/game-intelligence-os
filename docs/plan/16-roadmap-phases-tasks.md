# Implementation Roadmap (Phases 0-6) & Task Breakdown

## Source

- **Spec sections / pages this doc derives from:**
  - §17 Implementation Roadmap — **page 28** (the 7-phase deliverables table; the authoritative phase list).
  - Final Build Philosophy — **page 47** (ledger first, one narrow dossier pipeline second, harsh verifier third; "When in doubt, store the evidence, mark the uncertainty, and make the verifier harsh").
  - §1.1 Product Requirements (PR-001..PR-009) — page 3.
  - §4 Component Specification — page 6.
  - §5 Universal Ingestion Workflows (intake state machine) — page 7.
  - §6 / §20 Source Adapters and Compliance Checklists — pages 8, 33-34.
  - §7 Agent System Design (agent pipeline + per-agent contracts) — pages 12-15.
  - §8 Game Dossier Specification — page 16.
  - §9 Studio Asset and Code Library — page 17.
  - §10 Market Intelligence Methodology — page 18.
  - §11 Data Model and Storage Architecture (DDL) — pages 19-20.
  - §12 Search/Retrieval/RAG — page 21.
  - §13 User Interface Specification — pages 22-24.
  - §14 API and Backend — page 25.
  - §15 Security/Privacy/Compliance — page 26.
  - §16 Testing, Evaluation, Observability — page 27.
  - §18 Risk Register and Acceptance Criteria (definition of done) — page 29.
  - §19 Detailed System States and Workflows (object state machines, workflow contracts, job queue/budgets/backpressure) — pages 30-32.

- **Spec requirement IDs this doc serves:** PR-001 (universal intake), PR-002 (tracked game catalog), PR-003 (dossier generation), PR-004 (verifier queue), PR-005 (asset/code indexing), PR-006 (inspiration graph), PR-007 (market radar), PR-008 (provider abstraction), PR-009 (revision history). All nine map to phases below.

> This roadmap is the **planning master**. Where it names sibling docs (e.g. `02-data-model.md`, `08-agent-system.md`) those are *forward references* to docs that have not yet been written; filenames are an **Implementation choice (beyond spec)** and may be renumbered when the full `docs/` set is authored.

---

## 0. Governing philosophy (page 47, page 3)

The spec is explicit and these rules dominate every sequencing decision below. Do not reorder the build to chase visible features.

> "The correct first milestone is not a magical all-knowing research agent. The correct first milestone is a reliable evidence ledger that never loses a source. The second milestone is one narrow, excellent dossier pipeline. The third milestone is a verifier that protects the studio from unsupported confidence." (page 47)

> "Slow correctness beats fast breadth — Build one reliable path before adding many fragile sources." (page 3)

> Final rule: "When in doubt, store the evidence, mark the uncertainty, and make the verifier harsh." (page 47)

**Operational consequences for the roadmap:**

1. **Ledger before everything.** Phase 0 ships a durable `source_items` store + snapshots + job queue with zero LLM dependency. A source that fails fetch must still survive (states `failed_retryable`, `failed_terminal`, `blocked_auth`, `blocked_policy`; page 30).
2. **One narrow dossier pipeline, not many sources.** Phase 1 is deliberately one platform path (a single Steam/itch/Roblox store URL → dossier), end to end, with the verifier present from the first dossier — not a breadth of adapters.
3. **The verifier is shipped early and stays adversarial.** It is "rewarded for blocking false confidence" (page 31). It is not deferred to a polish phase; it gates Phase 1's exit.
4. **NA-with-reason beats blanks; facts/interpretations/predictions/internal-claims separated** — these are acceptance criteria, not nice-to-haves (page 16, page 4).
5. **Refreshability everywhere** (`last_verified_at` + `stale_after` on mutable claims; page 19) is designed into the schema in Phase 0 even though scheduled refresh ships in Phase 5.

---

## 1. Architecture anchors used by this plan (locked decisions)

These are the locked platform decisions every task assumes. They are restated so each epic can reference a component without re-explaining it.

| Layer | Technology | Owner package |
|---|---|---|
| Desktop shell | Tauri 2 (Rust) | `apps/desktop/src-tauri` |
| Frontend | React 19 + TypeScript + Vite + Tailwind v4 | `apps/desktop/src` |
| Core domain / orchestration / provider adapters | TypeScript | `packages/core` |
| Shared schemas (zod + JSON Schema, shared with Python) | TypeScript | `packages/shared` |
| Migrations / schema / seed | SQL | `packages/db` |
| Worker fleet (ingestion, parsers, OCR, embeddings, agents) | Python (uv) | `services/workers` |
| Database | PostgreSQL + pgvector (docker-compose dev; bundled local for distribution) | `packages/db` |
| Job queue | pg-boss (Postgres-backed) — durable jobs, priority lanes, retries+jittered backoff, scheduling, idempotency, DLQ, cancellation, trace retention (§19.2) | `packages/core` + `services/workers` |
| Object storage | local filesystem under app data dir (snapshots/media/raw payloads) | Rust + `packages/core` |
| Native file walker / hashing / keychain / secret scanner | Rust (Tauri core) | `apps/desktop/src-tauri` |
| Extraction | Playwright + Mozilla Readability (policy-permitting); Unstructured (Python) for docs/OCR | `services/workers` |
| Provider | Claude-first behind adapter interface; OpenAI second (PR-008) | `packages/core` |

---

## 2. Phase map at a glance (page 28)

Verbatim deliverables from the §17 roadmap table, annotated with the requirement(s) each phase satisfies and its one-line theme.

| Phase | Spec deliverables (page 28, verbatim) | Serves | Theme |
|---|---|---|---|
| **P0 — Evidence Ledger** | Inbox, source_items, snapshots, object storage, basic extraction, status cards, job queue. | PR-001 | The ledger that never loses a source |
| **P1 — One-Link-to-Dossier MVP** | One game URL path, entity resolution, source expansion, dossier draft, verifier, approval. | PR-002, PR-003, PR-004, PR-008, PR-009 | One narrow excellent pipeline + harsh verifier |
| **P2 — Multi-Source Research** | YouTube, X, screenshots, IGDB, articles, multiple evidence sources per dossier. | PR-001, PR-003 (depth) | Breadth of compliant sources |
| **P3 — Asset/Code Indexing** | Read-only Godot, Unity, Roblox indexers; asset/code libraries; privacy controls. | PR-005 | The studio's own memory |
| **P4 — Inspiration Bridge** | Inspiration graph, project links, prototype tasks, engine-specific implementation notes. | PR-006 | Connect external evidence to internal work |
| **P5 — Market Tracking** | Scheduled refresh, stale alerts, comparable clusters, own-game Steamworks analytics when authorized. | PR-007 | Humble signals, not prophecy |
| **P6 — Hardening** | RBAC, audit, eval dashboards, exports, backups, collaboration, provider fallback. | PR-004 (evals), PR-008 (fallback), PR-009 (audit) | Trust, durability, scale-readiness |

---

## 3. Cross-phase dependency & sequencing graph

```
P0 (ledger + queue + snapshots)
  └─► P1 (entity resolution → expansion → composer → VERIFIER → approval)
        ├─► P2 (more adapters feed the SAME P1 pipeline; no new pipeline)
        ├─► P3 (read-only engine indexers; independent data path, joins at P4)
        └─► P5 (scheduled refresh reuses P1 claim/freshness model + P2 adapters)
        
P3 + P1 ──► P4 (inspiration graph needs both external dossiers AND internal index)
P2 ───────► P5 (market radar consumes P2 attention/store signals)

P6 spans ALL phases (RBAC, audit, evals, export, backup, provider fallback) and exits the program.
```

**Hard dependency rules (do not violate):**

- P1 **must not** start until P0's `source_items` survive a forced fetch failure (ledger-first, page 47).
- P1's **verifier ships with the first dossier**, not after — it is an exit gate of P1, mirroring "third milestone is a verifier" being inseparable from a working pipeline (page 47).
- P2 adds adapters that emit the **same `adapter-result` contract** P1 consumes (pages 8, 33). No second composer, no second verifier.
- P4 depends on **both** P1 (approved external dossiers/claims) **and** P3 (internal asset/code catalogs) — the inspiration edge links external→internal (page 14, Asset/Code Linker).
- P5 depends on P2 (attention/store signals) and reuses P0/P1 freshness fields (`last_verified_at`, `stale_after`).
- PR-008 provider abstraction is built in **P1** (first LLM call) and only *extended* (fallback) in P6; no agent may import a vendor SDK directly at any point.

---

## 4. Per-phase epic → task breakdown

Each phase lists: **entry gate**, **epics → tasks with acceptance criteria**, **components/tables/agents/UI it touches**, **tests required to exit**, and **exit gate**. Acceptance criteria are written so they can be turned directly into test names. "(beyond spec)" tags any detail not stated in the spec.

---

### PHASE 0 — Evidence Ledger

**Goal (page 47):** a reliable evidence ledger that *never loses a source*. No model calls required to pass this phase.

**Entry gate:** none (program start). Prerequisite: monorepo scaffold exists.

**Spec touchpoints**
- Components: Inbox, Source Item Store (page 6).
- Tables: `source_items` (page 19) + supporting `jobs`/`job_traces` (from §19.2 durable-job requirements, page 31-32) — *(beyond spec: table names for queue tracking)*.
- States: full `source_item` state machine `created → queued → fetching → extracted | blocked_auth | blocked_policy | failed_retryable | failed_terminal → linked` (page 30) and intake machine `submitted → normalized → fetch_queued → fetched | … → extracted | partial_extraction | extraction_failed` (page 7).
- UI: Inbox screen, Evidence Library screen (pages 22-23).
- API: `POST /sources`, `GET /sources/{id}` (page 25).
- Job queue: §19.2 job identity, priority lanes, idempotency, DLQ, cancellation, trace retention (pages 31-32).
- Agents: **none** (Phase 0 is deliberately LLM-free).

#### Epic P0-E1 — Monorepo, DB, and queue foundation
| Task | Acceptance criteria |
|---|---|
| P0-T1 Scaffold pnpm workspace + uv Python project (`apps/desktop`, `packages/{core,shared,db}`, `services/workers`) | `pnpm install` and `uv sync` succeed; `pnpm -r build` passes on empty packages; CI runs lint+typecheck. |
| P0-T2 docker-compose Postgres+pgvector for dev | `docker compose up` yields a Postgres with `CREATE EXTENSION vector` applied by migration; health check green. |
| P0-T3 Migration framework in `packages/db` + first migration: `source_items` (page 19 DDL verbatim columns) | Migration up/down idempotent; `source_items` exists with `id, source_type, original_url, canonical_url, platform, title, raw_text, raw_json_uri, snapshot_uri, content_hash, access_status, policy_notes JSONB, submitted_at, fetched_at`. |
| P0-T4 pg-boss integration in `packages/core` + worker consumer harness in `services/workers` | A no-op job enqueued from TS is consumed in Python; job has durable id, idempotency key, retry policy (§19.2). |
| P0-T5 Job tables for trace retention | Each job execution stores prompt/schema version (nullable in P0), source IDs, model (null in P0), cost (0), output hash (page 32). |

#### Epic P0-E2 — Universal intake (PR-001)
| Task | Acceptance criteria |
|---|---|
| P0-T6 `POST /sources` Tauri command accepting URL / note / file / screenshot / local-path | A `source_item` row exists **immediately and synchronously** before any validation or fetch (PR-001 acceptance: "A source_item exists immediately"; page 31 contract: "Never reject at paste time unless it is empty or unsafe to store"). |
| P0-T7 URL canonicalization + platform classifier (rule-based, no LLM) | Known platforms (steam/itch/roblox/youtube/x/generic) detected; canonical_url stored alongside original_url; unit tests on normalization (page 27 unit-test scope). |
| P0-T8 Idempotency on resubmit | Resubmitting the same URL returns the existing `source_item` unless `new_snapshot=true` (§19.2 idempotency; "Prevents catalog pollution"). |
| P0-T9 Privacy boundary at capture | Each source carries `privacy_mode` ∈ {local_only, metadata_only, summaries_allowed, external_model_allowed, full_upload_allowed} (page 26); default `local_only` for local paths. |

#### Epic P0-E3 — Snapshots, object storage, basic extraction
| Task | Acceptance criteria |
|---|---|
| P0-T10 Object storage abstraction (local FS under app data dir) for raw payload / snapshot / media | URIs persisted to `raw_json_uri`, `snapshot_uri`; files survive app restart; (beyond spec) storage interface leaves room for S3/R2 later. |
| P0-T11 Content hashing (Rust) | `content_hash` computed for every stored payload/file; identical content dedupes snapshot blobs. |
| P0-T12 Basic extraction worker: generic web (Playwright + Readability where policy allows), file/doc text (Unstructured), screenshot store+hash | Text/title/links extracted into `raw_text`; failures set `failed_retryable`/`failed_terminal` **without deleting the source** (page 30). |
| P0-T13 Fetch/extraction state machine wired to queue with jittered backoff on 429/timeout | A forced 429 yields `failed_retryable` with visible backoff time; retries respect cooldown (§19.2 rate limits). |

#### Epic P0-E4 — Status cards & Evidence Library UI
| Task | Acceptance criteria |
|---|---|
| P0-T14 Inbox screen: capture, batch paste, screenshot upload, local-path registration, tag, cancel/retry (page 22) | Card appears instantly on capture; shows live state; cancel observes cancellation token (§19.2). |
| P0-T15 Source card trust UI | Card shows state, last error, retry button + backoff, privacy boundary, policy notes; failure state explains "what is missing, what failed, what permission is needed, what to do next" (page 22). |
| P0-T16 Evidence Library: filter by source type / status / freshness / policy risk; raw snapshot vs extracted artifacts side-by-side (page 23, page 30 `extracted` UI behavior) | Filters work; raw and extracted shown together; agent-trace panel present (empty in P0). |

#### Epic P0-E5 — Secrets & secret scanner foundation
| Task | Acceptance criteria |
|---|---|
| P0-T17 OS-keychain secret store via Tauri | Provider/API keys never written to DB, prompt, trace, or log (page 26). |
| P0-T18 Secret scanner (Rust) for any locally-read content | Detected secrets are redacted before storage; unit test on known token patterns (page 26 local files, page 27 security tests). |

**P0 tests to exit:** unit (URL normalization, hashing, freshness-field defaults), fixture (a known Steam URL and a known PDF produce expected extracted artifacts), security (secret redaction in stored payloads).

**EXIT GATE P0 (maps to §18 "Source ledger: Original inputs are preserved and visible even after failures"):** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p0-exit-gate.test.ts`.
1. A pasted URL produces a `source_item` instantly.
2. A *forced* fetch failure (network down / 404 / 429) leaves the source card present, labeled with the correct failed/blocked state, retryable where applicable.
3. Idempotent resubmit finds the existing source.
4. Snapshots/raw payloads persist across restart; content hashes stable.
5. No secret appears in any stored payload, log, or trace.
6. Queue survives process kill (durable jobs resume).

---

### PHASE 1 — One-Link-to-Dossier MVP

**Goal (page 47):** one narrow, excellent dossier pipeline, with the harsh verifier present from the first dossier.

**Entry gate:** P0 exit gate green. A single chosen platform path (recommend **Steam public/store** as the canonical first adapter — richest structured fields per page 33; alternative itch.io if Steam policy review stalls — *(beyond spec: choice of which single platform)*).

**Spec touchpoints**
- Requirements: PR-002, PR-003, PR-004, PR-008, PR-009.
- Components: Entity Registry, Claim Store, Dossier Builder, Patch System, Evaluation Harness (page 6).
- Tables: `entities`, `claims`, `claim_sources`, `game_dossiers` (pages 19-20) + (beyond spec) `agent_runs`, `verifier_findings`, `approvals`, `claim_revisions`/`dossier_versions` for PR-009.
- States: `research_run` (planned/running/paused/completed_draft/abandoned), `claim` (proposed/supported/contradicted/stale/rejected), `dossier` (draft/verified/approved/superseded) (pages 30-31).
- Workflow contracts: entity resolution, dossier generation, verifier pass, human approval (page 31).
- Agents (subset of pipeline, page 12): Intake Classifier, Extractor, Entity Resolver, Research Planner, Source Expansion (single-adapter), Dossier Composer, **Verifier**. (Market/Design/Implementation/Asset-Code analysts are *stubbed or minimal* in P1; full depth in P2/P3/P4.)
- Dossier spec: all sections present with NA-reason; facts cite claims/sources; interpretations labeled (page 16).
- UI: Tracked Games, Dossier View, Verifier Queue (pages 22-23).
- API: `POST /games/{id}/research`, `GET /dossiers/{id}`, `POST /dossiers/{id}/approve`, `POST /claims/{id}/review`, `GET /verifier-queue` (page 25).
- Provider abstraction: PR-008 (page 3) — all LLM calls via adapter interface.

#### Epic P1-E1 — Provider adapter layer (PR-008)
| Task | Acceptance criteria |
|---|---|
| P1-T1 Provider adapter interface in `packages/core` (Claude-first, OpenAI stub) | No agent imports a vendor SDK; provider features (structured outputs / tool-use loops) normalized behind internal schemas (page 12). PR-008 acceptance: "No agent directly depends on one SDK." |
| P1-T2 Per-call trace record: prompt version, schema version, source IDs, model, cost, output hash | Every agent call writes an `agent_runs` row (page 32 trace retention). |
| P1-T3 Budgets + cancellation per run: max sources, tokens, API calls, browser pages, wall time, cost | A run that exceeds budget enters `research_run paused`, resumable with changed budget (page 31). |

#### Epic P1-E2 — Entity resolution & catalog (PR-002)
| Task | Acceptance criteria |
|---|---|
| P1-T4 `entities` schema + alias/external-id storage (page 19) | `UNIQUE(entity_type, canonical_name)`; external_ids JSONB holds store/IGDB ids. |
| P1-T5 Entity Resolver agent (page 13) | Maps candidates to canonical game/studio; **prefers ambiguity over wrong merge**; emits ambiguity records + merge suggestions. PR-002 acceptance: "Duplicate names merge or flag ambiguity." |
| P1-T6 Ambiguity as first-class state + merge UI in Tracked Games (page 31, page 22) | Ambiguous resolution shows merge/keep-separate actions; no silent merge. |

#### Epic P1-E3 — Claim ledger (PR-003 foundation, PR-009)
| Task | Acceptance criteria |
|---|---|
| P1-T7 `claims` + `claim_sources` schema (page 19) with `confidence`, `na_reason`, `verifier_status`, `first_seen_at`, `last_verified_at`, `stale_after` | Every claim links to ≥1 source via `claim_sources.relationship ∈ (supports, contradicts, mentions, context)`. |
| P1-T8 Claim type separation: fact / interpretation / hypothesis / internal | Claim carries `claim_type`; composer must label interpretive fields as interpretations (page 16). |
| P1-T9 Claim & dossier versioning (PR-009) | Field diffs inspectable; canonical change only via approval (page 31). PR-009 acceptance: "Field diffs are inspectable." |

#### Epic P1-E4 — The narrow research run (one adapter path)
| Task | Acceptance criteria |
|---|---|
| P1-T10 Intake Classifier + Extractor agents (pages 12) | Classify → extract candidate entities/claims; observations separated from inferences; no game conclusions at intake. |
| P1-T11 Research Planner agent (page 12-13) | Produces bounded plan (queries, adapter calls, budgets, stop conditions); plan shown before expensive work (`research_run planned`, page 30). Guardrail: "No unbounded browsing." |
| P1-T12 Source Expansion agent limited to the single chosen adapter | Official sources first; respects rate limits; new sources land in the ledger as `source_items`. |
| P1-T13 Single-adapter implementation (Steam public/store) per §20 field map (page 33) | Returns typed `adapter-result`: canonical fields, policy notes, candidate entities/claims, freshness recommendations, error states; "did not convert missing access into false data" (page 8 verifier focus). |

#### Epic P1-E5 — Dossier composer (PR-003)
| Task | Acceptance criteria |
|---|---|
| P1-T14 Dossier JSON schema in `packages/shared` matching §8 skeleton + all 18 sections (page 16) | zod + JSON Schema validate; every section key present. |
| P1-T15 Dossier Composer agent (page 14) | **Every field present; NA with reason code** for unknowns; factual fields cite claim/source ids; interpretive fields cite analysis basis + confidence. PR-003 acceptance: "Schema validation passes"; §18: "No blank required fields." |
| P1-T16 `game_dossiers` versioning (page 20) + Patch System (page 6) | Agents emit patches; nothing canonical changes without approval; `UNIQUE(game_id, version)`. |

#### Epic P1-E6 — The harsh Verifier (PR-004) — *non-negotiable P1 exit dependency*
| Task | Acceptance criteria |
|---|---|
| P1-T17 Verifier agent (page 14) | Adversarially checks weak citations, contradictions, staleness, policy risk, overconfidence; outputs findings, blockers, suggested patches. Guardrail: "Prefer unsupported/NA over plausible unsupported text." |
| P1-T18 Verifier Queue UI (page 23) | resolve / request source / mark NA / refresh / merge duplicate / override-with-reason; unsupported/contradicted/stale/policy-risk items enter queue. PR-004 acceptance: "User can resolve findings." |
| P1-T19 Verifier evals seeded (page 27) | Seeded unsupported claims, contradictions, stale data, weak citations, policy risks are **caught** (§18: "Seeded unsupported/contradictory claims are caught"). |

#### Epic P1-E7 — Human approval & dossier view
| Task | Acceptance criteria |
|---|---|
| P1-T20 Dossier View UI (page 22): field-level confidence, source drawers, NA reasons, verifier findings, version diff | Every factual claim reveals its source chain in one click (page 22). |
| P1-T21 Approval flow: field-level + whole-version; writes `approvals` record (user, timestamp, version, diff, rationale) (page 31) | Canonical truth changes **only** through approval; audit record created (§18: "Canonical changes require approval and audit records"). |
| P1-T22 Tracked Games screen (page 22): create/merge game, research, refresh(stub), compare(stub), archive | Catalog shows research state, confidence, external IDs. |

**P1 tests to exit:** agent schema tests (all outputs validate, include NA, cite sources — page 27); golden dossier test (a curated Steam evidence pack yields expected fields/labels — page 27, §18); verifier evals (seeded traps caught); approval/audit test.

**EXIT GATE P1 (maps to §18 Dossier correctness + Verifier behavior + Human approval):** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p1-exit-gate.test.ts` (G1–G5) + `pipeline-p1.test.ts`; decision D-011.
1. One real Steam (or itch) URL flows: capture → resolve → plan → expand(1 adapter) → claims → compose → verify → approve.
2. Dossier has **no blank required fields**; unknowns are NA-with-reason; interpretations are labeled.
3. Verifier catches every seeded unsupported/contradictory/stale claim in the eval set.
4. Approving creates a canonical version + audit record; re-research produces a *patch*, not a silent overwrite.
5. All LLM calls go through the provider adapter; swapping Claude→OpenAI requires no agent change.

---

### PHASE 2 — Multi-Source Research

**Goal (page 28):** add YouTube, X, screenshots, IGDB, articles so a dossier draws on **multiple evidence sources** — *feeding the same P1 pipeline*, not building a second one.

**Entry gate:** P1 exit gate green; `adapter-result` contract frozen in `packages/shared`.

**Spec touchpoints**
- Adapters (§20, page 33): YouTube, X/Twitter, IGDB, generic web/article, documents/files, screenshots (vision). Each with field map + compliance checklist.
- Workflow contracts (page 31): Screenshot capture, YouTube research, Tweet/X research, Game entity resolution.
- Agents: Source Expansion (now multi-adapter), Design Analyst, Market Analyst (drafts), Extractor (vision/OCR path) (pages 13-14).
- Search/RAG (page 21): hybrid retrieval, source IDs on every chunk, freshness/contradiction filters — needed once multiple sources per dossier exist.
- UI: Evidence Library filters by source tier; Dossier source drawers now show multiple tiers.

#### Epic P2-E1 — Adapter fleet (compliance-as-code, page 33)
| Task | Acceptance criteria |
|---|---|
| P2-T1 YouTube adapter | Metadata/stats/thumbnails/caption-status only; **does not assume transcripts**; quota cost tracked; volatile stats timestamped (page 33). |
| P2-T2 X/Twitter adapter | Post/user/media/public-metrics per access tier; 429→jittered backoff; manual-note path for inaccessible posts; respects retention/display rules (page 33). |
| P2-T3 IGDB adapter | Structured metadata used as **entity-resolution aid, not sole truth**; cross-check official/store (page 33). |
| P2-T4 Generic web/article adapter (Playwright + Readability) | Snapshots only what was accessible; blog claims not treated as official unless source tier supports (page 33). |
| P2-T5 Documents/files adapter (Unstructured) | Prefer direct extraction over OCR; preserve original file; tables/media extracted (page 33-34). |
| P2-T6 Each adapter ships its compliance checklist + verifier-focus rule | Verifier can assert per adapter that "missing access was not converted into false data" (page 8). |

#### Epic P2-E2 — Screenshot / vision extraction (page 31 contract)
| Task | Acceptance criteria |
|---|---|
| P2-T7 Vision extraction worker | Produces image hash, dimensions, visible text, UI/art/camera observations, uncertainty. **Never identifies private people** (page 31). |
| P2-T8 Speculative inferences separated from observations | Inference vs observation distinguished in stored claims (page 7, page 13 Extractor guardrail). |

#### Epic P2-E3 — Multi-source synthesis + analysts
| Task | Acceptance criteria |
|---|---|
| P2-T9 Source Expansion upgraded to multi-adapter with official-first ordering | A dossier can cite ≥3 distinct source tiers; expansion respects per-provider cooldowns. |
| P2-T10 Design Analyst agent (page 13) | Produces design claims/lessons over screenshots/videos/store text; states when analysis is inferred. |
| P2-T11 Market Analyst agent — drafts only (page 13) | Emits market-signal drafts + hypotheses; **no invented sales/revenue**; hypotheses labeled. (Full radar in P5.) |
| P2-T12 Hybrid retrieval (FTS + pgvector) with source IDs on every chunk, freshness + contradiction filters (page 21) | Evidence packs surface contradictions and stale warnings; data-boundary enforced before model calls. |

**P2 tests to exit:** per-adapter fixture tests (known YouTube video / X post / IGDB entry / article → expected fields, including the *unavailable-transcript* and *protected-post* cases); RAG contradiction-retrieval test; vision no-private-person test.

**EXIT GATE P2:** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p2-exit-gate.test.ts` (+ `p2-components.test.ts`).
1. A dossier is composed from ≥3 distinct compliant source types with correct per-source freshness and tier.
2. Each adapter fails safely and visibly (quota/rate-limit/protected states reach the source card, not the dossier as fake data).
3. Contradictions across sources route to the contradiction view; verifier flags overconfidence introduced by breadth.

---

### PHASE 3 — Asset/Code Indexing

**Goal (page 28, PR-005):** read-only Godot/Unity/Roblox indexers + asset/code libraries + privacy controls. This is the "studio's own memory" and is an **independent data path** that joins the dossier world at P4.

**Entry gate:** P0 ledger + privacy boundaries in place. (Does **not** require P2; can be built in parallel with P2 after P1.)

**Spec touchpoints**
- Requirement: PR-005 (acceptance: "No project file changes after scan").
- Components: Asset Catalog, Code Catalog (page 6).
- §9 Library design (page 17): asset/code metadata fields, Godot/Unity/Roblox index targets, linking.
- Tables: `assets`, `code_blocks` (pages 19-20) + (beyond spec) `index_runs`, `asset_dependencies`.
- Adapters/guardrails (page 33): Godot local, Unity local (exclude Library), Roblox public/cloud — all **read-only, hash content, no raw upload unless approved**.
- States: `asset/code indexed` / `changed` (page 30-31).
- Security (page 26): read-only indexing, secret scanning, ignore patterns, no raw external upload by default.
- UI: Asset Library, Code Library (page 23).
- API: `POST /projects/{id}/index`, `GET /assets`, `GET /code-blocks` (page 25).

#### Epic P3-E1 — Read-only native file walker (Rust)
| Task | Acceptance criteria |
|---|---|
| P3-T1 Rust file walker with ignore patterns + content hashing | **Zero writes** to project dirs (PR-005: "No project file changes after scan" — verified by pre/post mtime+hash audit). |
| P3-T2 Secret scanner applied during indexing (page 26) | Secrets in config/settings detected and never stored/uploaded. |
| P3-T3 Privacy boundary per project: local_only default | `full_upload_allowed` requires explicit opt-in (page 26). |

#### Epic P3-E2 — Engine parsers (Python workers)
| Task | Acceptance criteria |
|---|---|
| P3-T4 Godot parser: `project.godot`, `.tscn`, `.tres/.res`, `.gd`, `.gdshader`, addons, autoloads, input map, import metadata (page 17, page 33) | Scene-graph summaries + exported vars + signals extracted; binary resources noted, not parsed as text. |
| P3-T5 Unity parser: Assets, `.meta` GUIDs, scenes, prefabs, C# scripts, packages manifest, asmdefs, materials/shaders — **excluding Library** (page 17, page 33) | GUID semantics preserved; generated Library boundary excluded by default; broken/missing `.meta` flagged. |
| P3-T6 Roblox parser: Rojo project files, Luau scripts, ModuleScript require graph, services, remotes, Open Cloud metadata when authorized (page 17, page 33) | ModuleScript require graph built; secrets never collected; scoped keys only. |

#### Epic P3-E3 — Asset & Code catalogs
| Task | Acceptance criteria |
|---|---|
| P3-T7 `assets` table + Asset Catalog (page 19, page 6) | Stores engine, asset_type, path_or_uri, content_hash, preview_uri, license, dependencies, tags, reuse_notes, last_indexed_at. |
| P3-T8 `code_blocks` table + Code Catalog (page 20, page 6) | Stores module_name, file_path, summary, public_api, reusable_pattern, dependencies, tests_present, quality_notes. |
| P3-T9 Re-index detection (`asset/code changed` state, page 31) | Hash/metadata diff schedules re-summarization + dependency/link refresh. |
| P3-T10 Asset Library + Code Library UI (page 23) | Asset: previews, engine compat, license, deps, tags. Code: search function/class, dependency graph, copy reference, open in project. Provenance/path-hash/license/privacy shown (page 30). |

**P3 tests to exit:** fixture tests on a known Godot, Unity, and Roblox sample project (expected scene/script/asset extraction); read-only audit test (mtime+hash unchanged); secret-scan test on a project containing a planted token.

**EXIT GATE P3 (maps to §18 "Local indexing: scans are read-only and useful"):** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p3-exit-gate.test.ts`.
1. Each of Godot/Unity/Roblox sample projects indexes with provenance, hash, license, dependency, privacy boundary.
2. Post-scan project files are byte-identical to pre-scan (no writes).
3. No secret or raw private file leaves the local boundary unless explicitly opted in.
4. Catalogs are searchable (exact + full-text + semantic, page 21).

---

### PHASE 4 — Inspiration Bridge

**Goal (page 28, PR-006):** inspiration graph + project links + prototype tasks + engine-specific implementation notes — connecting external evidence to internal projects/assets/code.

**Entry gate:** P1 (approved external dossiers/claims) **and** P3 (internal asset/code catalogs) both green. This is the join point of the two data paths.

**Spec touchpoints**
- Requirement: PR-006 (acceptance: "Edges show evidence and approval state").
- Components: Patch System, Entity Registry (projects) (page 6).
- §9 Linking (page 17): mechanic-to-code, style-to-assets, loop-to-project, missing-capability detection, engine feasibility mapping.
- Agents: Implementation Analyst, Asset/Code Linker (page 14).
- Tables: (beyond spec) `inspiration_edges`, `projects`, `prototype_tasks`, `missing_capabilities`; reuses `entities` (project/mechanic), `claims`, `assets`, `code_blocks`.
- Workflow contract: Project linkage — "Ethical adaptation notes are required for close inspirations" (page 31).
- Dossier sections fed: "Lessons for Phoenix Feather", "Asset/code implications" (page 16).
- UI: Inspiration Graph, Projects (page 23).

#### Epic P4-E1 — Projects & inspiration graph data
| Task | Acceptance criteria |
|---|---|
| P4-T1 `projects` + project pages (pillars, references, assets, code, open questions, prototype plans) (page 23) | Project page renders pillars + linked assets/code + open questions. |
| P4-T2 `inspiration_edges` with evidence (source claim ids) + approval state (page 17, PR-006) | Edge stores source_claim_ids, target project, implementation notes, approval state. PR-006 acceptance: "Edges show evidence and approval state." |

#### Epic P4-E2 — Linking agents
| Task | Acceptance criteria |
|---|---|
| P4-T3 Asset/Code Linker agent (page 14) | Connects external inspiration to internal assets/scripts/systems; emits inspiration-link proposals + **missing capability records**; no raw private upload unless policy allows. |
| P4-T4 Implementation Analyst agent (page 14) | Maps design→Godot/Unity/Roblox feasibility, required systems, complexity, prototype tasks; **engine-specific, no generic filler**. |
| P4-T5 Missing-capability detection feeds Projects "view missing capabilities" (page 23) | Project shows capabilities the dossier implies but the internal index lacks. |

#### Epic P4-E3 — Graph UI & prototype tasks
| Task | Acceptance criteria |
|---|---|
| P4-T6 Inspiration Graph UI (page 23): network/list of games↔mechanics↔claims↔projects↔assets↔code↔edges; graph/list parity | approve edge / reject edge / create prototype task / inspect source chain all work. |
| P4-T7 Ethical adaptation notes required for close inspirations (page 31) | An edge marked "close" cannot be approved without an adaptation note + (link to) legal/IP open question (page 16 open-questions section). |
| P4-T8 Prototype task creation from edges | A prototype task carries engine target, required systems, linked internal assets/code. |

**P4 tests to exit:** golden inspiration test (a known dossier + a known internal project produce expected edges, missing-capability records, and engine notes); approval-gate test for close inspirations requiring adaptation notes.

**EXIT GATE P4:** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p4-exit-gate.test.ts`.
1. An approved external claim can be linked to an internal project/asset/code edge that shows its evidence and approval state.
2. Missing capabilities surface on the project page.
3. Close inspirations cannot be approved without ethical adaptation notes.
4. Engine-specific implementation notes are non-generic and cite engine constraints.

---

### PHASE 5 — Market Tracking

**Goal (page 28, PR-007):** scheduled refresh + stale alerts + comparable clusters + own-game Steamworks analytics when authorized. Market intelligence is **humble**: signals and hypotheses, never invented certainty (page 18).

**Entry gate:** P2 green (attention/store signals exist); P0/P1 freshness fields (`last_verified_at`, `stale_after`) in use.

**Spec touchpoints**
- Requirement: PR-007 (acceptance: "Signals show source/freshness/confidence").
- Components: Market Signal Store (page 6).
- §10 Market methodology (page 18): signal classes (identity/attention/store/player/launch/comparable/risk/opportunity); comparables state similarity + difference basis.
- Adapters (page 33): Steam public/store (public signals), **Steamworks private** (own-app, authorized, server-side auth, strict RBAC, keys never client-side).
- Agents: Market Analyst (full), Refresh Agent (page 14).
- Workflow contract: Refresh — "never erases old evidence; it creates a new observation" (page 31).
- Job queue: scheduled refresh on a **separate priority lane** so a bulk refresh never blocks a user-pasted link (§19.2, page 31).
- States: `claim stale` → stale badge + scheduled refresh (page 30).
- UI: Market Radar (page 22).
- API: `GET /market/signals` (page 25).

#### Epic P5-E1 — Market signal store & comparables
| Task | Acceptance criteria |
|---|---|
| P5-T1 Market Signal Store (mutable observations + derived signals with source/freshness/confidence) (page 6) | Every signal carries source, last_checked_at, confidence (PR-007 acceptance). |
| P5-T2 Comparable clusters with similarity-basis + difference-basis (page 18) | Each comparable states *why* comparable and *why not* (camera/loop vs production-scale/monetization/audience). |
| P5-T3 Market Analyst full agent (page 13) | No invented sales/revenue; risk + opportunity signals labeled as hypotheses with confidence. |

#### Epic P5-E2 — Scheduled refresh & staleness (reuses freshness model)
| Task | Acceptance criteria |
|---|---|
| P5-T4 Scheduler on dedicated low-priority lane (pg-boss scheduling, §19.2) | Bulk scheduled refresh never preempts manual/user lane (page 31 priority lanes). |
| P5-T5 Refresh Agent (page 14) | Re-checks stale mutable fields, proposes **patches**; does not overwrite approved truth directly. |
| P5-T6 Stale alerts + badges; refresh creates a new observation (page 31) | Old evidence retained; comparison diff produced; `claim stale` schedules refresh. |

#### Epic P5-E3 — Own-game Steamworks (authorized only)
| Task | Acceptance criteria |
|---|---|
| P5-T7 Steamworks private adapter for owned apps (page 33) | Wishlists/UTM/traffic/conversions **only** for owned apps; secure server-side auth; publisher keys never client-side; stored separately under RBAC (page 18, page 26). |
| P5-T8 Public vs private data separation enforced | Public store signals and private analytics are distinct stores with distinct access controls (page 33 guardrail). |

#### Epic P5-E4 — Market Radar UI
| Task | Acceptance criteria |
|---|---|
| P5-T9 Market Radar (page 22): comparable matrix, tag clusters, release timeline, signal cards, risk/opportunity board, stale indicators | Filters by genre/tag/platform/status/freshness; every card shows source/freshness/confidence (§18 "Market humility"). |

**P5 tests to exit:** refresh-creates-new-observation test (old evidence not erased); stale-detection test; market-humility test (no signal renders without source/freshness/confidence); RBAC test on Steamworks private data; priority-lane test (manual link processed while a large refresh runs).

**EXIT GATE P5 (maps to §18 "Market humility: outputs show signals, assumptions, and confidence, not invented certainty"):** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p5-exit-gate.test.ts`.
1. Scheduled refresh runs on its own lane and proposes patches, never overwriting approved truth, never erasing old observations.
2. Stale claims show badges and auto-schedule refresh.
3. Comparables state similarity + difference basis.
4. Own-game analytics only appear for authorized owned apps, RBAC-protected, keys server-side only.

---

### PHASE 6 — Hardening

**Goal (page 28):** RBAC, audit, eval dashboards, exports, backups, collaboration, provider fallback. This phase spans all prior phases and exits the program.

**Entry gate:** P1-P5 exit gates green (P4/P5 are SHOULD-priority per PR-006/PR-007; P6 may begin on the MUST core P0-P3 and absorb P4/P5 as they land).

**Spec touchpoints**
- Requirements: PR-004 (eval gates), PR-008 (provider fallback), PR-009 (audit/history).
- Components: Admin, Evaluation Harness (page 6).
- Security (page 26): RBAC, audit log, data boundaries.
- Testing/observability (page 27): eval suites, regression thresholds, observability metrics.
- §18 Export DoD (page 29): "Dossier export includes evidence table and bibliography."
- §18 Search DoD: "Source, claim, game, mechanic, asset, code, and project are globally searchable."
- API: `POST /settings/providers` (page 25); Admin Settings UI (page 24).
- Risk register mitigations (page 29).

#### Epic P6-E1 — RBAC, audit, data boundaries
| Task | Acceptance criteria |
|---|---|
| P6-T1 RBAC over private analytics, local project metadata, approval rights, admin settings, source policy (page 26) | Restricted actions enforced; security test passes (page 27). |
| P6-T2 Audit log of canonical changes, approvals, overrides, provider settings, policy changes, secret rotations (page 26) | Every canonical change has an audit record (extends P1 approvals). |
| P6-T3 Data-boundary enforcement before every model call (page 21, page 26) | `metadata_only`/`local_only` sources never reach an external provider; test seeds a private source and asserts non-egress. |

#### Epic P6-E2 — Eval dashboards & observability
| Task | Acceptance criteria |
|---|---|
| P6-T4 Eval suite runner + regression thresholds (verifier evals, golden dossiers, schema tests, hallucination traps) (page 27) | CI gate: eval suite must pass before release; thresholds versioned. PR-004 supported by eval gates (page 29 "Agent sprawl: eval gates"). |
| P6-T5 Observability dashboard: job failures, source coverage, unsupported-claim rate, stale count, cost, quotas, human rejection rate (page 27) | Metrics visible in Admin; cost/quota dashboards mitigate "API cost runaway" (page 29). |
| P6-T6 Admin Settings UI (page 24): providers, keys, rate limits, source policies, data boundaries, local folders, refresh schedules, RBAC, evals | configure provider / rotate keys / set policies / run eval suite all functional. |

#### Epic P6-E3 — Export, search, backups, collaboration, provider fallback
| Task | Acceptance criteria |
|---|---|
| P6-T7 Dossier export with evidence table + bibliography (page 29) | §18 acceptance: export includes evidence table and bibliography; market-pack export (page 22) included. |
| P6-T8 Global search across source/claim/game/mechanic/asset/code/project (page 21, page 29) | §18 acceptance: all seven entity types globally searchable (exact + FTS + semantic + graph). |
| P6-T9 Backups of DB + object storage | Restore test recovers ledger, claims, dossiers, catalogs intact. |
| P6-T10 Provider fallback (PR-008 extension) | On primary-provider refusal/quota, run fails over to second adapter; outputs comparable across providers (page 33). |
| P6-T11 Collaboration affordances (multi-user review/approval) | (beyond spec depth) approval/audit support multiple reviewers consistent with RBAC. |

**P6 tests to exit:** full security suite (RBAC, secret redaction, data-boundary, log redaction — page 27); export fidelity test; global search coverage test; backup/restore test; provider-fallback test.

**EXIT GATE P6 (maps to §18 Export + Search + the full risk-register mitigations, page 29):** — ✅ **GREEN (2026-06-14)**, see `packages/core/test/p6-exit-gate.test.ts`.
1. Every risk in §18 has its named mitigation implemented and tested.
2. Dossier/market exports carry evidence table + bibliography.
3. All seven entity types are globally searchable.
4. Provider fallback works without any agent code change.
5. Backup/restore recovers full state.

---

## 5. Component / table / agent / UI coverage matrix

Confirms every spec component, table, agent, and UI screen is owned by a phase (no orphans).

| Spec artifact (source page) | Owning phase(s) |
|---|---|
| Inbox, Source Item Store (p6) | P0 |
| Entity Registry, Claim Store, Dossier Builder, Patch System (p6) | P1 |
| Asset Catalog, Code Catalog (p6) | P3 |
| Market Signal Store (p6) | P5 |
| Evaluation Harness (p6) | P1 (seeded) → P6 (dashboards) |
| Admin (p6) | P0 (secrets) → P6 (full) |
| `source_items` (p19) | P0 |
| `entities`, `claims`, `claim_sources`, `game_dossiers` (p19-20) | P1 |
| `assets`, `code_blocks` (p19-20) | P3 |
| Intake Classifier, Extractor, Entity Resolver, Research Planner, Dossier Composer, Verifier (p12-14) | P1 |
| Source Expansion (p13) | P1 (1 adapter) → P2 (fleet) |
| Design Analyst, Market Analyst (p13) | P2 (drafts) → P5 (full market) |
| Implementation Analyst, Asset/Code Linker (p14) | P4 |
| Refresh Agent (p14) | P5 |
| Inbox, Evidence Library (p22-23) | P0 |
| Tracked Games, Dossier View, Verifier Queue (p22-23) | P1 |
| Market Radar (p22) | P5 |
| Inspiration Graph, Projects (p23) | P4 |
| Asset Library, Code Library (p23) | P3 |
| Admin Settings (p24) | P6 |
| `POST/GET /sources` (p25) | P0 |
| `/games/research`, `/dossiers`, `/dossiers/approve`, `/claims/review`, `/verifier-queue` (p25) | P1 |
| `/projects/index`, `/assets`, `/code-blocks` (p25) | P3 |
| `/market/signals` (p25) | P5 |
| `/settings/providers` (p25) | P6 (provider config) / P0 (key storage) |

---

## 6. Recommended Phase 0 task list — ready to start immediately

Ordered so each step unblocks the next. This is the concrete "first day" sequence honoring ledger-first. Day estimates are an **Implementation choice (beyond spec)** for a solo dev and should be treated as relative ordering, not commitments.

| # | Task | Output / done-when | Rel. size |
|---|---|---|---|
| 0.1 | Initialize monorepo: pnpm workspaces + uv; create `apps/desktop`, `packages/{core,shared,db}`, `services/workers`; root `tsconfig`, eslint, prettier, ruff. | `pnpm -r build` and `uv sync` pass in CI. | S |
| 0.2 | Tauri 2 app boots a blank React 19 + Vite + Tailwind v4 window on Windows. | App launches; hot reload works. | S |
| 0.3 | docker-compose Postgres 16 + pgvector; `packages/db` migration runner; migration 0001 enables `vector`. | `docker compose up` + migrate → extension present. | S |
| 0.4 | Migration 0002: `source_items` table exactly per p19 DDL, plus index on `content_hash`, `canonical_url`. | Table exists; up/down reversible. | S |
| 0.5 | Define `packages/shared` zod + JSON Schema for `source-item` and `adapter-result` (frozen contract for later phases). | Schemas validate sample payloads; JSON Schema emitted for Python. | M |
| 0.6 | pg-boss in `packages/core`; Python worker consumer harness in `services/workers`; one round-trip no-op job (durable id, idempotency key, retry policy). | TS-enqueued job consumed in Python; survives process kill. | M |
| 0.7 | Rust: native content-hashing + local object-storage helper (write/read snapshot & raw payload under app data dir). | Hash stable; blobs persist across restart. | M |
| 0.8 | Rust: OS-keychain secret store + secret-scanner module with redaction. | Secrets never hit DB/log; scanner unit test on planted token. | M |
| 0.9 | `POST /sources` Tauri command: create `source_item` synchronously **before** validation; assign immutable id; set `privacy_mode` (default `local_only` for paths). | Row exists instantly (PR-001); empty/unsafe input is the only rejection. | M |
| 0.10 | URL canonicalizer + rule-based platform classifier (steam/itch/roblox/youtube/x/generic/file/note). | Unit tests on normalization + classification. | S |
| 0.11 | Idempotency: resubmit same URL → existing source unless `new_snapshot=true`. | Test asserts no duplicate row. | S |
| 0.12 | Basic extraction workers: generic web (Playwright+Readability where policy allows), file/doc text (Unstructured), screenshot store+hash. | `raw_text` populated; failures set `failed_retryable`/`failed_terminal` without deleting source. | L |
| 0.13 | Wire intake + source state machines (p7, p30) to the queue with jittered backoff on 429/timeout; cancellation token between steps. | Forced 429 → `failed_retryable` with backoff; cancel stops cleanly. | M |
| 0.14 | Inbox UI: capture / batch paste / screenshot upload / local-path registration / tag / cancel / retry; card appears instantly. | Manual capture shows live state card. | M |
| 0.15 | Source card trust UI: state, last error, retry+backoff, privacy boundary, policy notes, "what failed / what's needed / what to do next". | Failure state renders actionable guidance (p22). | S |
| 0.16 | Evidence Library UI: filter by type/status/freshness/policy-risk; raw snapshot vs extracted side-by-side; (empty) agent-trace panel. | Filters + side-by-side view work. | M |
| 0.17 | DLQ + job-trace tables; terminal failures retained with payload/adapter/error-category/next-action. | Dead-lettered job inspectable (§19.2). | S |
| 0.18 | Phase 0 test pass: unit (normalization, hashing, freshness defaults), fixture (known Steam URL + known PDF), security (redaction). | All green = P0 exit gate criteria met. | M |

**First-day minimum to feel the ledger working:** 0.1 → 0.3 → 0.4 → 0.6 → 0.9 → 0.14. After that loop is alive (paste a URL, see a durable card), fill in extraction (0.12-0.13) and trust UI (0.15-0.16).

---

## 7. Definition-of-done crosswalk (page 29 → phases)

Each §18 "Definition of done" row is satisfied by an explicit phase exit gate.

| §18 DoD area | Definition of done (p29) | Satisfied at |
|---|---|---|
| Source ledger | Original inputs preserved and visible even after failures | P0 exit |
| Dossier correctness | No blank required fields; facts cite sources or are NA/unsupported | P1 exit |
| Verifier behavior | Seeded unsupported/contradictory claims are caught | P1 exit |
| Human approval | Canonical changes require approval and audit records | P1 exit (+ P6 audit depth) |
| Local indexing | Godot/Unity/Roblox scans are read-only and useful | P3 exit |
| Market humility | Market outputs show signals/assumptions/confidence, not invented certainty | P5 exit |
| Search | Source/claim/game/mechanic/asset/code/project globally searchable | P6 exit (incremental P1/P3/P5) |
| Export | Dossier export includes evidence table and bibliography | P6 exit |

---

## 8. Risk-register alignment (page 29)

The roadmap front-loads the highest-severity risks: the three **High** risks (hallucinated dossiers, terms violation, secrets leakage) plus private-data exposure are all mitigated within **P0-P1** (harsh verifier + claim ledger in P1; secret manager/scanner + read-only boundaries + official-API adapters from P0). **Medium** risks (agent sprawl, market overconfidence, cost runaway, entity duplication, UI complexity) are addressed across P1 (narrow roles, ambiguity-first resolution), P2/P5 (hypothesis labels, budgets/quotas), and P6 (eval gates, admin dashboards).

---

## Open questions / TODO

1. **First adapter for P1 (beyond spec).** This plan recommends **Steam public/store** as the single P1 platform path because §20 gives it the richest structured field map (p33). The spec does not mandate which platform is first; confirm Steam vs itch.io given the developer's actual target storefronts (the user ships on Godot/Unity/Roblox titles — itch.io may be the more representative first path).
2. **Phase boundary ambiguity (Source Expansion).** §17 (p28) lists "source expansion" inside P1 but §6/§20 implies the adapter *fleet* (YouTube/X/IGDB/articles) is P2. This doc resolves it by making P1's Source Expansion **single-adapter** and P2 the multi-adapter fleet. Confirm this reading is acceptable.
3. **Analyst-agent phasing.** The spec's agent pipeline (p12) lists Market/Design/Implementation analysts inline, but the roadmap (p28) defers market to P5, inspiration/implementation to P4, and multi-source design to P2. This plan stubs/minimizes those analysts in P1 and fills them in their named phases. Confirm there is no expectation of full analyst depth in the P1 MVP.
4. **PR priority vs sequencing.** PR-006 (inspiration) and PR-007 (market) are **SHOULD**, all others **MUST** (p3). This plan still sequences P4 before P5 — but a pragmatic alternative is to ship P6 hardening on the MUST core (P0-P3) and treat P4/P5 as fast-follow. Confirm whether P4/P5 must ship before any release.
5. **"Collaboration" scope (P6).** §17 lists "collaboration" as a P6 deliverable but the product is described elsewhere as single-user/solo-dev. The depth of multi-user collaboration (real concurrent reviewers vs. just multi-reviewer audit records) is unspecified — needs a product decision.
6. **Schema gaps the DDL leaves open (beyond spec).** The p19-20 DDL omits tables this plan needs: `inspiration_edges`, `projects`, `prototype_tasks`, `missing_capabilities`, `market_signals`, `agent_runs`, `verifier_findings`, `approvals`, `index_runs`, and explicit `dossier`/`claim` revision tables for PR-009. These are proposed as (beyond spec) additions and must be finalized in the data-model doc.
7. **Eval dataset sourcing.** Golden dossier tests and verifier evals (P1 exit) require curated evidence packs. No seed dataset is specified; producing the first golden pack is itself a P1 task that should be scheduled explicitly.
