# Game Intelligence OS

**Phoenix Feather Studios — an evidence-first studio research & memory desktop app.**

Game Intelligence OS (GIOS) is a local-first desktop application that captures sources,
researches games and studios, builds versioned dossiers from cited evidence, indexes the
studio's own Godot / Unity / Roblox projects read-only, and tracks market signals — all
under a strict correctness model where **evidence comes before synthesis** and **agents
propose while humans approve**.

> The authoritative plan lives in [`docs/plan/`](./docs/plan/) (docs `00`–`19` + the
> [PDF correlation matrix](./docs/plan/pdf-correlation-matrix.md)). The source of truth
> above the plan is the spec extraction in `_extracted_full.txt` and the bundled PDF.

---

## Non-negotiables (the correctness model)

These rules govern every package in this repo. They are not optional polish.

- **Evidence before synthesis.** A `source_item` is created _immediately_ on capture,
  before any validation or research (PR-001). A source that fails to fetch still survives
  as a visible, labeled state — never lost work.
- **NA-with-reason, never blanks.** Unknown dossier fields carry a reason code, not an
  empty value.
- **Facts / interpretations / predictions / internal claims are separated.** Every claim
  carries its `claim_type` through every layer.
- **Agents propose, humans approve.** Canonical truth changes only through the API +
  RBAC + Audit path, and only via an approved patch (PR-009).
- **Refreshability.** Mutable claims/signals carry `last_verified_at` + `stale_after`;
  scheduled refresh creates a _new observation_ and never erases old evidence (PR-007).
- **Read-only local indexing.** The native file walker opens project files read-only and
  hashes them; no project files change after a scan (PR-005).
- **Secrets never leak.** Provider keys live in the OS keychain and never appear in
  prompts, traces, logs, or responses.
- **Official APIs only.** No scraping against terms, no paywall bypass; policy is code.
- **Provider independence (PR-008).** No agent or worker imports a vendor SDK directly;
  all LLM calls route through `packages/core` provider adapters.

---

## Architecture at a glance

One installed **Tauri 2 desktop app** composed of cooperating OS processes
(see [`docs/plan/02-architecture.md`](./docs/plan/02-architecture.md)):

```
┌───────────────────────────────────────────────────────────────────────┐
│ Tauri Desktop App                                                       │
│  WebView (React 19 + TS + Vite + Tailwind v4)  <—Tauri IPC—>  Rust Core │
│        │ loopback HTTP/WS (127.0.0.1, token)         │  walk/hash/      │
│        ▼                                             │  keychain/scan   │
│  TS Core Service (sidecar): API+RBAC+Audit, pg-boss orchestrator,       │
│    Search/RAG, provider adapters (Claude-first, OpenAI second)          │
│        │ pg-boss jobs                                                    │
│        ▼                                                                 │
│  Python Worker Fleet (sidecar): fetch/extract/resolve/research/         │
│    synthesize/market/verify/index — queue consumers                     │
│        │ SQL (127.0.0.1)                                                 │
│        ▼                                                                 │
│  PostgreSQL + pgvector: canonical truth · pg-boss queue · FTS · vectors │
│  Local object store (filesystem) · Secrets in OS Credential Manager     │
└───────────────────────────────────────────────────────────────────────┘
```

The key architecture decisions are recorded as ADRs in
[`docs/plan/19-adr-log.md`](./docs/plan/19-adr-log.md): Tauri over web (ADR-0001),
polyglot TS/Python/Rust split (ADR-0002), **pg-boss** over Redis/Temporal (ADR-0003),
single Postgres+pgvector datastore (ADR-0004), Claude-first behind a mandatory adapter
(ADR-0005), local-filesystem object store (ADR-0006), Postgres FTS+pgvector hybrid search
(ADR-0007), the pnpm+uv monorepo with a shared schema package (ADR-0008), and
Playwright+Readability for policy-gated web fetch (ADR-0009).

---

## Monorepo layout

This is a **pnpm workspace** (TypeScript/JS) **+ a uv-managed Python project** (workers).

| Path                | npm / project name | Role                                                                    |
| ------------------- | ------------------ | ----------------------------------------------------------------------- |
| `packages/shared/`  | `@gios/shared`     | zod schemas + emitted JSON Schema — the **cross-language contract**.    |
| `packages/core/`    | `@gios/core`       | TS orchestration, provider adapters, pg-boss queue, API handlers.       |
| `packages/db/`      | `@gios/db`         | SQL migrations + runner + seed (Postgres + pgvector + pg-boss + audit). |
| `apps/desktop/`     | `@gios/desktop`    | Tauri 2 app: `src-tauri/` (Rust core) + `src/` (React + Vite + TW v4).  |
| `services/workers/` | `gios-workers`     | Python worker fleet (uv/pyproject): queue consumers + parsers.          |

`@gios/core`, `@gios/desktop`, and `@gios/db` all depend on `@gios/shared` via
`workspace:*`. `packages/shared` emits JSON Schema to `packages/shared/dist/schema/*.json`
so the Python workers load the **same** contracts (`source-item`, `claim`, `adapter-result`,
`dossier`, `verifier-report`).

The cross-language **job handoff**: TS core uses pg-boss for durable scheduling/retries;
cross-language dispatch is a Postgres table consumed with `SELECT … FOR UPDATE SKIP LOCKED`
by Python (see [`docs/plan/15-job-queue-orchestration.md`](./docs/plan/15-job-queue-orchestration.md)).

---

## Stack & versions

