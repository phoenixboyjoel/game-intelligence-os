# Decisions Log

Product/scoping decisions resolved outside the per-doc ADRs (`19-adr-log.md` holds the
_architecture_ decisions). Each entry: the decision, the rationale, and where it is enforced.
These resolve the "Open questions / TODO" raised in `00-master-plan.md` §"Open questions".

---

## D-001 — First Phase-1 adapter: **Steam** (2026-06-14)

**Decision.** Phase 1's single "one-link-to-dossier" path targets **Steam store pages**.
itch.io becomes the first Phase-2 adapter.

**Rationale.** Phase 1's goal is _one reliable path_, not breadth. Steam has the richest,
most structured public field map (`app_id`, tags, reviews, current players, release state,
capsule/trailer assets) behind a documented API, and it already covers the majority of
Phoenix Feather's real reference games (Liar's Bar lane, co-op horror, party games). itch.io
pages are frequently custom/unstructured (a spec-noted failure mode) and would leave many
dossier fields `NA` — a weaker first exercise of the Dossier Composer + Verifier.

**Enforced in.** `04-source-adapters.md` (Steam = first concrete adapter), `16-roadmap-phases-tasks.md`
(P1 adapter = Steam; P2 adds itch.io/YouTube/X/IGDB/articles).

---

## D-002 — `last_verified_at` AND `last_checked_at` are both kept, with distinct meaning (2026-06-14)

**Decision.** The schema keeps **both** timestamps on every mutable claim/signal:

- `last_checked_at` — when the system last _observed/fetched_ the source. Freshness anchor;
  equals the adapter `fetched_at`; **drives `stale_after`**.
- `last_verified_at` — when a verifier or human last _confirmed_ the claim against its evidence.

**Rationale.** The spec uses the two names interchangeably, but they denote two real, separate
events (an automated re-fetch is not the same as a human/verifier confirmation). Collapsing them
would lose the ability to say "checked recently, but never human-verified," which the trust UI needs.

**Enforced in.** `09-data-model.md` (both columns on `claims`/`market_signals`), `packages/shared`
(`claim` schema), `11-ui-spec.md` (trust UI distinguishes "last checked" from "verified").

---

## D-003 — Tier → max-confidence is a HARD ceiling enforced by the Verifier (2026-06-14)

**Decision.** A claim's confidence label may not exceed the ceiling implied by its best
supporting **source tier**; the Verifier enforces this as a hard block (not advisory). Ceilings:

| Best supporting tier                                             | Max confidence                           |
| ---------------------------------------------------------------- | ---------------------------------------- |
| Tier 0 (internal primary) / Tier 1 (external primary/official)   | `confirmed`                              |
| Tier 2 (platform-derived: IGDB/Steam signals/YouTube/X metadata) | `very_likely`                            |
| Tier 3 (reputable secondary: press/interviews/postmortems)       | `likely`                                 |
| Tier 4 (community: reviews/forums/comments)                      | `speculative`                            |
| Tier 5 (model inference)                                         | `speculative`, **never canonical alone** |

Corroboration across multiple independent sources may _raise_ confidence within these bounds; it
may never push a claim above its tier ceiling.

**Rationale.** This is the operational form of the spec's tier table and the "harsh verifier"
mandate ("prefer unsupported/NA over plausible unsupported text"). Encoding it as a hard,
tunable rule prevents community/inference sources from masquerading as confirmed fact.

**Enforced in.** `05-agent-system.md` (Verifier runbook), `01-mission-principles-correctness.md`
(correctness model), a `confidence_ceilings` config/lookup (tunable; `09-data-model.md`).
Implemented in **Phase 1** (the Verifier ships with the first dossier) — no effect in Phase 0.

---

## D-004 — Release gating: MUST core first, P4/P5 are fast-follow (2026-06-14)

**Decision.** The v1 release target is the **MUST** core — P0 (ledger) + P1 (dossier+verifier) +
P2 (multi-source) + P3 (engine indexing) + P6 (hardening). **P4 (inspiration graph)** and
**P5 (market tracking)** — both `SHOULD` per PR-006/PR-007 — ship as post-v1 fast-follows.

**Rationale.** "Slow correctness beats fast breadth." Get capture → cited dossier → harsh verifier
→ read-only engine indexing correct and trustworthy before adding the SHOULD-tier breadth features.

**Enforced in.** `16-roadmap-phases-tasks.md` (phase gates), `17-risk-register-acceptance.md`.

---

## D-005 — Collaboration: single-user with reviewer-attributed audit, no real-time concurrency (2026-06-14)

**Decision.** v1 is single-user. The P6 "collaboration" deliverable is satisfied by
**reviewer-attributed approval/audit records** (every approval records its actor), not real-time
concurrent editing. Real multi-user concurrency is out of scope for v1.

**Rationale.** Phoenix Feather is a solo studio; the audit/approval model already carries actor
identity, so multi-reviewer history is free. Concurrent-editing infrastructure is YAGNI for v1.

**Enforced in.** `13-security-privacy-terms.md` (RBAC/audit), `09-data-model.md` (`approvals.approver`,
`audit_log.actor`).

---

## D-006 — Beyond-spec data-model tables are accepted as designed (2026-06-14)

**Decision.** The tables the roadmap needs that the spec's §11 DDL does not enumerate
(`projects`, `inspiration_edges`, `market_signals`, `prototype_tasks`, `missing_capabilities`,
`research_runs`, `agent_runs`, `patches`, `approvals`, `audit_log`, `data_boundaries`,
`provider_settings`, `source_policies`, `worker_jobs`, `dead_letter`, `cancellation`,
`freshness_policies`, `confidence_ceilings`) are accepted as the canonical schema, each marked
`-- beyond-spec` with a grounding rationale in the migration.

**Rationale.** The spec calls its DDL "representative … finalized through migrations." These tables
are required by sections the spec _does_ mandate (agents, inspiration graph, market radar, job
queue, security, freshness). `09-data-model.md` is the authority.

**Enforced in.** `09-data-model.md`, `packages/db/migrations/`.

---

## D-007 — First golden dossier pack is a Phase-1 task (2026-06-14)

**Decision.** The curated evaluation dataset (golden dossiers + seeded verifier traps) is built as a
**Phase-1 task**, not Phase 0. Seed it with 1–2 Steam games whose facts are externally known, plus
deliberately planted unsupported/contradictory/stale claims for the verifier evals.

**Rationale.** The golden-dossier + verifier evals ARE the P1 exit gate; they cannot exist before
there is a dossier pipeline to test. P0 has no LLM/dossier, so no eval dataset is needed yet.

**Enforced in.** `14-testing-eval-observability.md`, `16-roadmap-phases-tasks.md` (P1 task list).

---

## D-008 — Embedded PGlite as the dev/test/desktop database; server Postgres optional (2026-06-14, refines ADR-0004)

**Decision.** The "PostgreSQL + pgvector" decision (ADR-0004) stands, but it is delivered through a
`Db` driver seam (`packages/db/src/db.ts`) with two interchangeable drivers behind one interface:

