# SCAFFOLD.md — what was scaffolded, and where to go next

This document explains the shape of the freshly-scaffolded **Game Intelligence OS** monorepo:
how to get it running, what each file *is* (real vs. honest stub), and the immediate Phase 0
tasks to pick up next. For the project's principles and the agent guide, see
[`CLAUDE.md`](./CLAUDE.md); for the authoritative plan, start at
[`docs/plan/00-master-plan.md`](./docs/plan/00-master-plan.md).

> **Status (updated 2026-06-14): ALL phases 0–6 are COMPLETE with green exit gates — the program
> roadmap is done, and the beyond-spec remainder is done too.** Phase 6 (Hardening) added real
> data-boundary egress enforcement, audit + provider-config (key→keychain handle), dossier/market
> export (evidence+bibliography), global search across all 7 entity types, backup/restore, provider
> fallback, an eval-suite gate, and observability metrics. **Beyond spec, now landed:** the no-API-key
> Claude Code provider (D-014), the Tauri desktop bundle (single-file core sidecar the Rust app
> spawns/stops; embedded migrations; D-015), the Python heavy-worker fleet contract layer
> (cross-language schema-parity tests; D-016), and UI polish (the four catalog/queue screens fetch
> live core endpoints with honest unreachable/error/empty states; the global capture bar is wired to
> `createSource`, never blocking at paste time; D-017). **Production installers now build (D-018,
> 2026-06-15):** `pnpm -F @gios/desktop tauri build` produces a Windows **MSI** (~11 MB) + **NSIS
> setup.exe** (~7.9 MB); the core sidecar + the pglite WASM packages are staged
> (`apps/desktop/scripts/stage-core.mjs`) and shipped via `bundle.resources`, and all writable state
> (DB + object store) is rooted under `app_data_dir()` so nothing writes to the read-only install dir.
> A 5-lens adversarial review found + fixed 4 defects (HIGH: object store wrote to cwd → now injects
> `GIOS_OBJECT_STORE_DIR`; plus prettier, an inaccurate adapter comment, and a clearer node-missing
> error). **Quality: 4/4 typecheck, 83 tests pass (77 TS — 72 core + 5 db — + 6 Rust), plus 4 Python
> contract tests, ESLint + Prettier clean, desktop tsc+vite build, and both installers build.** Host
> prerequisite: **Node.js ≥20 on PATH** (the sidecar runs `node gios-core.cjs`; a self-contained
> Node-runtime/SEA bundle per 02-architecture §9.1 is the documented next enhancement, deferred). To
> activate LLM enrichment run `claude setup-token` once. See `docs/plan/decisions-log.md` D-013–D-018.
>
> _(Prior milestone, kept for history:)_ **Phases 0–5 were COMPLETE with green exit gates.** On top of the
> Phase-0 ledger and Phase-1 dossier pipeline, the studio app now has: P2 multi-source research
> (YouTube/X/IGDB/web/document adapters + Source Expansion + cross-source contradiction + vision +
> analysts + hybrid retrieval), P3 read-only Godot/Unity/Roblox indexing (read-only audit, secret
> block, searchable catalogs), P4 inspiration bridge (evidence-bearing edges, ethical-note gate,
> missing-capability detection, engine-specific notes), and P5 market tracking (humble signals,
> comparables with dual basis, refresh on its own lane creating new observations, Steamworks-private
> behind RBAC). **Quality: 4/4 packages typecheck, 71 tests pass (65 TS + 6 Rust), ESLint + Prettier
> clean, the Tauri shell compiles.** **Only Phase 6 (Hardening) remains.** The original per-file
> scaffold notes below are kept for history; see `CLAUDE.md` → "Status" and
> `docs/plan/decisions-log.md` (D-011/D-012) for the current state.

---

## Getting started

Prerequisites: Node ≥22 + pnpm ≥9 (via `corepack`), Python ≥3.12 + uv, the Rust stable toolchain +
Tauri 2 OS prerequisites (Windows: WebView2 + MSVC build tools). **Docker is optional** — the dev/
desktop DB is embedded PGlite (no server needed).

```bash
corepack enable                    # once: put pnpm on PATH (may need admin)
pnpm install                       # 1. install JS/TS workspace deps
pnpm -F @gios/db migrate           # 2. migrate the EMBEDDED DB (PGlite — no Docker)
pnpm -r test                       # 3. run the tests — 40 TS green (+ `cargo test` = 6 Rust in apps/desktop/native-core)
pnpm -F @gios/shared schema:emit   # 4. emit JSON Schemas → dist/schema/*.json (for the Python workers)
pnpm -F @gios/core serve           # 5. start the core HTTP API (embedded DB; worker tick) — leave running
pnpm -F @gios/desktop dev          # 6. (separate terminal) Tauri shell + React Inbox → calls the core API
# Optional real server instead of embedded:
#   docker compose up -d ; DATABASE_URL=postgres://gios:gios@localhost:5432/gios GIOS_DB_DRIVER=pg pnpm -F @gios/db migrate
```

