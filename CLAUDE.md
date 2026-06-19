# CLAUDE.md — Game Intelligence OS

The agent guide for Claude Code (and any AI agent) working in this monorepo. **Read this
before editing.** The authoritative plan is [`docs/plan/`](./docs/plan/) — start at
[`00-master-plan.md`](./docs/plan/00-master-plan.md) — with the
[PDF correlation matrix](./docs/plan/pdf-correlation-matrix.md). The source of truth
_above_ the plan is the spec extraction in `_extracted_full.txt` and the bundled PDF.

## What this project is

Game Intelligence OS (GIOS) is Phoenix Feather Studios' **evidence-first studio research
and memory desktop app** — a single Tauri 2 application that captures the flood of
inspiration (tweets, videos, screenshots, store pages, articles, code, local assets,
Godot/Unity/Roblox projects), **preserves every source with provenance _before_ it
synthesizes anything**, builds source-cited game dossiers that say _NA-with-a-reason_
instead of guessing, runs an adversarial verifier rewarded for blocking false confidence,
indexes the studio's own engine projects read-only, and maps external inspiration to
internal projects, assets, and reusable code. It is explicitly **not a chatbot that
summarizes a pile of links** — it is a claim ledger, source archive, studio memory,
market radar, asset/code catalog, and design-analysis tool.

## Status — Phases 0–6 ALL COMPLETE, program done, all exit gates green

**Every phase (0 through 6) is functionally complete with a green exit gate** — see each `packages/core/test/pN-exit-gate.test.ts` and the roadmap (doc 16). All on the embedded DB, no Docker, no live network/LLM (deterministic cores + fixtures + MockProvider). **Quality (incl. the P7–P10 daily-driver track + the D-023 hardening sweep + the live-enrichment status banner): 4/4 packages typecheck, 116 tests pass (109 TS — 104 core + 5 db — + 7 Rust), plus 4 Python cross-language contract tests, ESLint + Prettier clean, and the desktop app builds (tsc + vite)** (incl. an adversarial-review hardening pass — see `decisions-log.md` D-012 + `test/review-fixes.test.ts` — the no-API-key Claude Code provider, D-014 + `test/claude-code-adapter.test.ts` — and the beyond-spec Tauri bundle / Python fleet / UI-polish work, D-015–D-017). **Post-completion whole-app adversarial review (D-023, 2026-06-19):** a 10-lens sweep + a fix-verification pass found and fixed **59 real findings** (2 critical — the OS keychain was silently the in-memory mock so provider keys never persisted; the data-boundary egress gate was dead code so the composer shipped fact values to the model ungated — 6 high, 14 medium), each pinned by `test/d023-review-fixes.test.ts`; the core sidecar bundle was rebuilt + re-staged so the installer carries the fixes. **Live-enrichment status surface (D-023 follow-up):** a real headless auth probe (`ClaudeCodeAdapter.probeAuth` → `probeEnrichmentStatus` → `GET /settings/providers/status`) drives a green/amber **Enrichment LIVE/OFFLINE** banner in Admin Settings (with a Re-test button + exact `claude setup-token` guidance), so the app tells you at a glance whether interpretive enrichment is authorized vs. composing deterministically.

- **P6 — Hardening:** real data-boundary egress enforcement (reads `source_items.privacy_mode` / `projects.default_boundary`; blocks before any external call), audit helper + provider-config audit (`provider_setting_change`/`secret_rotation`; the raw key never leaves the OS-keychain handle), dossier/market **export** (evidence table + bibliography), **global search** across all seven entity types, **backup/restore** (logical JSON snapshot via `json_populate_recordset`, ids/FKs preserved), **provider fallback** (`completeWithFallback` — Claude-first, fails over on refusal/error, no agent change), an **eval-suite** regression gate, and **observability** metrics. Gate: risk mitigations tested; exports carry evidence+bibliography; 7 types searchable; fallback works without agent change; backup/restore recovers full state.