- **PGlite** (`@electric-sql/pglite` + `@electric-sql/pglite-pgvector` + `pg_trgm` contrib) — Postgres
  compiled to WASM, in-process. The **default** for dev/test (in-memory) and the bundled **desktop**
  database (file-backed). No Docker, no server.
- **node-postgres** against a real PostgreSQL server — for power users / a shared instance.

Both run the _identical_ SQL migrations. `createDb()` selects the driver from `GIOS_DB_DRIVER`
(`pg` | `pglite`), defaulting to `pg` when `DATABASE_URL` is set, else `pglite`. `@gios/core`'s `pool`
is injectable (`setTestDb`) so services run against the embedded DB in tests.

**Rationale.** A single-user **desktop** app must not require end-users to install Docker/Postgres.
PGlite ships pgvector + pg_trgm and runs every migration (verified: all 8 migrations, HNSW indexes,
and plpgsql FTS triggers apply on PGlite). It also makes the ledger testable headlessly with no
external service. `gen_random_uuid()` is core (PG13+), so `pgcrypto` was dropped from 0001.

**Enforced in.** `packages/db/src/db.ts` (drivers + factory), `packages/db/src/migrate.ts`
(Db-based runner), `packages/core/src/db/pool.ts` (injectable handle), `0001_extensions.sql`
(no pgcrypto). Verified by `packages/db` + `packages/core` tests (15 passing) and the `migrate` CLI.

---

## D-009 — Phase-0 processing runs in an in-process TS worker; the Python fleet is for P1+ (2026-06-14)

**Decision.** The light, deterministic Phase-0 job processing (intake classification + the fetch
state machine) runs **in-process in TypeScript** (`packages/core/src/queue/worker.ts`), draining the
`worker_jobs` table via an atomic `UPDATE … FOR UPDATE SKIP LOCKED`. The spec's **Python worker
fleet** (`services/workers`) remains for the HEAVY P1+ work it was scoped for: extraction/OCR,
engine-file parsing, embeddings, and LLM agents.

**Rationale.** The default DB is embedded **PGlite** living _inside the Node process_ (D-008) — a
separate Python process cannot share it over the pg wire protocol. Phase-0 work is deterministic and
light (no LLM, no heavy parsing), so running it in TS shares the DB natively and is fully testable
with no Docker/Python. When a real Postgres server (or `@electric-sql/pglite-socket`) is used, the
Python fleet attaches for P1+. Both consume the SAME `worker_jobs` contract; the lane and error-
category vocabularies are mirrored across `lanes.ts` and `queue.py`.

**Enforced in.** `packages/core/src/queue/worker.ts` (claim/intake/fetch/retry/DLQ), the in-process
worker tick in `api/server.ts`. Verified by `worker.test.ts` (5) + `p0-exit-gate.test.ts` (5).

---

## D-010 — Native logic lives in a Tauri-free `gios-native-core` crate (2026-06-14)

**Decision.** The read-only native logic (gitignore-aware file walk, sha256 hashing, secret scan,
OS keychain) lives in `apps/desktop/native-core/` — a plain Rust library with **no Tauri
dependency**. `apps/desktop/src-tauri` depends on it by path and exposes thin `#[tauri::command]`
wrappers. Data ops (create/read sources) are **not** Rust commands — they go to the TS core HTTP API.

**Rationale.** Building the full Tauri shell to verify native logic costs minutes; the standalone
crate `cargo test`s in seconds. It also keeps the native core reusable and the trust boundary crisp
(native = capabilities; data = the API).

**Enforced in.** `apps/desktop/native-core/` (logic + 6 unit tests), `src-tauri/src/lib.rs` (thin
wrappers), `apps/desktop/src/lib/tauri.ts` (real `invoke`), `lib/api.ts` (data over HTTP). Verified
by `cargo test` (6 passing) and `cargo check` of the Tauri app (compiles).

---

## D-011 — Phase 1 wiring: deterministic dossier core + optional LLM enrichment; Claude via a raw JSON-Schema format (2026-06-14)

**Decision.** Phase 1 ("one link to dossier") ships with two deliberate seams:

1. **The dossier is correct + complete with NO LLM.** The Composer fills FACT cells from the claim
   ledger and writes NA-with-reason for unknowns; the Verifier's checks (unsupported fact, tier→
   confidence ceiling, contradiction, staleness) are **deterministic**. The provider is used _only_
   for the interpretive (Tier-5) enrichment cells, and only when `provider.isAvailable()` is true.
   No key ⇒ those cells stay NA and the dossier still verifies — honest, not blank.
2. **The real Claude adapter drives structured output via a raw JSON-Schema `format`, not the SDK's
   `zodOutputFormat` helper.** The project pins **zod v3**, while `@anthropic-ai/sdk`'s
   `zodOutputFormat` is typed against `zod/v4` internals (a hard TS incompatibility under our strict
   tsconfig). So the adapter converts the internal zod schema to JSON Schema (new shared helper
   `@gios/shared` `toJsonSchema`, `$refStrategy:'none'`), passes it as
   `output_config.format = { type:'json_schema', schema }` to `messages.create()` (model
   `claude-opus-4-8`, adaptive thinking, `effort:'low'` for frugality), extracts the text block, and
   **re-validates with the SAME zod schema** before returning. A refusal or non-conforming output is
   surfaced as `refused:true` → the agent maps it to NA (never fabricates).

**Rationale.** (1) honors the non-negotiables — evidence/verification never depend on a model, and
the studio can run the whole pipeline offline/frugal. (2) keeps PR-008 intact (the SDK import stays
the _only_ one, lazily loaded inside the concrete adapter) while sidestepping the zod-version trap
without downgrading the project to zod v4 or loosening tsconfig. The shared `toJsonSchema` keeps the
zod→JSON-Schema contract owned by `@gios/shared` (per CLAUDE.md), reusable by the OpenAI adapter.

**Enforced in.** `packages/core/src/providers/claude-adapter.ts` (raw-format structured output),
`packages/shared/src/to-json-schema.ts` (the helper), `packages/core/src/agents/composer.ts`
(`isAvailable()` gate + best-effort enrichment), `packages/core/src/adapters/index.ts`
(`makeP1Fetcher` — Steam routing, honest "no adapter yet" for the rest), `packages/core/src/api/server.ts`
(worker tick wired with the Steam fetcher + Claude provider). Verified by `p1-exit-gate.test.ts`
(G1–G5) + `pipeline-p1.test.ts` (4) and the full suite (**40 TS + 6 Rust = 46 passing**), ESLint
clean, all packages typecheck.

---

## D-012 — Phases 2–5 run in-process in TS (adapters/parsers/agents), the same pattern as P0/P1 (2026-06-14)

**Decision.** Everything in P2–P5 that needs the DB or a testable gate is implemented **in-process in
TypeScript** against embedded PGlite, extending the D-008/D-009 pattern rather than moving work to the
Python fleet (which stays the documented heavy-server alternative, honest stubs):

- **P2 adapters** (YouTube/X/IGDB/web-article/document) are TS modules mirroring `steam.ts` — a `Fetcher`
  (category-tagged failures, auth-gated → `blocked_auth`) + a pure `parse*` over the snapshot →
  `AdapterFact[]` (per-fact tier + Appendix-C freshness). Routed by `makeP1Fetcher` + the extractor's
  platform switch. Multi-source attaches to one game via **Source Expansion** carrying `entity_id`
  through the job chain; the composer aggregates per field, records cross-source `claim_contradictions`
  on genuine scalar conflicts (arrays unioned), and lists every sourced claim in the evidence table.