- **TypeScript** `^5.7`, `@types/node ^22`, `tsx ^4`
- **React** `^19`, `react-dom ^19`, `react-router-dom ^7`
- **Vite** `^6`, `@vitejs/plugin-react ^4`
- **Tailwind CSS** `^4` (`@tailwindcss/vite ^4`)
- **Tauri** `@tauri-apps/api ^2`, `@tauri-apps/cli ^2`; Rust crates `tauri "2"`,
  `tauri-build "2"`, `serde`/`serde_json`, `keyring "3"`, `sha2`, `ignore`, `regex`
- **Schemas** `zod ^3.24`, `zod-to-json-schema ^3.24`
- **Queue / DB** `pg-boss ^10`, `pg ^8`, `@types/pg ^8`
- **Lint / format** `eslint ^9`, `prettier ^3`
- **Python** (`requires-python ">=3.12"`): `pydantic>=2.9`, `psycopg[binary]>=3.2`,
  `httpx>=0.27`, `structlog>=24`, `python-dotenv>=1`, `pyyaml>=6`; dev: `ruff`, `pytest`, `mypy`
- **Database**: `pgvector/pgvector:pg16` (dev via docker-compose; bundled local for distribution)

---

## Prerequisites

- **Node.js** `>=22` and **pnpm** `>=9` (this repo pins `packageManager` to pnpm).
- **Python** `>=3.12` and **uv** (for `services/workers`).
- **Rust** stable toolchain + the Tauri 2 prerequisites for your OS (Windows: WebView2 +
  the MSVC build tools).
- **Docker** — _optional_. The default dev/test/desktop database is **embedded PGlite** (Postgres
  compiled to WASM, in-process — no Docker/Postgres; decisions-log D-008). Docker is only needed if
  you want to run against a real Postgres server instead.

---

## Bootstrap (documented — not run by the scaffold)

> The scaffold creates files only. Run these yourself, in order, the first time.
> No installer or build is executed during scaffolding (no network access).

```bash
# 1. Install JS/TS workspace dependencies (root + all packages/apps).
pnpm install

# 2. Install the Python worker fleet's dependencies (uv-managed venv).
uv sync --project services/workers

# 3. Apply migrations and seed. The DEFAULT DB is embedded PGlite — NO Docker/Postgres needed.
pnpm db:migrate
pnpm db:seed

# 4. Emit JSON Schema from the zod contracts so Python can load them.
pnpm schema:emit              # writes packages/shared/dist/schema/*.json

# 5. Run the pieces (separate terminals):
pnpm -F @gios/core serve      # core HTTP API (embedded DB; migrates on boot) — leave running
pnpm desktop:dev              # Tauri shell + React frontend (Vite HMR in the WebView)

# (optional) Run against a real Postgres server instead of embedded PGlite:
#   cp .env.example .env && docker compose up -d   # or: pnpm dev:db
#   DATABASE_URL=postgres://gios:gios@localhost:5432/gios GIOS_DB_DRIVER=pg pnpm db:migrate
```

### Everyday scripts (root `package.json`)

| Script             | What it does                                                 |
| ------------------ | ------------------------------------------------------------ |
| `pnpm build`       | Recursive build of all `packages/*` and `apps/*`.            |
| `pnpm typecheck`   | Recursive `tsc --noEmit` across TS packages.                 |
| `pnpm lint`        | ESLint 9 across the repo (flat config — `eslint.config.js`). |
| `pnpm format`      | Prettier write; `pnpm format:check` to verify only.          |
| `pnpm db:migrate`  | Run DB migrations (`@gios/db`).                              |
| `pnpm db:seed`     | Seed the database (`@gios/db`).                              |
| `pnpm schema:emit` | Emit JSON Schema from zod (`@gios/shared`).                  |
| `pnpm workers:dev` | Print/launch the uv command for the Python worker fleet.     |
| `pnpm desktop:dev` | `tauri dev` for the desktop app.                             |
| `pnpm dev:db`      | `docker compose up -d` (dev database).                       |

> **Lint note:** ESLint 9 **flat config** lives in `eslint.config.js` (typescript-eslint +
> react-hooks / react-refresh; type-unaware — `tsc` owns type-strictness). `pnpm lint` runs clean with
> no env workaround; the old `.eslintrc.cjs` was removed (CLAUDE.md "Everyday scripts").

---

## Roadmap (phases)

Build order is **ledger first**, then **one narrow dossier pipeline**, then **a harsh
verifier** — never reordered to chase visible features (see
[`docs/plan/16-roadmap-phases-tasks.md`](./docs/plan/16-roadmap-phases-tasks.md)).

| Phase | Theme                                  | Serves                 |
| ----- | -------------------------------------- | ---------------------- |
| P0    | Evidence Ledger (never lose a source)  | PR-001                 |
| P1    | One-Link-to-Dossier MVP + verifier     | PR-002/003/004/008/009 |
| P2    | Multi-source research (compliant)      | PR-001/003             |
| P3    | Read-only asset/code indexing          | PR-005                 |
| P4    | Inspiration bridge (external→internal) | PR-006                 |
| P5    | Market tracking (humble signals)       | PR-007                 |
| P6    | Hardening (RBAC, audit, evals, export) | PR-004/008/009         |

---

## Security & privacy posture

- Provider keys are stored in the **OS keychain**, fetched by the Rust core, and injected
  into sidecars at startup — never committed, never logged, never in prompts/traces.
- `.env` is **dev-only** and gitignored; `.env.example` documents the shape.
- The local object store and indexed project data stay on the machine by default;
  external upload of private files is an explicit human gate.
- A secret scanner runs over locally-read content in both dev and prod.

---

## License

Proprietary — © Phoenix Feather Studios. All rights reserved.