- **P2 — Multi-Source Research:** TS adapters for YouTube/X/IGDB/web-article/document (fail safely + visibly, NA-with-reason, per-fact tier + freshness), Source Expansion (one game → many adapters → same pipeline), multi-source composer with cross-source **contradiction detection**, vision extraction (observation≠inference, never identifies private people), Design/Market-draft analysts (no invented sales), hybrid retrieval (FTS + pgvector + evidence packs). Gate: ≥3 source tiers in one dossier, adapters fail-safe, contradictions block approval.
- **P3 — Asset/Code Indexing:** read-only Godot/Unity/Roblox parsers over fixture projects + `index-service` (pre/post **read-only hash audit** = PR-005, **secret-block before summarize**, hash-based re-index), asset/code catalogs (exact + FTS + semantic), migration `0009`. Gate: each engine indexes with provenance/hash/license/dependency/privacy; byte-identical post-scan; no secret egress; searchable.
- **P4 — Inspiration Bridge:** `inspiration` service (edges carry evidence + approval state; **ethical-note gate** blocks approving a _close_ structural borrow; prototype tasks; missing-capability detection; project page), Asset/Code Linker + Implementation Analyst (engine-specific, non-generic notes). Gate: approved claim → internal edge with evidence; missing caps surface; close inspirations need ethical notes.
- **P5 — Market Tracking:** Market Signal Store (**humility**: every signal carries source/freshness/confidence; append-only), comparables (similarity **and** difference basis), Refresh Agent on the dedicated **`scheduled_refresh` lane** (new observation, never overwrites approved, never erases), Steamworks-private adapter (**owned-apps + `analytics:private:read` RBAC + server-side key**; public/private wall). Gate: refresh patches without overwrite; stale badges; comparables dual-basis; private analytics gated; priority lane unblocked by bulk refresh.

**All seven phases (P0–P6) are now green — the program roadmap is complete.** LLM access is wired to run through the user's **Claude Code login (no API key)** via the `claude_code` provider adapter (D-014); to activate interpretive enrichment, run `claude setup-token` once — otherwise the studio composes deterministically (honest NA cells). **The beyond-spec remainder is also done:** the **Tauri desktop bundle** (single-file core sidecar the Rust app spawns + stops; embedded migrations; D-015), the **Python heavy-worker fleet** contract layer (cross-language schema-parity tests guard provider independence; D-016), and **UI polish** (the four catalog/queue screens fetch live core endpoints with honest unreachable/error/empty states; the global capture bar is wired to `createSource`, never blocking at paste time; D-017).