- **P3 engine parsers** are pure TS functions over a read-only `IndexedFile[]` produced by a TS
  `readOnlyWalk` (sha256 + secret scan); `index-service` persists rows, runs a **pre/post hash audit**
  (PR-005), blocks secret-bearing files (a safety-net asset row guarantees the block even when no
  engine parser claims the file), and skips unchanged files (hash diff). The Rust `native-core` walker
  remains the production native equivalent.
- **P4/P5** are TS services/agents over the existing 0005/0006 schema; migration `0009` adds
  `dependency_edges` + `upload_blocked`/`capability_tags` columns.

Two pipeline refinements were required for refresh (P5): the resolver's `claim_ledger_hash` now hashes
the **actual ledger** (so a changed ledger recomposes a new version, an unchanged one dedupes), and the
extractor's resolve fingerprint includes the **snapshot content hash** (so a refresh's new observation
re-resolves + recomposes instead of being deduped). Both are backward-compatible (P0–P4 suites stayed
green).

**Rationale.** Keeps every exit gate headlessly testable with no Docker/Python (the whole reason for
D-008/D-009), preserves the non-negotiables in deterministic code (fail-safe, NA-with-reason,
read-only, secret-block, humility, append-only refresh, public/private wall), and keeps PR-008 intact
(LLM only behind the provider seam; the leaf parsers/adapters import no vendor SDK). The 3 engine
parsers + fixtures were authored by a parallel subagent workflow against a fixed `index-base` contract,
then integrated + gate-tested here.

**Enforced in.** `packages/core/src/adapters/*` (P2 + steamworks), `packages/core/src/indexers/*`
(P3), `packages/core/src/agents/{source-expansion,analysts,vision,linker,implementation-analyst,refresh}.ts`,
`packages/core/src/services/{search,catalog,inspiration,market}.ts`, `packages/db/migrations/0009_index_graph.sql`.
Verified by `p2`/`p3`/`p4`/`p5-exit-gate.test.ts` + `p2-components.test.ts` + `review-fixes.test.ts`
and the full suite (**65 TS + 6 Rust = 71 passing**), ESLint + Prettier clean, all packages typecheck.
An adversarial-review workflow then hardened P2–P5 (YouTube key → header not URL; comparable evidence
accumulates on re-record; inspiration edges reject phantom evidence-claim ids; vision inferences carry
claim_sources; extractor is retry-idempotent via a content-dedup guard; IGDB search sanitized; the
inspiration-edge approval endpoint + the /assets, /code-blocks, /market/signals, /projects/{id}/index
routes wired into the HTTP server). Remaining review findings (data-boundary DB reads, source-capture

- RBAC-denial audit rows) are **Phase 6 (Hardening)** scope, not P2–P5 regressions. **Phases 0–5 green;
  only Phase 6 remains.**

---

## D-013 — Phase 6 (Hardening) completes the program; security/export/search/backup/fallback in TS (2026-06-14)

**Decision.** Phase 6 ships as in-process TS services on the existing schema (no new migration): the
data-boundary guard now READS the DB (`source_items.privacy_mode` / `projects.default_boundary` /
`data_boundaries` overrides) and is the enforced egress chokepoint (P6-T3, closing the review's
TODO); an `audit` helper records canonical/config changes (provider-config + secret-rotation wired
through `postConfigureProvider`, which stores ONLY a `keychain://provider/<key>` handle, never the raw
key); `export` produces a dossier/market pack with evidence table + bibliography; `global-search`
covers all seven entity types (source/claim/game/mechanic/asset/code/project); `backup`/`restore` do a
logical JSON snapshot via `json_agg` + `json_populate_recordset` (type-agnostic, ids/FKs preserved);
the registry's `completeWithFallback` adds Claude-first provider failover on refusal/error (PR-008
extension, no agent change); `eval-suite` is a regression gate over the live ledger; `observability`
exposes the dashboard metrics.

**Rationale.** Same headless-testable posture as every prior phase (D-008/D-009/D-012) — the whole
program runs + tests on embedded PGlite with no Docker. The §18 risk mitigations are now enforced in
code (egress block, secret-never-stored, audit, eval gate) and tested, satisfying EXIT GATE P6.

**Enforced in.** `packages/core/src/services/{data-boundary,audit,export,global-search,backup,eval-suite,observability}.ts`,
`packages/core/src/providers/registry.ts` (`completeWithFallback`), `packages/core/src/api/handlers.ts`
(`postConfigureProvider`). Verified by `p6-exit-gate.test.ts` (G1–G5 + eval) and the full suite
(**71 TS + 6 Rust = 77 passing**), ESLint + Prettier clean, all packages typecheck. **The entire
P0–P6 roadmap is green; the program's spec-defined phases are complete.**

---

## D-014 — Default LLM access is the user's Claude Code login (no API key); API key is a fallback (2026-06-14)

**Decision.** The Claude-first default provider is a new `claude_code` adapter
(`providers/claude-code-adapter.ts`) that drives Claude through the locally-installed `claude` CLI in
headless mode (`claude -p --output-format json`) — i.e. the studio plugs into Claude via the user's
Claude Code / subscription login, with **no Anthropic API key to paste or store** (the user's explicit
request). Registry order is now `claude_code` (priority 0) → `claude` (API key, used only if one is
configured) → `openai`. The adapter converts the internal zod schema to JSON Schema, instructs
JSON-only output, and re-validates against the same schema; a refusal / non-JSON / auth failure
surfaces as `refused:true` → the agent maps it to NA (never fabricated). On an AUTH failure it backs
off (`isAvailable()` → false) and prints a one-time hint, so the studio settles into honest
deterministic-only dossiers rather than spawning a failing CLI every compose.

**Reality check (verified 2026-06-14).** The adapter + parser are correct against the REAL CLI
envelope (`{is_error, api_error_status, result, usage.input_tokens, total_cost_usd}`). However,
**headless `claude -p` does not use the interactive subscription OAuth login** — a live probe returned
`401 Invalid authentication credentials`. Anthropic gates non-interactive/programmatic use behind an
API key OR a `claude setup-token` long-lived, subscription-backed token (Pro/Max plan, not pay-per-token
API). So to activate enrichment with no API key the user runs **`claude setup-token` once**; until then
GIOS composes deterministically (facts + verification need no model; interpretive cells stay NA — all
non-negotiables hold). The probe ran inside a Claude Code agent sandbox (which exports a relay
`ANTHROPIC_BASE_URL`), so the live call could not be fully verified from here; in a normal terminal
with `setup-token` (or a key) it uses Claude.

**Enforced in.** `packages/core/src/providers/claude-code-adapter.ts` (the adapter, injectable runner),
`providers/registry.ts` (Claude-first incl. `claude_code`; `completeWithFallback` still failovers),
`api/server.ts` (CLI entry uses `selectAdapter()` → picks `claude_code` when the CLI is present, logs
availability). Verified by `claude-code-adapter.test.ts` (6, hermetic via an injected runner incl. an
end-to-end compose with NO `ANTHROPIC_API_KEY`) + the full suite (**77 TS + 6 Rust = 83 passing**),
ESLint + Prettier clean, all packages typecheck.

