# Game Intelligence OS — Master Plan

**Source:** Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1 (June 14, 2026), synthesized across the full 47-page spec. Primary anchors: §1 Mission & Non-Negotiable Principles + §1.1 Product Requirements (pp. 1–3), §2 Correctness Model (p. 4), §3 Reference Architecture + §4 Component Specification (pp. 5–6), §11 Data Model (pp. 19–20), §17 Implementation Roadmap (p. 28), and the Final Build Philosophy / Final rule (p. 47). This document is the front door to the deep-design set in `docs/plan/01`–`19`; it does not restate those docs in full, it sequences and indexes them.

**Serves requirement IDs:** all nine — PR-001 (universal intake), PR-002 (tracked game catalog), PR-003 (dossier generation), PR-004 (verifier queue), PR-005 (read-only asset/code indexing), PR-006 (inspiration graph), PR-007 (market radar), PR-008 (provider abstraction), PR-009 (revision history).

---

## 1. Vision & the four personalities

The Game Intelligence OS is Phoenix Feather Studios' **research memory, design compass, market radar, and implementation library** — a single Tauri 2 desktop app that captures the flood of inspiration arriving through tweets, videos, screenshots, Steam pages, itch pages, Roblox experiences, articles, code snippets, local assets, Godot scenes, Unity prefabs, and unfinished prototypes (Spec p. 2), preserves every source with provenance *before* it synthesizes anything, builds source-cited game dossiers that say **NA-with-a-reason** instead of guessing, runs an adversarial verifier that is rewarded for blocking false confidence, indexes the studio's own Godot/Unity/Roblox projects read-only, and maps external inspiration to internal projects, assets, and reusable code. It is explicitly **not a chatbot that summarizes a pile of links** (Spec p. 2); it is a claim ledger, source archive, studio memory, market radar, asset library, code catalog, and design-analysis tool.

The system must satisfy four personalities simultaneously — they are lenses on every feature, not separate modules (Spec §1, p. 3):

| Personality | Spec definition (p. 3) | What it forces in the build |
|---|---|---|
| **Research lab** | "investigates games and markets" | Bounded research agents over official APIs and tiered sources; produces drafts, never silent canonical writes. |
| **Evidence ledger** | "preserves sources and provenance" | Every `source_item` is stored with raw payload, snapshot, content hash, and access status *before* any synthesis. Nothing is ever lost — even on fetch failure. |
| **Design library** | "converts observations into reusable lessons" | Interpretive claims (loop quality, player fantasy, design lessons) are first-class and labeled, distinct from facts. |
| **Implementation bridge** | "maps those lessons to Godot, Unity, Roblox, internal assets, and reusable code" | The inspiration graph links external mechanics/styles/risks to internal projects/assets/code, with edges carrying evidence and approval state. |

---

## 2. Locked architecture at a glance

These are the binding platform decisions (full rationale in `19-adr-log.md`; process wiring in `02-architecture.md`). The spec leaves most of these as forks on p. 5; PR-005's MUST for day-one local indexing closes the frontend fork to Tauri, and the rest follow.

| Layer | Locked technology | Owner package | ADR |
|---|---|---|---|
| Desktop shell | Tauri 2 (Rust core), Windows first, cross-platform capable | `apps/desktop/src-tauri` | ADR-0001 |
| Frontend | React 19 + TypeScript + Vite + Tailwind v4 | `apps/desktop/src` | ADR-0001 |
| Core domain / orchestration / provider adapters | TypeScript | `packages/core` | ADR-0002 |
| Shared schemas (zod + JSON Schema, shared with Python) | TypeScript | `packages/shared` | ADR-0008 |
| Migrations / schema / seed | SQL | `packages/db` | ADR-0004 |
| Worker fleet (ingestion, parsers, OCR, embeddings, agents) | Python (uv) | `services/workers` | ADR-0002 |
| Database | PostgreSQL + pgvector (docker-compose dev; bundled local for distribution) | `packages/db` | ADR-0004 |
| Job queue | pg-boss (Postgres-backed): durable jobs, priority lanes, retries + jittered backoff, scheduling, idempotency, DLQ, cancellation, trace retention (§19.2) | `packages/core` + `services/workers` | ADR-0003 |
| Object storage | Local filesystem under app data dir (snapshots/media/raw); S3/R2 optional later | Rust + `packages/core` | ADR-0006 |
| Native file walker / hashing / OS-keychain / secret scanner | Rust (Tauri core), **read-only** | `apps/desktop/src-tauri` | ADR-0001/0002 |
| Search | Postgres FTS + pgvector hybrid first; Meilisearch/Typesense later | `packages/core` + `packages/db` | ADR-0007 |
| Extraction | Playwright + Mozilla Readability (policy-gated); Unstructured (Python) for docs/OCR | `services/workers` | ADR-0009 |
| Providers | Claude-first behind the adapter interface; OpenAI second; no agent depends on one SDK (PR-008) | `packages/core` | ADR-0005 |
| Secrets | OS keychain via Tauri; never in prompts, traces, logs, or responses | `apps/desktop/src-tauri` | ADR-0001 |