**P7–P10 "from green to daily-driver" track — Phase 7 COMPLETE (D-019, 2026-06-15).** A post-installer deep-dive found GIOS was green-at-test but not walkable in the app (key endpoints were `NOT_IMPLEMENTED` stubs; built agents never invoked live). Phase 7 ("Activate the Loop") closes the API seam: `POST /games/{id}/research` + `POST /claims/{id}/review` + `POST /settings/providers` are now real and routed; one capture auto-expands to a multi-source dossier (live resolver → Source Expansion, official-first/IGDB); claim `approve` is gated on open critical/high verifier findings (override-with-reason, like dossier approval); vision/refresh/source-expansion agents fire live; `selectAdapter` honors `provider_settings` without losing the keyless Claude-first default. Gate: `p7-exit-gate.test.ts` (G1–G4) drives the loop **over HTTP**; adversarially reviewed (7 findings, 6 fixed, 1 deferred to P8). **Phase 8 "The Product Surface" COMPLETE (D-020):** all 11 screens are real (the 5 ex-stubs — Dossier View with the trust cluster + approve/review, Tracked Games, Verifier-Queue resolution incl. the now-closed contradiction path, Projects register+index, Inspiration Graph with the ethical-note gate, Admin Settings) backed by new list/resolve endpoints (`GET /games`, `/games/{id}/dossier`, `/projects`, `POST /projects`, `/verifier-findings/{id}/resolve`, `GET /jobs/summary`, `/inspiration-edges`); a live `JobIndicator` + drag-and-drop capture replace the placeholders. `p8-exit-gate.test.ts` (G1–G4) over HTTP; adversarially reviewed (5 findings, all fixed). **Phase 9 "Trust & Resilience" COMPLETE (D-021):** loopback auth (per-launch session token + ephemeral port, both handed to the WebView via Tauri commands; `server.ts` requires the Bearer; the app never adopts a core it didn't spawn), graceful sidecar shutdown (stdin-close → `server.close()`+`db.close()`, no SIGKILL/PGlite corruption) + supervisor respawn, and non-lossy backup (now includes the object-store blobs; restore is path-traversal-guarded). `p9-exit-gate.test.ts` (G1–G4); cargo check + lint/format clean; adversarially reviewed (3 findings, all fixed). Bundled-Node deferred (the resilience criterion is met by graceful shutdown + the durable app-data DB; a self-contained Node runtime is a distribution enhancement — D-021). **Phase 10 "Dogfood" COMPLETE (D-022, 2026-06-18) — the P7→P10 "from green to daily-driver" goal is MET.** GIOS was dogfooded on a _real_ engine project: `scripts/dogfood-index.ts` read-only indexed sibling **Bonesmash** (Godot) — `filesSeen=117`, `codeBlocksWritten=13`, **`readOnlyVerified=true`** (PR-005 byte-identical pre/post), `secretsFound=2` (count + redacted rule ids only — raw secrets never printed/stored; Joel should glance at the 2 flagged files). Closed the last real-corpus gaps: an **itch.io adapter** (was a dead-route; routes to the credential-free web adapter, tiered tier_1 as a first-party storefront), **capability-matcher precision** (a coarse term mis-tagged a `DialogueParser` as movement — each pattern now needs a capability-specific engine idiom) **+ a canonical-engine-node fix** (a trailing `\b` made `CharacterBody2D`/`AudioStreamPlayer2D` never match, silently dropping edges; removed, tag set grown to 15), and the **linker cites only standing evidence** (`claim_class='factual' AND state IN ('approved','supported')` → a `proposed` cited edge). `p10-exit-gate.test.ts` (G1–G4: itch resolves; real Godot fixture indexes byte-identical + populates the catalog; approved claim → cited inspiration edge; matcher fires on node names without prose false-positives). **88 core + 5 db = 93 TS + 6 Rust + 4 Python green**; adversarially reviewed (4 findings, all fixed/closed). Live Python heavy-worker fleet deferred as a future scale lane (the cross-language contract from D-016 lets it drop in without an agent change — D-022).

**Production installers build (D-018, 2026-06-15).** `pnpm -F @gios/desktop tauri build` produces real Windows installers — an **MSI** (WiX, ~11 MB) and an **NSIS setup.exe** (~7.9 MB) under `apps/desktop/src-tauri/target/release/bundle/`. The core sidecar + the unbundleable pglite WASM packages are staged (`apps/desktop/scripts/stage-core.mjs`) and shipped via `bundle.resources`; the Rust core resolves them from the Tauri resource dir and roots all writable state (DB + object store) under `app_data_dir()` so nothing writes to the read-only install dir. Verified by building both installers + booting the staged core from an isolated dir (live Steam capture wrote its snapshot to the injected object-store dir). **Host prerequisite:** the sidecar runs `node gios-core.cjs`, so the machine needs **Node.js ≥20 on PATH** (a fully self-contained Node-runtime/SEA bundle per 02-architecture §9.1 is the documented next enhancement, deliberately deferred for the single-user scope). The `ANTHROPIC_API_KEY` adapter is a dev/repo-run fallback and is NOT shipped in the keyless installer (it surfaces a clear notice if selected without the SDK). The original Phase-1 status note is preserved below for history.

## Status — Phase 1 (One-Link-to-Dossier) — COMPLETE, gate green

**Phase 1 is functionally complete and its exit gate is green** (see
[`docs/plan/16-roadmap-phases-tasks.md`](./docs/plan/16-roadmap-phases-tasks.md) §"EXIT GATE P1"
and `packages/core/test/p1-exit-gate.test.ts`). Verified, on the embedded DB with no Docker and no
live LLM (a deterministic MockProvider + fixture HTTP stand in): **one Steam URL flows end to end** —
capture → fetch (Steam adapter) → extract claims → resolve a canonical game entity → compose a
field-complete, source-cited dossier → adversarial verify → human approval. The dossier has **no
blank required fields** (unknowns are NA-with-reason; interpretations are labeled, in a distinct lane
from facts). The **harsh verifier catches seeded traps** (tier→confidence ceiling, contradiction)
and blocks approval. **Approval creates a canonical version + audit record; re-research adds a new
version (a patch), never a silent overwrite.** All LLM calls route through the provider adapter —
swapping providers requires no agent change. Quality gates: **all 4 packages typecheck, 46 tests
pass** (40 TS + 6 Rust), **ESLint clean**, Prettier clean.

**LLM is now live behind the adapter (PR-008).** The real `ClaudeAdapter` (model `claude-opus-4-8`,
structured output via a raw JSON-Schema `output_config.format` — see `docs/plan/decisions-log.md`
D-011) is the only module that imports `@anthropic-ai/sdk`, lazily. It is **gated by
`ANTHROPIC_API_KEY` presence**: with no key, `isAvailable()` is false and the pipeline runs the
deterministic path (facts + verification need no model; interpretive cells stay NA). The dev server
(`packages/core/src/api/server.ts`) wires the worker tick with `makeP1Fetcher()` (Steam) + the Claude
provider. **Phase 2** (more adapters feeding the SAME pipeline — YouTube/X/IGDB/articles/screenshots)
may now begin; the `adapter-result` contract in `@gios/shared` is the frozen entry gate. Run the app:
`pnpm -F @gios/core serve` + `pnpm -F @gios/desktop dev` (see Bootstrap).

## Non-negotiables — never violate these

1. **Evidence before synthesis** — a `source_item` is written _before_ any research, and
   _synchronously before any validation or fetch_ on capture (PR-001). A source that fails
   to fetch still survives as a visible, labeled state — never lost work.
2. **NA-with-reason, never blanks** — an unknown field is a scored claim or `NA` + one of
   the seven reason codes. Schema validation rejects blank required fields.
3. **Separate facts / interpretations / predictions / internal claims** — every claim
   carries `claim_type`; the UI renders facts and interpretations in distinct lanes.
4. **Agents propose, humans approve** — agent writes land as drafts/patches; canonical
   change goes only through the API + RBAC + Audit path via an approved patch (PR-009).
5. **Refreshability** — every mutable claim/signal carries `last_verified_at` +
   `stale_after`; refresh adds a _new observation_ and never erases old evidence (PR-007).
6. **Read-only local indexing** — the native walker opens project files read-only and
   hashes them; **no project file changes after a scan** (PR-005).
7. **Secrets never in prompts/traces/logs/responses** — provider keys live in the OS
   keychain; a secret scanner redacts before storage.
8. **Official APIs only** — no consumer-UI automation, no scraping against terms, no
   paywall bypass; policy is code.
9. **Provider independence (PR-008)** — no agent or worker imports a vendor SDK directly;
   all LLM calls route through `packages/core` provider adapters (Claude-first, OpenAI
   second; ADR-0005). Swapping Claude↔OpenAI must require no agent change. **Default LLM
   access is the user's Claude Code login — NO API key** (`claude_code` adapter via the
   `claude` CLI; decisions-log D-014). The API-key Claude adapter is a fallback used only
   when `ANTHROPIC_API_KEY` is set. Headless auth needs a one-time `claude setup-token`
   (subscription-backed, no key); without it the studio composes deterministically (NA cells).