Copy `.env.example` → `.env` for dev (DB URL, object-store dir, log level). Secrets that
matter (provider keys) live in the **OS keychain**, never in `.env` or the repo. See
`CLAUDE.md` → "Bootstrap" for the canonical command list and the ESLint flat-config note.

---

## Repo tree (top 3 levels) — real vs. stub

```
GameDevOS/
├── package.json                  REAL  root: private pnpm workspace + scripts
├── pnpm-workspace.yaml            REAL  packages/* + apps/* (workers excluded — uv)
├── tsconfig.base.json             REAL  shared compilerOptions + @gios/* path aliases
├── docker-compose.yml             REAL  pgvector/pgvector:pg16, named volume, :5432
├── .env.example .gitignore .editorconfig .prettierrc .eslintrc.cjs   REAL  tooling/config
├── README.md  CLAUDE.md  SCAFFOLD.md                                 REAL  docs
├── _extracted_full.txt  *.pdf     REAL  spec source of truth
├── docs/
│   └── plan/                      REAL  the authoritative plan: 00–19 + correlation matrix
├── packages/
│   ├── shared/                    @gios/shared — the cross-language contract
│   │   ├── package.json tsconfig.json README.md                      REAL
│   │   └── src/
│   │       ├── enums.ts            REAL  confidence ladder, 7 NA codes, 6 tiers, claim types
│   │       ├── source-item.ts      REAL  zod schema (frozen P0 contract)
│   │       ├── claim.ts            REAL  zod schema
│   │       ├── adapter-result.ts   REAL  zod schema (§20.1 canonical shape — frozen for P2)
│   │       ├── dossier.ts          REAL  zod schema (§8/§22 shape)
│   │       ├── verifier-report.ts  REAL  zod schema (Appendix B)
│   │       ├── job-payload.ts      REAL  worker_jobs dispatch payload contract
│   │       ├── emit-json-schema.ts REAL  zod → dist/schema/*.json emitter
│   │       └── index.ts            REAL  barrel export
│   ├── core/                      @gios/core — TS orchestration + adapters + API
│   │   ├── package.json tsconfig.json                                REAL
│   │   └── src/
│   │       ├── index.ts            REAL  barrel
│   │       ├── db/pool.ts          REAL  pg pool helper
│   │       ├── queue/boss.ts       STUB  pg-boss bootstrap (TODO: wire to live boss)
│   │       ├── queue/lanes.ts      REAL  priority-lane definitions (§19.2)
│   │       ├── queue/dispatch.ts   STUB  TS→worker_jobs enqueue (TODO: full dispatch)
│   │       ├── providers/          STUB  provider-adapter iface + claude/openai/registry
│   │       │                              (frozen P1 contract; NOT wired in P0 — no LLM calls)
│   │       ├── services/source-service.ts   STUB  PR-001 create-source-first (TODO)
│   │       ├── services/data-boundary.ts    STUB  egress guard before model calls (TODO)
│   │       └── api/handlers.ts     STUB  /sources etc. handlers (TODO)
│   └── db/                        @gios/db — migrations + runner + seed
│       ├── package.json tsconfig.json README.md                      REAL
│       ├── src/{index,migrate,seed,config}.ts   REAL  tsx migration runner + seed
│       └── migrations/0001–0008 *.sql           REAL  extensions, enums, evidence,
│                                                       dossiers, library, inspiration/market,
│                                                       ops, queue/DLQ/cancellation
├── apps/
│   └── desktop/                   @gios/desktop — Tauri 2 app
│       ├── package.json tsconfig.json vite.config.ts index.html      REAL
│       ├── src/                   React 19 + Tailwind v4 frontend
│       │   ├── main.tsx app.tsx styles.css                           REAL  app shell + TW v4
│       │   ├── components/*.tsx    STUB  confidence-badge, na-reason, source-count,
│       │   │                              stale-warning, verifier-status, policy-boundary,
│       │   │                              screen-scaffold (render correctness primitives)
│       │   └── screens/*.tsx       STUB  inbox, evidence-library, tracked-games, dossier-view,
│       │                                  verifier-queue, market-radar, inspiration-graph,
│       │                                  asset-library, code-library, projects, admin-settings
│       └── src-tauri/             Rust core
│           ├── Cargo.toml tauri.conf.json build.rs capabilities/main.json   REAL
│           ├── icons/README.md     REAL  (placeholder — real icons TODO)
│           └── src/{main,lib}.rs   STUB  read-only commands: walk_project, hash_file,
│                                          keychain get/set, scan_secrets, create_source
└── services/
    └── workers/                   gios-workers — Python fleet (uv)
        ├── pyproject.toml .python-version README.md                  REAL
        └── src/gios_workers/
            ├── __init__.py config.py db.py                           REAL  config + psycopg
            ├── queue.py            STUB  worker_jobs poller: claim/complete/fail/DLQ/cancel
            ├── schemas.py          STUB  loads @gios/shared JSON Schemas; validates
            ├── main.py             STUB  consumer loop entrypoint
            ├── adapters/           STUB  base + web_article + document (no network yet)
            ├── agents/             STUB  base + extractor + verifier (NO LLM in P0)
            └── indexers/           STUB  base + godot + unity + roblox (read-only, PR-005)
```

