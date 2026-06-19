# gios-workers — Python Worker Fleet

The Python sidecar of the Phoenix Feather **Game Intelligence OS**. It is one of the
five processes described in [`docs/plan/02-architecture.md`](../../docs/plan/02-architecture.md):
a **queue consumer** that does fetch / extract / resolve / research / synthesize / verify /
index work and writes *proposals* (claims, candidate entities, dossier drafts) back to Postgres
— never canonical truth (agents propose; humans approve).

> Status: **scaffold**. Every adapter / agent / indexer here is an *honest stub* — it returns a
> well-formed, schema-shaped result with `TODO` markers, never fabricated data. No real network
> calls are made yet.

## Where it sits

```
TS core (packages/core) ──pg-boss──▶ Postgres `worker_jobs`  ◀──SELECT … FOR UPDATE SKIP LOCKED── gios-workers
        (producer / orchestrator)            (durable dispatch)               (this package, consumer)
```

- **TS core owns the queue** (pg-boss, lanes, budgets, retries, DLQ, cancellation issuance,
  traces). See `docs/plan/15-job-queue-orchestration.md`.
- **This fleet consumes** `worker_jobs` rows, executes the job, reports `quota_usage`, polls the
  cancellation token between expensive steps, and marks the row done / failed.
- **Contracts are shared**: `@gios/shared` emits JSON Schemas to `packages/shared/dist/schema/*.json`
  (`source-item`, `claim`, `adapter-result`, `dossier`, `verifier-report`). We validate against the
  *same* schemas the TS core binds with zod. See [`schemas.py`](src/gios_workers/schemas.py).

> **Cross-language dispatch (`worker_jobs`)** is a *beyond-spec* bridge: the plan's §15 queue layer
> is pg-boss (TS-only). The monorepo contract adds a Postgres `worker_jobs` table so TS can hand
> work to Python with `SELECT … FOR UPDATE SKIP LOCKED`. Its column shape is defined on the consumer
> side in [`queue.py`](src/gios_workers/queue.py) and must match the `packages/db` migration.

## Non-negotiables honored here

- **Evidence before synthesis** — adapters emit candidate claims/entities, never canon.
- **NA-with-reason, not blanks** — every un-collectable field gets an `NA_*` reason code.
- **Provider independence (PR-008)** — no `openai` / `anthropic` SDK in `dependencies`.
- **Secrets never in prompts/traces/logs** — `structlog` config redacts; secret scanning is the
  Rust shell's job and runs *before* any Python parser sees a file body (§23 / §7-indexers doc).
- **Read-only local indexing (PR-005)** — indexers parse a Rust-produced `FileManifest`; they open
  nothing for write and never mutate a project.
- **Refreshability** — mutable claims carry `last_checked_at` + `stale_after`.

## Layout

```
src/gios_workers/
  config.py            # env config (DATABASE_URL, object store dir, log level) via dotenv + structlog
  db.py                # psycopg connection helpers
  queue.py             # worker_jobs poller: claim / complete / fail (retry+DLQ), cancellation check
  schemas.py           # loads @gios/shared JSON Schemas; validates payloads (pydantic + jsonschema)
  adapters/            # source adapters (canonical §20.1 adapter-result dict)
    base.py            #   Adapter ABC
    web_article.py     #   Readability/Playwright stub
    document.py        #   Unstructured/OCR stub
  agents/              # pipeline agents (uniform 5-step algorithm)
    base.py            #   Agent ABC
    extractor.py       #   stub
    verifier.py        #   stub (Appendix B verifier-report shape)
  indexers/            # read-only engine indexers (PR-005)
    base.py            #   Indexer ABC (consumes Rust FileManifest)
    godot.py           #   project.godot / .tscn / .gd stubs
    unity.py           #   Assets/.meta GUID/YAML stubs (ignore Library)
    roblox.py          #   Rojo/Luau/require-graph stubs
  main.py              # worker entrypoint loop
```

## Dev

This is part of the pnpm + uv monorepo. **Do not run installs from here in CI scaffolding.**
In a real dev environment:

```bash
# from services/workers
uv sync                     # core deps
uv sync --extra extract     # + Unstructured/Playwright (heavy)
uv run gios-workers         # start the consumer loop
uv run ruff check .
uv run mypy
uv run pytest
```

`DATABASE_URL` and friends are read from the environment or a local `.env` (see `config.py`).
In production these are injected by the Rust core at sidecar start; secrets come from the OS
keychain, never a committed file.