> **The Final rule (spec p. 47, verbatim):** _"When in doubt, store the evidence, mark the
> uncertainty, and make the verifier harsh."_

## Ground rules for changes

- **Ground every choice in the plan docs.** Read the doc that owns your area _first_
  (the doc map is in `00-master-plan.md` §5). Where you add detail beyond the plan/spec,
  mark it `// beyond-spec` (TS/Rust) or `# beyond-spec` (Python/YAML).
- **Honest stubs only.** Use `TODO` markers; never fake behavior to make something "pass".
- **kebab-case file names.** TypeScript throughout the TS code. **Tailwind v4** in the UI.
- **Cross-package contracts live in `@gios/shared`** (zod → emitted JSON Schema). Do not
  hand-duplicate a schema in Python; emit it from `packages/shared`.
- **DB schema is transcribed from** [`docs/plan/09-data-model.md`](./docs/plan/09-data-model.md)
  — do not invent columns.

## Locked stack (these versions / ranges are binding)

| Layer                           | Technology                                                              |
| ------------------------------- | ----------------------------------------------------------------------- |
| Desktop shell                   | **Tauri 2** (Rust core), Windows-first, cross-platform capable          |
| Frontend                        | **React 19** + TypeScript + **Vite 6** + **Tailwind v4**                |
| Core / orchestration / adapters | **TypeScript** (`packages/core`)                                        |
| Shared contracts                | **zod ^3.24** + **zod-to-json-schema ^3.24** (`packages/shared`)        |
| Migrations / schema / seed      | **SQL** + a `tsx` runner (`packages/db`)                                |
| Worker fleet                    | **Python ≥3.12** (uv-managed, `services/workers`)                       |
| Database                        | **PostgreSQL 16 + pgvector** (`pgvector/pgvector:pg16`)                 |
| Job queue                       | **pg-boss ^10** (TS) + a `worker_jobs` Postgres dispatch table (Python) |
| Object store                    | local filesystem under app data dir (S3/R2 optional later)              |
| Secrets                         | OS keychain via Tauri (`keyring "3"`)                                   |