**What "REAL" means here:** the file is functional configuration or a finished contract
(schemas, migrations, build config, path aliases) — not a placeholder. **What "STUB"
means:** an honest scaffold that compiles/imports, exposes the right shape, and is marked
with `TODO`; it does not perform real work yet (no live queue, no network fetch, no model
call). Provider adapters are deliberately STUB and **must not be wired live during P0.**

---

## Phase 0 task list — all complete ✅

Every task below is **done and verified** (the canonical gate is `packages/core/test/p0-exit-gate.test.ts`).
Kept for the record, from [`docs/plan/16-roadmap-phases-tasks.md`](./docs/plan/16-roadmap-phases-tasks.md) §6:

| # | Task | Done-when | Touches |
| --- | --- | --- | --- |
| **0.3** | docker-compose Postgres 16 + pgvector; migration runner; migration 0001 enables `vector`. | `docker compose up -d` + `pnpm -F @gios/db migrate` → `vector` extension present; health check green. | `docker-compose.yml`, `packages/db/src/migrate.ts`, `migrations/0001_extensions.sql` |
| **0.4** | `source_items` migration exactly per the §11 / p.19 DDL, plus indexes on `content_hash` and `canonical_url`; up/down reversible. | Table exists with the full column set; rollback is clean. | `packages/db/migrations/` (verify `0003_core_evidence.sql` matches `docs/plan/09-data-model.md`) |
| **0.5** | Freeze the shared contracts: zod + JSON Schema for `source-item` and `adapter-result`, emitted for Python. | `pnpm -F @gios/shared build` writes `dist/schema/*.json`; sample payloads validate in both TS (zod) and Python (jsonschema). | `packages/shared/src/*.ts`, `emit-json-schema.ts`; `services/workers/src/gios_workers/schemas.py` |
| **0.6** | Durable queue round-trip: pg-boss in core + Python consumer harness; one no-op job with durable id, idempotency key, retry policy that **survives process kill**. | A TS-enqueued job is consumed in Python and resumes after a kill. | `packages/core/src/queue/{boss,dispatch}.ts`, `migrations/0008_queue_dlq_cancellation.sql`, `services/workers/src/gios_workers/queue.py` + `main.py` |
| **0.9** | `POST /sources` Tauri command: create the `source_item` **synchronously, before any validation or fetch** (PR-001); assign an immutable id; set `privacy_mode` (default `local_only` for local paths). Empty/unsafe input is the only rejection. | Row exists instantly on capture; resubmit handled by 0.11 idempotency. | `apps/desktop/src-tauri/src/lib.rs` (`create_source`), `packages/core/src/services/source-service.ts`, `api/handlers.ts` |
| **0.14** | Inbox UI: capture / batch paste / screenshot upload / local-path registration / tag / cancel / retry; a status card appears **instantly** on capture and shows live state. | Manual capture renders a live state card; cancel observes the cancellation token. | `apps/desktop/src/screens/inbox-screen.tsx`, `components/source-count.tsx`, `screen-scaffold.tsx` |

Beyond the §6 list, Phase 0 also landed: the content-addressed object store, the in-process worker
+ failure-safe fetch state machine (0.12–0.13), the source-card trust UI + Evidence Library
(0.15–0.16), the native Rust commands (walk/hash/secret-scan/keychain), and the **0.18 exit-gate
test**. The gate is **green**.

## Next: Phase 1 (One-Link-to-Dossier)

The gate is green, so Phase 1 may begin. The seam is ready: the worker takes an injected `fetcher`
(`packages/core/src/queue/worker.ts`) — Phase 1's **Steam adapter** plugs in there as the real
fetcher (decisions-log D-001), and the **provider adapters** (`packages/core/src/providers/`, Claude
first) get wired for the first LLM-backed steps **behind the data-boundary guard**. See
[`docs/plan/16`](./docs/plan/16-roadmap-phases-tasks.md) P1 and `docs/plan/05-agent-system.md`.