**Monorepo:** pnpm workspaces + a uv-managed Python project. `apps/desktop` (Tauri), `packages/core` (TS logic + orchestration + adapters), `packages/shared` (zod + JSON Schemas: `source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report`), `packages/db` (migrations + seed), `services/workers` (Python fleet). The shared-schema package is the cross-language contract that neutralizes TS↔Python drift (ADR-0008).

---

## 3. The non-negotiable principles

Eight principles from §1 (p. 3), each with its enforcement point (detailed in `01-mission-principles-correctness.md`). These override convenience everywhere.

| # | Principle | Enforcement |
|---|---|---|
| P1 | **Evidence before synthesis** | Ingestion persists a `source_item` before any agent runs; a dossier is a *view* over `claims` + `claim_sources`, never the source of truth. |
| P2 | **Agents propose; humans approve** | All agent writes land as drafts/patches; promotion to canonical requires an explicit human approval recorded in an audit trail. |
| P3 | **NA is valid; blanks are defects** | A field is either a scored claim or `NA` + one of the seven reason codes. Schema validation rejects blank required fields. |
| P4 | **Facts and interpretations are separate** | `claims.claim_type` ∈ {factual, interpretive, predictive, internal}; UI renders facts and interpretations in distinct lanes. |
| P5 | **Refreshability is mandatory** | Every mutable claim carries `last_verified_at` + `stale_after`; the Refresh Agent proposes patches, never overwrites approved truth. |
| P6 | **Slow correctness beats fast breadth** | The phased roadmap is binding: one reliable path before many fragile sources. |
| P7 | **Private studio data is protected** | The Rust walker is read-only (no project file changes after scan); external upload is opt-in; secrets never enter prompts/traces/logs/responses. |
| P8 | **Provider independence** | All LLM tasks route through provider adapters; no agent imports a vendor SDK. Claude-first/OpenAI-second is a locked *ordering*, not a coupling. |

**The product philosophy that resolves every ambiguity** (Spec p. 47): *evidence before synthesis; NA-with-reason beats blanks; facts vs interpretations vs predictions vs internal claims are separated; agents propose patches and humans approve canonical truth; refreshability on all mutable fields; the verifier is adversarial and rewarded for blocking false confidence; official APIs only — no consumer-UI automation, no scraping against terms, no paywall bypass; private studio data is read-only and opt-in to upload.*

> **The Final rule (Spec p. 47, verbatim):** *"When in doubt, store the evidence, mark the uncertainty, and make the verifier harsh."*

### The correctness primitives every claim inherits

These are the load-bearing data structures (full tables in `01` §5 and `09-data-model.md`): the **7-level confidence ladder** (`confirmed` → `very_likely` → `likely` → `speculative` → `unsupported` → `contradicted` → `NA`); the **7 NA reason codes** (`NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE`); the **6 source tiers** (Tier 0 internal primary → Tier 5 model inference, never canonical alone); and the **claim taxonomy** (factual / interpretive / predictive / internal). Every claim stores confidence, sources, verifier status, `first_seen_at`, `last_verified_at`, `stale_after`, and contradiction links.

---

## 4. The phased build path (Phase 0–6)

The sequencing is dictated by the Final Build Philosophy (Spec p. 47) and is **not negotiable for visible-feature reasons**:

> "The correct first milestone is **not** a magical all-knowing research agent. The correct first milestone is **a reliable evidence ledger that never loses a source**. The second milestone is **one narrow, excellent dossier pipeline**. The third milestone is **a verifier that protects the studio from unsupported confidence**." (p. 47)