---

## D-015 — Tauri desktop bundle: a single-file core sidecar the Rust app spawns (2026-06-14)

**Decision.** The desktop app is self-contained: the Rust core SPAWNS the TS core API on launch and
stops it on exit (02-architecture §9.2). The core is esbuild-bundled to one file
(`pnpm -F @gios/core build:bundle` → `packages/core/dist/gios-core.cjs`, ~400 KB) with the **SQL
migrations embedded** (read at build time, injected via `@gios/db` `useEmbeddedMigrations` — so the
single file carries the schema; `config.ts` now tolerates a bundle's absent `import.meta.url`). The
native/WASM deps stay external (`@electric-sql/pglite*`, `pg`, `pg-boss`, `@anthropic-ai/sdk`) and
resolve from `@gios/core`'s node_modules (it now declares pglite directly). `src-tauri/core_sidecar.rs`
resolves the entry (`GIOS_CORE_JS`/`GIOS_CORE_CMD` → dev `packages/core/dist` → prod beside the exe),
skips if a core is already listening or `GIOS_CORE_NO_SIDECAR=1`, and fails tolerantly (the WebView's
"core unreachable" state) — never crashing. `tauri.conf.json` before-commands build the bundle for
both dev and release; real app icons were generated (`tauri icon`).

**Reality check (verified 2026-06-14).** Frontend prod build (`vite build`) green; the bundled core
**boots and serves** (`node dist/gios-core.cjs` → `/health` 200, `/sources` 200, embedded migrations
applied, `provider=claude_code`); `cargo check` of the Tauri app (with the sidecar + lifecycle) green;
icons generated; `tauri.conf.json` valid. NOT verifiable from this headless agent: the actual windowed
app and the `.msi`/NSIS installer (`pnpm -F @gios/desktop tauri build`) — those must be run on the
desktop. PROD packaging still needs the external node_modules (pglite wasm etc.) shipped as Tauri
`bundle.resources` beside the bundle + Node available on the host; `core_sidecar.rs` already looks for
`resources/core/gios-core.cjs`, so that step is wiring + an installer test.

**Enforced in.** `packages/core/build-bundle.mjs`, `packages/core/src/api/server.ts` (`bootStandalone`),
`packages/db/src/{migrate,config,index}.ts` (embedded migrations), `apps/desktop/src-tauri/src/{lib,core_sidecar}.rs`,
`apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/icons/*`. Verified by the boot smoke
above + the full suite still green (**77 TS + 6 Rust = 83 passing**), typecheck + lint + format clean.

## D-016 — Python heavy-worker fleet: a cross-language contract test guards schema parity (2026-06-14)

**Decision.** The Python fleet (`services/workers`, uv-managed, intentionally not a pnpm package) is
the _heavy-server_ alternative to the in-process TS worker (D-009) — it consumes the `worker_jobs`
dispatch table for production scale (real Postgres) while the embedded path stays the default. Its
job for now is to prove **provider independence at the language seam**: the workers validate against
the SAME JSON Schemas `@gios/shared` emits (non-negotiable #9 / the "emit from `packages/shared`, do
not hand-duplicate" rule), so a contract drift surfaces as a test failure rather than a silent
divergence. `tests/test_contract.py` (4 tests) asserts all six schemas are emitted, a valid
`adapter-result` fetch payload passes, a malformed one is rejected, and an unknown `job_type` is
rejected. Config now resolves the repo root correctly (`parents[4]`, not `[3]` — the earlier value
pointed at `services/packages/...`); ruff ignores the intentional-pattern rules (B905/TID252/N818/
B027/UP046) + E501 (the formatter owns width).

**Reality check (verified 2026-06-14).** `uv run pytest -q` → **4 passed** against the freshly emitted
`packages/shared/dist/schema/*.json`. The fleet's queue-consumer loop itself (the `SELECT … FOR UPDATE
SKIP LOCKED` drain) is still the honest stub from the scaffold; only the contract layer is verified —
the in-process TS worker remains what actually runs P0–P6.

**Enforced in.** `services/workers/src/gios_workers/{config,schemas}.py`, `services/workers/pyproject.toml`,
`services/workers/tests/{conftest,test_contract}.py`.

## D-017 — UI polish: the read screens fetch real core endpoints; the global capture bar is wired (2026-06-14)

**Decision.** The four catalog/queue screens that were `ScreenScaffold` stubs now fetch live data from
the core API and render honest states. A shared `useResource<T>` hook + a `<DataStates>` component keep
every list honest (UI-spec §6): a blank list always explains itself — **core-unreachable**, an **error**,
or **genuinely empty** — never an ambiguous void. Wired: Asset Library (`GET /assets`), Code Library
(`GET /code-blocks`), Verifier Queue (`GET /verifier-queue`, empty = SUCCESS state), Market Radar
(`GET /market/signals` per game entity — signal cards ALWAYS show source/freshness/confidence, never an
invented sales figure, §10 humility). The **global capture bar** (`<CaptureBar>` in `app.tsx`) is now
live: it POSTs to `createSource` and — per §19.1 "**Never reject at paste time**" — never validates or
blocks; anything that isn't an `http(s)://` URL is captured as a note, and even a non-ok envelope is
surfaced (the source still exists with a labeled state, PR-001). The job/cost indicator (§19.2) remains
a placeholder (needs the job-trace WebSocket stream).

**Reality check (verified 2026-06-14).** `pnpm -C apps/desktop build` (tsc --noEmit && vite build) green;
all four endpoints confirmed present in `server.ts`; full suite still **77 TS + 6 Rust = 83 passing** +
4 Python; ESLint + Prettier clean (a Node-script globals block was added to `eslint.config.js` so the
esbuild bundler `.mjs` lints clean). NOT verifiable headless: the rendered window + live capture round-trip
against a running sidecar — those run on the desktop.

**Enforced in.** `apps/desktop/src/app.tsx` (`CaptureBar`), `apps/desktop/src/lib/{api,use-resource}.ts`,
`apps/desktop/src/components/data-states.tsx`, `apps/desktop/src/screens/{asset-library,code-library,verifier-queue,market-radar}-screen.tsx`,
`eslint.config.js`.

## D-018 — Production installers built: self-contained MSI + NSIS; Node is a host prerequisite (2026-06-15)

**Decision.** The desktop app now builds real Windows installers — `pnpm -F @gios/desktop tauri build`
produces both `Game Intelligence OS_0.0.0_x64_en-US.msi` (WiX, ~11 MB) and `…_x64-setup.exe` (NSIS,
~7.9 MB) under `apps/desktop/src-tauri/target/release/bundle/`. To get there:

- **Packaging completeness.** `build-bundle.mjs` externals were narrowed to just the genuinely
  unbundleable deps: `@electric-sql/*` (ships its own .wasm/.data, loaded by a dynamic import) and
  `@anthropic-ai/sdk` (dynamically imported by the API-key fallback only). `pg`/`pg-boss` (statically
  imported in the boot graph) are now INLINED so a shipped app never crashes on a missing `require`.
- **Resource staging.** `apps/desktop/scripts/stage-core.mjs` copies `gios-core.cjs` + the two zero-dep
  `@electric-sql` packages (full dirs minus `*.map`; 20.9 MB) into `src-tauri/resources/core`;
  `tauri.conf.json bundle.resources: ["resources/core/**/*"]` ships them, and `beforeBuildCommand`
  runs `build:bundle && stage:core && build` (via **`corepack pnpm`** — bare `pnpm` is not on this
  machine's PATH; corepack is, so Tauri's shell resolves it).
- **Prod path + writable state.** `core_sidecar.rs` probes the Tauri `resource_dir()` for the entry and
  runs it from beside its `node_modules` (so Node resolves the staged pglite). `lib.rs` passes the
  Tauri `app_data_dir()`; the sidecar roots ALL writable state there — `GIOS_DB_DIR=<data>/db` AND
  `GIOS_OBJECT_STORE_DIR=<data>/object-store` — and `create_dir_all`s both, so nothing writes under the
  read-only install dir.

**Verified (2026-06-15).** Both installers built (WiX `candle`/`light` + NSIS `makensis`, all cached in
`%LOCALAPPDATA%\tauri`). The staged core was copied to an **isolated temp dir with no ancestor
node_modules** and booted as the sidecar does: `/health` 200, a `POST /sources` URL capture fetched via
the live Steam adapter and **wrote its snapshot into the injected object-store dir** (NOT cwd) — proving
PGlite loads from the staged sibling modules and the read-only-install-dir hazard is closed. Full gate
re-run green: **77 TS (72 core + 5 db) + 6 Rust**, ESLint + Prettier clean, `cargo check` clean.

**Adversarial review + fixes.** A 5-lens review workflow (12 agents) found 4 real defects, all fixed
here: (HIGH) the object store fell back to cwd — fixed by injecting `GIOS_OBJECT_STORE_DIR`; (MED) the
new `stage-core.mjs` failed `prettier --check` — reformatted; (MED) a `claude-adapter.ts` comment
falsely claimed the Rust core injects `ANTHROPIC_API_KEY` from the keychain — corrected, and a
missing-SDK now raises a clear one-time notice instead of a swallowed `ERR_MODULE_NOT_FOUND`; (MED) the
sidecar needs `node` on PATH — see prerequisite below; `core_sidecar.rs` now logs a specific
install-Node hint on a not-found spawn.

**Known prerequisite (deliberate, not a bug).** The shipped sidecar runs `node gios-core.cjs`, so the
host needs **Node.js ≥20 on PATH** (true on this single-user studio machine). 02-architecture §9.1's
fully self-contained alternative — ship a Node runtime as a Tauri `externalBin` sidecar or compile a
single-file SEA — was deliberately deferred (it adds ~30 MB + a per-platform binary download and can be
added later without rework). For GIOS's single-user scope, documenting the Node prerequisite + a clear
"install Node" error is the right v1 trade.

**Enforced in.** `packages/core/build-bundle.mjs`, `apps/desktop/scripts/stage-core.mjs`,
`apps/desktop/src-tauri/{tauri.conf.json,src/core_sidecar.rs,src/lib.rs}`, `apps/desktop/package.json`,
`packages/core/src/providers/claude-adapter.ts`.

## D-019 — Phase 7 "Activate the Loop": the research/verify/approve loop is reachable over HTTP (2026-06-15)

**Decision.** A post-installer deep-dive found GIOS was "green at the test level but not walkable in the
app" — the most important user-facing endpoints were `NOT_IMPLEMENTED` stubs and a fleet of built+tested
agents was never invoked by the live worker. Phase 7 (the first of a P7–P10 "from green to daily-driver"
track, set via `/goal`) closes the API seam:

- **`POST /games/{id}/research`** (was a stub) — refuses an unknown game (404), records a `research_runs`
  row (now correctly transitioned to `completed_draft` after the synchronous dispatch, not orphaned in
  `running`), broadens sources, and recomposes. `mode:'resume'` is honestly rejected (no paused-run
  producer exists yet) rather than silently starting a new run.
- **One capture → multi-source dossier** — the live `entity-resolver` now auto-calls
  `planExpansion`+`enqueueExpansion` on a PRIMARY resolution (guarded by `!job.entity_id` so expansion
  sources never re-expand). Plan is **official-first/IGDB-only**: a blind-guess Wikipedia source was
  trialed and removed — real wiki pages carry a `" - Wikipedia"` title suffix and no VideoGame JSON-LD,
  which manufactured a spurious `identity.title` contradiction that blocked approval (adversarial-review
  finding). A credential-free encyclopedic source needs a same-subject guard first (deferred).
- **`POST /claims/{id}/review`** (was a stub) — approve/reject/mark_na/request_source/refresh, each
  audited. **approve is gated**: it refuses (`POLICY_BLOCKED`) while the field has open critical/high
  verifier findings unless an explicit override reason is supplied (mirrors `postApproveDossier`) — so
  "approve" is not a backdoor that silently clears blockers. `request_source` activates Source Expansion
  on the `verifier_blocking` lane; `refresh` activates the Refresh agent (a new observation, never an
  overwrite). Reviewing a claim resolves its field's open findings.
- **`POST /settings/providers` routed**; `selectAdapter` now reads `provider_settings` but PRESERVES the
  built-in Claude-first order (toggles/​demotes only) so the keyless `claude_code` default is never
  dropped or out-ranked when an Admin configures the API-key `claude` (D-014 guarantee). Added
  `GET /metrics`, `POST /backup`/`/restore` routes + the missing dev-context scopes.
- **Orphaned agents:** **vision** wired into `processExtract` for screenshot sources; **refresh** +
  **source-expansion** wired via the review actions + resolver. The **Design/Market analysts** were NOT
  wired into compose — doing so was both redundant (the composer already enriches interpretation cells
  via the provider) and harmful (their unconstrained `field_path` poisoned FACT cells / spuriously
  contradicted verified facts — the review's HIGH finding); the composer's fact read is now scoped to
  `claim_class='factual'` (non-negotiable #3 enforced in code). The standalone analysts remain for a
  future design-library surface. The **Asset/Code linker** is deferred to where it belongs — the Projects
  surface (P8) once a real project is indexed (P10); wiring it now would be a no-op (no internal projects).

**Verified (2026-06-15).** New `p7-exit-gate.test.ts` (G1–G4) drives the loop OVER HTTP (fetch against the
real node:http server, not direct handler calls): G1 one capture → ≥2 tiers (Steam+IGDB) with no manual
expansion; G2 provider config round-trips without echoing/storing the key; G3 approve is refused over an
open high finding then succeeds with an override (resolving the finding, audited as `override`); G4
research starts a run + unknown game = 404. Full gate: \*\*77 TS (72 core + 5 db) + 4 P7 = 81 TS, + 6 Rust

- 4 Python\*\*, typecheck + ESLint + Prettier clean. A 5-lens / 18-agent adversarial review found 7 real
  defects; 6 fixed here, 1 deferred with rationale.

**Known gap (deferred to P8).** A genuine cross-source CONTRADICTION finding has `field_path=null`, so it
cannot be cleared through `POST /claims/{id}/review` (which keys resolution on the claim's field) — only
the `postApproveDossier` override escapes it. The Verifier-Queue resolution UI in P8 will add a
finding-id-keyed `resolve_contradiction` action that also closes the `claim_contradictions` edge.

**Enforced in.** `packages/core/src/api/{handlers,server}.ts`, `packages/core/src/agents/{entity-resolver,
source-expansion,refresh,composer,extractor}.ts`, `packages/core/src/providers/registry.ts`,
`packages/core/test/p7-exit-gate.test.ts`.

## D-020 — Phase 8 "The Product Surface": all 11 screens real; the app is walkable (2026-06-15)

**Decision.** The 5 remaining `ScreenScaffold` stubs are now real, backed by new read/list endpoints, so
capture → dossier → approve → inspiration edge is walkable from the UI:

- **Dossier View** (flagship) renders every section's field cells with the §2 trust cluster
  (`ConfidenceBadge` + an NA badge that ALWAYS shows a reason — generic codes via `NaReason`, the
  composer's field-specific §22 codes humanized inline, never a bare blank, non-negotiable #2), a
  fact/interpretation lane split, whole-version **Approve** (with override-reason on a verifier block),
  and per-claim review actions. New `GET /games/{id}/dossier` (by-game lookup; the route is by game).
- **Tracked Games** (new `GET /games`) — the spine: catalog → research state → trigger research → open
  dossier. **Verifier Queue** gained a resolve action (new `POST /verifier-findings/{id}/resolve`) that
  CLOSES the P7-deferred gap: a contradiction finding (field_path=null) is now resolvable — the verifier
  stamps each contradiction finding with its edge's `claim_id` so resolution closes ONLY that edge (not
  the game's other contradictions), idempotently, audited as an override. **Projects** (new `GET`/`POST
/projects`, create-only) register + read-only index. **Inspiration Graph** (new `GET
/inspiration-edges`) approve/reject with the ethical-note gate. **Admin Settings** provider config
  (keys write-only → keychain, never displayed) + a live metrics dashboard. The shell's hardcoded
  "Jobs: idle · $0.00" is now a **live `JobIndicator`** polling new `GET /jobs/summary`; the capture bar
  gained **drag-and-drop** (URL/text/text-file).

**Verified (2026-06-15).** `p8-exit-gate.test.ts` (G1–G4) drives the new endpoints + contradiction
resolution over real HTTP; all 11 screens compile (tsc + vite). **80 core + 5 db = 85 TS + 6 Rust + 4
Python green**, lint/format clean. A 9-agent/4-lens adversarial review found 5 real defects; ALL fixed:
(HIGH) contradiction-resolve closed every game edge → now scoped per-finding-edge + idempotent; (HIGH)
Dossier View blanked field-specific NA codes → now always shows a reason; (MED) per-claim review
targeted `claim_ids[0]` which wasn't the displayed claim → composer now orders `claim_ids` strongest-
first; (LOW) `registerProject` upsert silently overwrote → now create-only with a clear collision error.

**Enforced in.** `packages/core/src/api/{handlers,server}.ts`, `packages/core/src/agents/{verifier,composer}.ts`,
`apps/desktop/src/lib/api.ts`, `apps/desktop/src/app.tsx`, `apps/desktop/src/screens/*` (dossier-view,
tracked-games, verifier-queue, projects, inspiration-graph, admin-settings), `packages/core/test/p8-exit-gate.test.ts`.

## D-021 — Phase 9 "Trust & Resilience": authenticated, recoverable, durable for daily use (2026-06-15)

**Decision.** Make GIOS trustworthy to run every day:

- **Loopback auth.** The Rust core mints a per-launch session token (uuid) and picks a FREE ephemeral
  port; it spawns the core on that port with the token injected (`GIOS_SESSION_TOKEN`) and hands the
  WebView both the token and the base URL via Tauri commands (`gios_session_token`, `gios_core_base`).
  `server.ts` requires `Authorization: Bearer <token>` on every data route (401 otherwise); `/health`
  stays open for the supervisor. The WebView sends the Bearer on every call. Dev `serve` (token-less,
  fixed 8787) stays open for convenience. **Why ephemeral ports:** the review found that a FIXED port
  let the app silently ADOPT a core it didn't spawn (a leftover dev serve or a hostile pre-binder),
  which carries no token → auth bypass. Choosing a fresh free port per launch + telling the WebView
  that exact base eliminates fixed-port squatting entirely (the app only ever talks to the core it started).
- **Graceful shutdown (no DB corruption).** The sidecar handles SIGTERM/SIGINT AND parent-closed-stdin
  → `server.close()` + `db.close()` (PGlite flushes). `core_sidecar.rs` `stop()` drops the child's
  stdin to signal, waits ~3s polling, and only hard-kills as a last resort — replacing the prior SIGKILL
  that risked an unflushed write.
- **Sidecar supervision.** A Rust watcher thread reaps + respawns a dead core with backoff, so a
  transient crash self-heals instead of leaving the UI 'core unreachable'.
- **Non-lossy backup.** `backupAll`/`restoreAll` now carry the content-addressed object-store blobs
  (base64 by URI), not just DB rows (the D-018 HIGH). Restore writes blobs back via `restoreObject`,
  which validates each URI against the strict store grammar (`<2hex>/<64hex>.<ext>`) — so a tampered
  backup key (e.g. `object-store://../../evil`) is REJECTED + skipped, never written outside the store
  (the review's HIGH path-traversal, fixed; the same guard hardens `getObject`).

**Bundled Node — DEFERRED (honest call).** The goal's resilience criterion is "survives kill/restart
without data loss," which is met by graceful shutdown + the durable app-data DB — NOT by bundling Node.
Shipping a per-platform Node runtime (externalBin/SEA, ~30 MB + a binary download per target) is a
distribution enhancement for non-dev machines; Joel's machine has Node, and the clear node-not-found
error + documented prerequisite (D-018) cover the UX. Recorded as the remaining self-contained-installer
step, consistent with D-018.

**Verified (2026-06-15).** `p9-exit-gate.test.ts` G1–G4 (auth 401/200 + health open; backup→wipe→restore
recovers the snapshot blob; file-backed DB survives close→reopen; restore rejects a traversal URI).
**84 core + 5 db = 89 TS + 6 Rust + 4 Python green**, cargo check + tsc + vite + lint + format clean. A
4-lens/11-agent adversarial review found 3 real defects (2 the same path-traversal from 2 lenses, 1 auth
adoption); ALL fixed here.

**Enforced in.** `apps/desktop/src-tauri/src/{lib,core_sidecar}.rs`, `apps/desktop/src-tauri/Cargo.toml`,
`packages/core/src/api/server.ts`, `packages/core/src/services/backup.ts`,
`packages/core/src/storage/object-store.ts`, `apps/desktop/src/lib/{api,tauri}.ts`,
`packages/core/test/p9-exit-gate.test.ts`.

## D-022 — Phase 10 "Dogfood": indexed a real engine project end-to-end (2026-06-18)

**Decision.** Prove the cross-project intelligence thesis on Joel's _actual_ work, not just a fixture, and
close the last gaps a real corpus exposed:

- **Real dogfood (Bonesmash, Godot).** `scripts/dogfood-index.ts` is a RUN (not a hermetic test) that
  read-only indexes a sibling real project. Recorded run over **Bonesmash** (`engine=godot`,
  `filesSeen=117`, `assetsWritten=33`, `codeBlocksWritten=13`, **`readOnlyVerified=true`** — the pre/post
  hash audit (PR-005) confirmed every project file is byte-identical after the scan, **`secretsFound=2`**).
  The 2 secret hits were caught by the pre-summarize scanner and their bodies withheld (§5.4); the run
  reports only the _count_ and redacted rule ids — the raw secrets are never printed, logged, or stored
  (non-negotiable #7). **Action item for Joel:** two files in Bonesmash tripped the secret scanner — worth
  a glance to confirm they're false positives or move them to a keychain/.env (the index withholds them
  either way). Sibling-project survey: Bonesmash = Godot (indexable, chosen); Dealer's Choice = docs-only
  (no engine tree yet); Fur-ever Yours = Unity with ~5,945 `.cs` (out of dogfood scope this pass).
- **itch.io adapter (no dead-route).** The classifier already routed `itch.io` links, but no fetcher case
  existed → an indie/itch capture silently dead-routed. `makeP1Fetcher` now routes `itch_io` to the
  credential-free web adapter (public HTML + OpenGraph/JSON-LD), and `webArticleTier` tiers
  `itch.io`/`gamejolt.com` as **tier_1** — a first-party storefront is a PRIMARY source, exactly like a
  Steam page (it was under-tiered to the tier_3 default, capping confidence on legitimately primary indie
  facts; this also re-aligns with `classify.ts`, which already tiered itch.io tier_1).
- **Capability matcher precision + canonical-node fix.** The keyword matcher (`capabilityTagsFor`) is the
  provider-free floor for capability tagging (true semantic/embedding matching is the next step and needs a
  provider). The dogfood exposed two defects, both fixed: (1) a coarse term mis-tagged a `DialogueParser`
  as `movement` off a stray "run" — every pattern now requires a capability-SPECIFIC token (engine idioms
  like `move_and_slide`/`navmesh`/`AudioStreamPlayer`), and a precision assertion guards it; (2) a trailing
  `\b` on each group meant the canonical engine node names (`CharacterBody2D`, `AudioStreamPlayer2D`,
  `CollisionShape2D`) — which append a `2D`/`3D`/camelCase suffix — would never match, silently dropping
  real audio/physics/animation/input/movement edges. The trailing `\b` was removed (short common words keep
  inner `\b…\b`), the tag set expanded to 15 (added audio/animation/physics/input/shader/minigame), and a
  G4 test pins both behaviours (fires on node names; a bare "run" still does NOT tag movement).
- **Linker cites only standing evidence.** `runAssetCodeLinker` now selects `AND claim_class = 'factual'
AND state IN ('approved','supported')` — an inspiration edge may be backed ONLY by an approved or
  verifier-supported factual claim (PR-006 / non-negotiable #1). A `proposed`/`rejected`/`contradicted`/
  `stale` claim is not evidence and is never cited. The edge stays `proposed` (agents propose; a human
  approves it in the Inspiration Graph) and carries the exact claim ids as evidence.

**Python heavy-worker fleet — DEFERRED (honest call, consistent with D-016).** The §2 division of labor
puts the walk/hash/secret-scan in the Rust native-core and the heavy parse in the Python fleet. For the
single-user, headless, testable path (D-009) the in-process TS indexer does a read-only walk + sha256 +
secret scan + pure per-engine parse, and the cross-language `worker_jobs` contract + schema-parity tests
(D-016) already guard provider independence so the Python fleet can be dropped in later WITHOUT an agent
change. Standing up the live Python fleet is a future scale lane (large corpora / parallel parsing), not a
daily-driver blocker for Joel's project sizes — recorded here so the deferral is explicit, not silent.

**Verified (2026-06-18).** `p10-exit-gate.test.ts` G1–G4 (itch.io resolves via the web adapter; a real
Godot fixture indexes byte-identical + populates the code catalog; an approved game claim → a _cited_
`code_reference` inspiration edge on an indexed module; the matcher fires on canonical engine node names
without false-positiving on prose). Real dogfood re-run after the matcher fix: capability tags are now
precise (e.g. `options_menu`/`settings` correctly tag `audio`; movement only on actual movement modules).
**88 core + 5 db = 93 TS + 6 Rust + 4 Python green**, tsc + lint + format clean. A multi-lens adversarial
review found 4 defects (itch under-tiering, matcher trailing-`\b`, linker citing non-approved claims, this
dangling D-022 reference) — ALL fixed/closed here. This is the **final P7→P10 phase**: GIOS is now walkable
end-to-end from the app and dogfooded on a real engine project; the "from green to daily-driver" goal is met.

**Enforced in.** `packages/core/scripts/dogfood-index.ts`, `packages/core/src/adapters/index.ts`,
`packages/core/src/adapters/web-article.ts`, `packages/core/src/indexers/index-base.ts`,
`packages/core/src/agents/linker.ts`, `packages/core/test/p10-exit-gate.test.ts`.

## D-023 — Post-completion whole-app hardening sweep: 59 confirmed findings fixed (2026-06-19)

**Decision.** With P0–P10 green, run a whole-app **adversarial review** (10 lens agents across every area
→ refute-by-default skeptic per finding) to catch defects the per-phase reviews — each scoped to one
phase — could not see across seams. It confirmed **59 real findings** (2 critical, 6 high, 14 medium, 37
low); every critical/high/medium was fixed, then a second **fix-verification** workflow (one skeptic per
fix group) adversarially re-checked each fix and surfaced 2 residual HIGH + 1 MEDIUM, also fixed here.

- **CRITICAL — OS keychain was the mock store.** `keyring = "3"` declared no platform backend feature, so
  keyring aliased its in-memory **mock** as the default credential store on every OS — provider keys
  "saved" into RAM that vanished on exit (silently defeating non-negotiable #7). Fixed with per-target
  features (`windows-native` / `apple-native` / `sync-secret-service`+`crypto-rust`) in
  `native-core/Cargo.toml`; the lockfiles now resolve `windows-sys`/`security-framework`/`secret-service`.
  A new native test round-trips a credential through TWO separate `Entry` instances (the mock fails this)
  — it passes against the real Windows Credential Manager.
- **CRITICAL — the data-boundary egress gate was dead code.** `assertEgressAllowed` was exported + unit-
  tested but invoked on NO live path; the composer shipped extracted fact values to the external model
  ungated, ignoring `privacy_mode`. Fixed by making `completeWithFallback` the enforced egress chokepoint
  (a new `CompleteStructuredRequest.egress` provenance descriptor; it asserts BEFORE any adapter sees
  content); the composer collects every backing source id and routes through it (kind `verbatim_text`),
  and `vision.ts` gates the screenshot egress directly. A source at the default `local_only` floor now
  BLOCKS enrichment (honest NA) — so the demo dossiers had to OPT IN via `external_model_allowed` (the
  spec's local-only posture, now enforced not assumed). Routing through `completeWithFallback` also made
  provider **fallback live** (M12) — `bootStandalone` passes `providerChain: listAdapters()`.
- **HIGH — `POST /restore` wiped the ledger before validating.** It TRUNCATEd all canonical tables then
  inserted, so an empty/malformed body was a disguised wipe. Fixed: `isValidBackup` rejects malformed /
  contentless backups BEFORE any TRUNCATE, and truncate+insert run inside `withLedgerTransaction` (new),
  atomic on both drivers. The embedded PGlite path adds an in-process **ledger gate** (the verifier's
  residual HIGH): PGlite's mutex is per-statement, so the 1.5 s worker tick could interleave INTO an open
  `BEGIN…COMMIT` issued as separate `query()` calls; the gate makes `pool.query` wait while a ledger
  transaction is active (single-connection, FIFO → no interleave).
- **HIGH — approval promoted contradicted/rejected claims.** Dossier approve bulk-promoted every
  proposed/supported claim incl. ones on an OPEN contradiction edge; per-claim approve missed
  contradiction blockers (they carry `field_path = NULL`); the composer aggregated rejected claims. Fixed:
  approve excludes both sides of an open contradiction; `openBlockersForField` also matches by `claim_id`;
  composer SELECT adds `state <> 'rejected'`. And (verifier's residual MED) **rejecting** one side of a
  contradiction now RESOLVES the edge + its findings, so the survivor becomes promotable and a re-verify
  no longer re-flags a dead claim (the verifier contradiction query also skips rejected claims).
- **HIGH — engine dependency edges dropped/misattributed.** Unity scene→script `{fileID, guid}` edges
  never resolved (no GUID lookup); a multi-module file (Godot autoloads, multiple C# types) attributed all
  edges to one block (id map keyed only by `file_path`). Fixed: `ParsedAsset`/`ParsedCodeBlock` carry an
  optional `guid`; index-service builds a `guidById` map + a per-`(file, module)` source key (NUL-joined)
  - module/namespace indexes; `resolveTarget` is relation-aware (`references_guid`→GUID; `requires`→path,
    then C# namespace, then last-segment module).
- **HIGH — retry/backoff was dead.** Jobs set to `failed_retryable` were never re-claimed (the claim query
  only selected `queued`). Fixed in BOTH TS (`worker.ts`) and Python (`queue.py`): the claim query selects
  `status IN ('queued','failed_retryable')` honoring `not_before`, so a cooled-down job re-runs and
  `attempt` still terminates the loop.
- **MEDIUM — error leakage + parser/scanner gaps.** Raw INTERNAL exception messages (which can carry SQL,
  paths, and the submitted body) were echoed to the client at the server catch AND in `postSources`; fixed
  with a shared `sanitizeError` (generic INTERNAL message + server-side log; VALIDATION still returned).
  OpenGraph meta values truncated at the first quote (→ quote-backreference + HTML-unescape with an
  out-of-range-codepoint guard); the secret scanner missed underscore-prefixed key names like
  `client_secret` (→ allow a snake/camel prefix). **UI:** the dedicated trust components (SourceCount,
  StaleWarning, VerifierStatusChip) were dead — now wired into the Dossier View FieldRow incl. staleness;
  the "mark NA" prompt is constrained to the 7 enum codes (no more cryptic 500); Evidence Library uses
  `useResource`+`DataStates` so a failed fetch shows an error, not a false "no sources" empty. **Docs:**
  CLAUDE.md "Tauri native commands" + README (Docker-optional/embedded-PGlite default; ESLint flat config)
  corrected to match reality.

**Verified (2026-06-19).** `d023-review-fixes.test.ts` (10 regression tests pinning the security/data-
integrity fixes) + the existing gates. **98 core + 5 db = 103 TS + 7 Rust + 4 Python green**; tsc + lint +
prettier clean; full Tauri `cargo check` compiles with the real keyring backend; desktop tsc+vite builds;
the core sidecar bundle was rebuilt + re-staged so the installer carries the fixes. Both adversarial
workflows' findings are fully resolved (37 LOWs triaged: the cheap/relevant ones fixed — NUL key delim,
HTML-entity range guard, SourceCount read/write affordance, stale claim-query doc comments — the rest are
advisory and noted). Non-negotiables strengthened, not weakened: #7 (keychain real; egress enforced), #1/#4
(contradicted claims never auto-canonical), provider independence intact (keyless claude_code still first).

**Follow-up (2026-06-19) — Bonesmash secret triage + scanner refinement.** Joel asked me to drive the two
post-D-022 to-dos. (1) The 2 secret hits from the P10 Bonesmash dogfood were investigated: `web/index.wasm`
is the 37 MB Godot HTML5 engine binary — its `private_key_block` hit was the PEM-armor STRING CONSTANT
baked into the engine's TLS lib (a **false positive**); `web/middleware.js:11` `const TOKEN = '…'` is the
post-auth cookie sentinel for the demo's password gate (Vercel **edge** middleware → server-side only;
password defaults to `chud`/`DEMO_PASSWORD`) — a benign, low-stakes demo gate, not an external credential.
Fixed the false-positive CLASS at the source: `BINARY_EXT` now treats `.wasm`/`.pck`/`.bin` as binary
(never text-scan a compiled engine/web-export blob), so the re-dogfood reports `secretsFound: 1` (the
middleware sentinel only). (2) `claude setup-token` cannot be driven headlessly — it needs an interactive
TTY + browser tied to Joel's subscription; it remains his one manual step. To make that step's state
legible in-app, added a **live-enrichment status surface**: `ClaudeCodeAdapter.probeAuth()` does a real
1-token headless probe that distinguishes installed-but-401 from authorized (a 401 costs $0; it heals the
session availability cache on success); `probeEnrichmentStatus()` rolls that up with the API-key fallback;
`GET /settings/providers/status` (admin) exposes it; and the Admin Settings screen renders a green/amber
**Enrichment LIVE/OFFLINE** banner with a Re-test button + the exact `setup-token` / `CLAUDE_CODE_OAUTH_TOKEN`
guidance. Verified live over HTTP against `serve` (reported `available:false, installed:true,
authenticated:false` — the honest current state). 6 hermetic probe tests added (`claude-code-adapter.test.ts`).

**Enforced in.** `apps/desktop/native-core/{Cargo.toml,src/lib.rs}`, `packages/core/src/providers/{provider-adapter,registry,claude-code-adapter}.ts`,
`packages/core/src/agents/{composer,vision,verifier}.ts`, `packages/core/src/api/{server,handlers}.ts`,
`packages/core/src/services/backup.ts`, `packages/core/src/db/pool.ts`, `packages/core/src/queue/worker.ts`,
`services/workers/src/gios_workers/queue.py`, `packages/core/src/indexers/{index-base,index-service,unity}.ts`,
`packages/core/src/adapters/web-article.ts`, `apps/desktop/src/lib/api.ts`,
`apps/desktop/src/screens/{dossier-view,evidence-library,admin-settings}-screen.tsx`,
`packages/core/test/{d023-review-fixes,claude-code-adapter}.test.ts`, `README.md`, `CLAUDE.md`.