**Version set:** TS `typescript ^5.7`, `@types/node ^22`, `tsx ^4`; `react ^19`,
`react-dom ^19`, `react-router-dom ^7`; `vite ^6`, `@vitejs/plugin-react ^4`;
`tailwindcss ^4`, `@tailwindcss/vite ^4`; `@tauri-apps/api ^2`, `@tauri-apps/cli ^2`
(Rust crates `tauri "2"`, `tauri-build "2"`, `serde`/`serde_json`, `keyring "3"`, `sha2`,
`ignore`, `regex`); `zod ^3.24`, `zod-to-json-schema ^3.24`; `pg-boss ^10`, `pg ^8`,
`@types/pg ^8`; `eslint ^9`, `prettier ^3`. Python (`requires-python ">=3.12"`):
`pydantic>=2.9`, `psycopg[binary]>=3.2`, `httpx>=0.27`, `structlog>=24`, `python-dotenv>=1`,
`pyyaml>=6`; dev `ruff`, `pytest`, `mypy`. The ADR rationale behind every choice is in
[`docs/plan/19-adr-log.md`](./docs/plan/19-adr-log.md).

## Monorepo map (locked — cross-references depend on these names)

A **pnpm workspace** (`packages/*`, `apps/*`) **+ a uv-managed Python project** (workers,
intentionally _not_ a pnpm package).

| Path                | Name            | Role                                                                                 |
| ------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `packages/shared/`  | `@gios/shared`  | zod schemas + inferred TS types + JSON Schema emit. The **cross-language contract**. |
| `packages/core/`    | `@gios/core`    | TS orchestration, provider adapters, pg-boss, cross-language dispatch, API handlers. |
| `packages/db/`      | `@gios/db`      | SQL migrations + runner + seed.                                                      |
| `apps/desktop/`     | `@gios/desktop` | Tauri 2: `src-tauri/` (Rust core) + `src/` (React + Vite + Tailwind v4).             |
| `services/workers/` | `gios-workers`  | Python worker fleet (uv/pyproject): queue consumers + parsers.                       |

`@gios/core`, `@gios/desktop`, and `@gios/db` all depend on `@gios/shared` via
`workspace:*`. Path aliases in `tsconfig.base.json`: `@gios/shared`, `@gios/core`,
`@gios/db`.

### Cross-package contracts

- `@gios/shared` exports zod schemas (+ inferred TS types) **and** emits JSON Schema to
  `packages/shared/dist/schema/*.json` so the Python workers validate the **same**
  contracts. The frozen schemas are: `source-item`, `claim`, `adapter-result` (the §20.1
  canonical shape), `dossier` (the §8/§22 shape), and `verifier-report` (Appendix B).
- **Job handoff TS↔Python:** TS core uses **pg-boss** for durable scheduling/retries;
  cross-language dispatch is a Postgres **`worker_jobs`** table consumed by Python with
  `SELECT … FOR UPDATE SKIP LOCKED` (see
  [`docs/plan/15-job-queue-orchestration.md`](./docs/plan/15-job-queue-orchestration.md)).
  The `worker_jobs` bridge is marked _beyond-spec_. Priority lanes, idempotency keys, DLQ,
  and cancellation follow §19.2.