This collapses to a memorable sequencing rule: **ledger first → one dossier pipeline → harsh verifier → then expand.** The verifier is *not* a polish-phase feature — it ships with the first dossier and gates Phase 1's exit.

| Phase | Theme | Spec deliverables (p. 28) | Serves | Exit gate (the thing that must be true) |
|---|---|---|---|---|
| **P0 — Evidence Ledger** | The ledger that never loses a source | Inbox, source_items, snapshots, object storage, basic extraction, status cards, job queue | PR-001 | A pasted URL creates a `source_item` instantly; a **forced** fetch failure leaves the source card present and correctly labeled; idempotent resubmit finds the existing source; snapshots/hashes survive restart; no secret in any payload/log/trace; the durable queue survives process kill. **No LLM calls in this phase.** |
| **P1 — One-Link-to-Dossier MVP** | One narrow excellent pipeline + harsh verifier | One game URL path, entity resolution, source expansion (single adapter), dossier draft, verifier, approval | PR-002/003/004/008/009 | One real Steam (or itch) URL flows capture → resolve → plan → expand(1 adapter) → claims → compose → **verify** → approve. Dossier has **no blank required fields** (NA-with-reason for unknowns; interpretations labeled). The verifier catches **every seeded** unsupported/contradictory/stale claim. Approval creates a canonical version + audit record; re-research yields a *patch*, not a silent overwrite. All LLM calls go through the adapter — swapping Claude↔OpenAI needs no agent change. |
| **P2 — Multi-Source Research** | Breadth of compliant sources | YouTube, X, screenshots, IGDB, articles → multiple evidence sources per dossier | PR-001, PR-003 (depth) | A dossier draws on ≥3 distinct compliant source tiers with correct per-source freshness; each adapter fails **safely and visibly** (quota/rate-limit/protected states reach the source card, never the dossier as fake data); contradictions route to the contradiction view. Adapters feed the **same** P1 pipeline — no second composer, no second verifier. |
| **P3 — Asset/Code Indexing** | The studio's own memory | Read-only Godot/Unity/Roblox indexers, asset/code libraries, privacy controls | PR-005 | Each engine sample project indexes with provenance/hash/license/dependency/privacy boundary; post-scan project files are **byte-identical** to pre-scan; no secret or raw private file leaves the local boundary without opt-in; catalogs are searchable. Independent data path; joins the dossier world at P4. |
| **P4 — Inspiration Bridge** | Connect external evidence to internal work | Inspiration graph, project links, prototype tasks, engine-specific implementation notes | PR-006 | An approved external claim links to an internal project/asset/code edge that shows its **evidence and approval state**; missing capabilities surface on the project page; **close** inspirations cannot be approved without ethical adaptation notes; engine notes are non-generic. Requires **both** P1 (approved dossiers) and P3 (internal catalogs). |
| **P5 — Market Tracking** | Humble signals, not prophecy | Scheduled refresh, stale alerts, comparable clusters, own-game Steamworks analytics when authorized | PR-007 | Scheduled refresh runs on its **own priority lane** (never preempting a user-pasted link), proposes patches, never overwrites approved truth, never erases old observations; stale claims badge and auto-schedule; comparables state similarity **and** difference basis; own-game analytics appear only for authorized owned apps under RBAC with keys server-side only. |
| **P6 — Hardening** | Trust, durability, scale-readiness | RBAC, audit, eval dashboards, exports, backups, collaboration, provider fallback | PR-004 (evals), PR-008 (fallback), PR-009 (audit) | Every §18 risk has a tested mitigation; dossier/market exports carry evidence table + bibliography; all seven entity types globally searchable; provider fallback works without agent changes; backup/restore recovers full state. Spans all prior phases. |

**Dependency rules that must not be violated** (full graph in `16-roadmap-phases-tasks.md` §3): P1 must not start until P0's sources survive a forced fetch failure; the verifier ships *with* the first dossier; P2 adapters emit the same `adapter-result` contract P1 consumes; P4 needs both P1 and P3; P5 reuses the P0/P1 freshness model and P2 signals; PR-008's adapter layer is built in P1 and only *extended* (fallback) in P6.

**Risk front-loading:** the three High risks (hallucinated dossiers, terms violation, secrets leakage) plus private-data exposure are all mitigated inside **P0–P1** — harsh verifier + claim ledger in P1, secret manager/scanner + read-only boundaries + official-API-only adapters from P0. See `17-risk-register-acceptance.md`.

---

## 5. How to use this plan — the doc map

Read top-down for understanding; for building, follow the phase you are in and pull the docs that phase touches.

**Read first, always (the foundation — everyone inherits these):**

| Doc | When to read |
|---|---|
| `00-master-plan.md` (this doc) | First. The single front door. |
| `01-mission-principles-correctness.md` | Before writing *any* code. The principles, confidence ladder, NA codes, tiers, claim taxonomy, and the per-claim metadata contract are the spine of the whole system. |
| `02-architecture.md` | Before scaffolding. The five-layer reference architecture collapsed onto one Tauri process, the IPC/sidecar seams, packaging. |
| `19-adr-log.md` | When you want to know *why* a stack choice was made (or want to reopen one). The decision record behind §2 above. |
| `09-data-model.md` | Before the first migration. Tables, DDL, the (beyond-spec) tables the roadmap needs, freshness-policy table. |

**By build phase (read alongside the corresponding `16` phase section):**

| Phase | Read these docs |
|---|---|
| **P0** | `03-ingestion-workflows.md` (intake + source state machines), `15-job-queue-orchestration.md` (pg-boss, budgets, lanes, DLQ), `12-api-spec.md` (`/sources`), `11-ui-spec.md` (Inbox, Evidence Library), `13-security-privacy-terms.md` (secrets, privacy modes). |
| **P1** | `05-agent-system.md` (the agent pipeline + Verifier runbook), `06-dossier-spec.md` (18-section dossier + field dictionary), `04-source-adapters.md` (the single first adapter + compliance), `10-search-rag.md` (retrieval foundation), `14-testing-eval-observability.md` (golden dossier + verifier evals — the P1 exit gate), `12-api-spec.md`, `11-ui-spec.md` (Tracked Games, Dossier View, Verifier Queue). |
| **P2** | `04-source-adapters.md` (the adapter fleet + per-adapter compliance checklists), `05-agent-system.md` (Source Expansion multi-adapter, Design/Market analysts as drafts), `10-search-rag.md` (hybrid retrieval, contradiction/freshness filters), `13-security-privacy-terms.md` (terms boundaries, vision no-private-person). |
| **P3** | `07-internal-library-indexers.md` (Godot/Unity/Roblox parsers, asset/code catalogs), `13-security-privacy-terms.md` (read-only audit, secret scanning, opt-in upload). |
| **P4** | `08-market-intelligence.md` is *not* this phase — read `05-agent-system.md` (Implementation Analyst, Asset/Code Linker), `06-dossier-spec.md` ("Lessons for Phoenix Feather" / "Asset/code implications" sections), `09-data-model.md` (inspiration_edges, projects, prototype_tasks), `11-ui-spec.md` (Inspiration Graph, Projects). |
| **P5** | `08-market-intelligence.md` (signal classes, comparables, market humility), `05-agent-system.md` (Market Analyst full, Refresh Agent), `15-job-queue-orchestration.md` (scheduled-refresh priority lane), `11-ui-spec.md` (Market Radar). |
| **P6** | `13-security-privacy-terms.md` (RBAC, audit, data boundaries), `14-testing-eval-observability.md` (eval dashboards, regression thresholds), `11-ui-spec.md` (Admin Settings), `12-api-spec.md` (`/settings/providers`), `17-risk-register-acceptance.md` (every mitigation must be tested). |

**Cross-cutting (consult as needed, any phase):**

| Doc | Use it for |
|---|---|
| `16-roadmap-phases-tasks.md` | The authoritative epic→task breakdown with per-task acceptance criteria, the dependency graph, the coverage matrix, and the ready-to-start P0 task list. This is the planning master that `00` summarizes. |
| `17-risk-register-acceptance.md` | The §18 definition-of-done crosswalk and the §29 risk register; consult at every exit gate. |
| `18-appendices-reference.md` | Agent prompts, JSON schemas, the Source Freshness Matrix (stale-after defaults), and the bibliography. |

---

## 6. Immediate next steps (after the repo scaffold lands)