## Tauri native commands (read-only)

The Rust core exposes read-only native commands the frontend calls via `@tauri-apps/api`:
`walk_project` (gitignore-aware), `hash_file`, keychain `get`/`set` (real OS keychain via `keyring`
with per-platform backends — D-023), and `scan_secrets`. They are implemented in
`apps/desktop/native-core` (6 cargo tests). **Source creation is NOT a Tauri command** — it is an
HTTP call to the TS core (`POST /sources`, the PR-001 "source_item exists immediately" path), per
decisions-log D-010 (data ops over HTTP; native commands only for file walk / hashing / keychain /
secret scan).

## Bootstrap (documented — the scaffold does not run these)

> The scaffold creates **files only**. No installer/build/network was run. Run these
> yourself, in order, the first time.

```bash
corepack enable                             # 0. once: put pnpm on PATH (may need admin)
pnpm install                                # 1. JS/TS workspace deps (root + packages + apps)
pnpm -F @gios/db migrate                    # 2. migrate the EMBEDDED DB (PGlite — no Docker needed)
pnpm -r test                                # 3. run the tests — should be green (40 TS + cargo test = 46)
cd services/workers && uv sync && cd ../..  # 4. Python worker deps
pnpm -F @gios/core serve                    # 5. core HTTP API (embedded DB; migrates on boot) — leave running
pnpm -F @gios/desktop dev                   # 6. (separate terminal) Tauri shell + React Inbox -> calls the core API
pnpm -F @gios/desktop tauri build           # 7. (optional) build the MSI + NSIS installers (target/release/bundle)
```

> **Build the installers (D-018):** step 7 needs the Rust/MSVC toolchain + WiX/NSIS (Tauri caches the
> latter in `%LOCALAPPDATA%\tauri`). It runs `build:bundle && stage:core && build` first, then bundles.
> The **installed app requires Node.js ≥20 on PATH** — the Rust core spawns the TS core as `node
gios-core.cjs` (a self-contained Node-runtime/SEA sidecar per 02-architecture §9.1 is a deferred
> enhancement). The packaged app is keyless; run `claude setup-token` once to enable LLM enrichment.

> **Run the Inbox (dev):** steps 5 and 6 run in **two terminals** — the React Inbox
> (`apps/desktop`) talks to the core API over `http://127.0.0.1:8787` (`VITE_GIOS_API_BASE`
> overrides). Native effects (file walk, keychain, secret scan) are separate Tauri commands; data
> ops (capture/read sources) go over HTTP to the core (`packages/core/src/api/server.ts`).

> **Dev database (ADR-0004 refinement; see `docs/plan/decisions-log.md` D-008):** the default DB is
> **embedded PGlite** (Postgres-as-WASM with pgvector) — `pnpm db:migrate` and the tests need **no
> Docker/Postgres**. To use a real server instead: `docker compose up -d` then
> `DATABASE_URL=postgres://gios:gios@localhost:5432/gios GIOS_DB_DRIVER=pg pnpm -F @gios/db migrate`.
> The desktop bundle uses a file-backed PGlite via `GIOS_DB_DIR`.

Step 4 is run from `services/workers` (`cd services/workers && uv sync`). Before the
workers can validate contracts, emit the JSON Schemas once with `pnpm -F @gios/shared build`
(alias: `pnpm schema:emit`) so `packages/shared/dist/schema/*.json` exists.

### Everyday scripts (root `package.json`)

`pnpm build` · `pnpm typecheck` · `pnpm test` · `pnpm lint` · `pnpm db:migrate` · `pnpm db:seed` ·
`pnpm schema:emit` · `pnpm -F @gios/core serve` · `pnpm workers:dev` · `pnpm desktop:dev` · `pnpm dev:db`.

> **Lint:** ESLint 9 **flat config** lives in `eslint.config.js` (typescript-eslint + react-hooks/
> react-refresh, type-unaware — `tsc` owns type-strictness). `pnpm lint` runs clean. The old
> `.eslintrc.cjs` was removed. **Native Rust:** `cargo test` in `apps/desktop/native-core`.

## License

Proprietary — © Phoenix Feather Studios. All rights reserved.