The scaffold itself is task **0.1** in `16` §6. Once `pnpm -r build` and `uv sync` pass in CI, the first-day sequence to make the ledger *feel* alive — paste a URL, see a durable card — is:

1. **0.3 — Postgres + pgvector + migration runner.** docker-compose Postgres 16, `packages/db` migration runner, migration 0001 enables the `vector` extension.
2. **0.4 — `source_items` migration.** Exactly per the p. 19 DDL, plus indexes on `content_hash` and `canonical_url`; up/down reversible.
3. **0.5 — Freeze the shared contracts.** zod + JSON Schema for `source-item` and `adapter-result` in `packages/shared`; emit JSON Schema for the Python workers. (Freezing `adapter-result` now is what lets P2 add adapters without touching the P1 pipeline.)
4. **0.6 — Durable queue round-trip.** pg-boss in `packages/core`; Python consumer harness in `services/workers`; one no-op job with a durable id, idempotency key, and retry policy that **survives process kill**.
5. **0.9 — `POST /sources` Tauri command.** Create the `source_item` **synchronously, before any validation or fetch** (PR-001: "a source_item exists immediately"); assign an immutable id; set `privacy_mode` (default `local_only` for local paths). Empty/unsafe input is the *only* rejection.
6. **0.14 — Inbox UI.** Capture / batch paste / screenshot upload / local-path registration / tag / cancel / retry; a status card appears **instantly** on capture and shows live state.

After that loop is alive, fill in: **0.7–0.8** (Rust content-hashing, local object store, OS-keychain + secret scanner), **0.12–0.13** (extraction workers + the fetch/intake state machines wired to the queue with jittered backoff on 429/timeout), and **0.15–0.16** (source-card trust UI that explains "what failed / what's needed / what to do next", and the Evidence Library with raw-vs-extracted side-by-side). Close P0 with **0.18** — the unit/fixture/security test pass that *is* the P0 exit gate.

**Do not begin P1 (the first LLM call, the first agent, the first dossier) until the P0 exit gate is green** — specifically until a forced fetch failure provably leaves the source intact and visible. That ordering is the whole point of the plan.

---

## Open questions / TODO

These are the cross-doc decisions still open; each is owned by a downstream doc but surfaces here because it affects sequencing.

1. **First P1 adapter — Steam vs itch.io.** `16` recommends Steam for its richest structured field map (§20, p. 33); the spec mandates neither. Given the developer ships Godot/Unity/Roblox titles, **itch.io may be the more representative first path.** Decide before P1 entry. (Owner: `04-source-adapters.md`.)
2. **Canonical field name `last_verified_at` vs `last_checked_at`.** The principles table and Freshness Matrix use `last_checked_at`; the §2/§11 contract uses `last_verified_at`. One name must win across schema, shared types, and UI. (Owner: `09-data-model.md`.)
3. **Tier → max-confidence: hard constraint or advisory?** The couplings ("`confirmed` needs Tier 0/1", "Tier 5 never canonical alone") are *derived* from the tier table, not stated as rules. Confirm whether the Verifier enforces them or treats them as heuristics. (Owner: `05-agent-system.md` + `01`.)
4. **Beyond-spec tables the roadmap needs.** The p. 19–20 DDL omits `inspiration_edges`, `projects`, `prototype_tasks`, `missing_capabilities`, `market_signals`, `agent_runs`, `verifier_findings`, `approvals`, `index_runs`, and explicit revision tables for PR-009. Finalize in the data-model doc. (Owner: `09-data-model.md`.)
5. **P4/P5 release gating.** PR-006 (inspiration) and PR-007 (market) are **SHOULD**; all others **MUST**. Confirm whether a release can ship on the MUST core (P0–P3 + P6 hardening) with P4/P5 as fast-follow, or whether they must ship before any release.
6. **"Collaboration" depth (P6).** §17 lists collaboration as a P6 deliverable but the product is otherwise single-user. Decide: real concurrent reviewers vs. just multi-reviewer audit records. (Owner: product decision, reflected in `13`/`11`.)
7. **Eval dataset sourcing.** Golden dossier tests and verifier evals (the P1 exit gate) need curated evidence packs. No seed dataset is specified — producing the first golden pack is itself a P1 task that must be scheduled. (Owner: `14-testing-eval-observability.md`.)
