# @gios/db

PostgreSQL + pgvector schema, migration runner, and seed for the Game Intelligence OS evidence
ledger. The DDL is transcribed faithfully from
[`docs/plan/09-data-model.md`](../../docs/plan/09-data-model.md); the queue/orchestration tables
follow [`docs/plan/15-job-queue-orchestration.md`](../../docs/plan/15-job-queue-orchestration.md).

## Commands

```bash
pnpm --filter @gios/db migrate         # apply all pending migrations
pnpm --filter @gios/db migrate:status  # show applied / pending state
pnpm --filter @gios/db rollback        # roll back the most recent migration
pnpm --filter @gios/db seed            # seed Appendix C freshness_policies + a sample source_item
```

`DATABASE_URL` selects the target (see repo `.env.example`); it defaults to the bundled
`docker-compose.yml` Postgres (`postgres://gios:gios@localhost:5432/gios`).

> Migrations must run **before** the first Python worker boots (doc §14). pg-boss creates its own
> objects at runtime in the `pgboss` schema (created by `0001`) and owns durable
> scheduling/retries/backoff/DLQ/idempotency for the TS-side orchestration steps. The one table
> `@gios/db` DOES hand-author for the queue is `worker_jobs` (0007): the cross-language hand-off row
> the Python fleet claims, because the fleet cannot import pg-boss (TS-only). See the reconciliation
> note below and ADR-0003.

## Migration files

Each `.sql` file has an `-- @UP` section and a reversible `-- @DOWN` section; the runner applies
one direction per file inside a transaction and records it in `schema_migrations`.

| File | Tables / objects | Plan ref |
| --- | --- | --- |
| `0001_extensions.sql` | pgcrypto, vector, pg_trgm; `pgboss` schema | §2, §14 |
| `0002_enums.sql` | all ENUM types; `confidence_bands` (seeded inline); `freshness_policies` (table only) | §2, §10.4 |
| `0003_core_evidence.sql` | projects, source_items, source_media, entities (+ projects FK loop), entity_merges, entity_ambiguities, claims, claim_sources, claim_versions, claim_contradictions | §3 |
| `0004_dossiers.sql` | game_dossiers, dossier_field_versions, verifier_reports, verifier_findings | §4, §8.3 |
| `0005_library.sql` | assets, code_blocks, secret_scan_findings | §5 |
| `0006_inspiration_market.sql` | inspiration_edges, missing_capabilities, prototype_tasks, market_signals, comparables | §6, §7 |
| `0007_ops.sql` | research_runs, agent_runs, deferred-FK backfills, patches, approvals, audit_log, provider_settings, data_boundaries (+global seed), source_policies, `job_links` (pg-boss mirror), `worker_jobs` (cross-language hand-off queue), `dead_letter` (§10.2 DLQ), `cancellation` (§13 run-level cancel signal); all FTS triggers + GIN/HNSW/B-tree/trigram indexes | §8–§12, doc 15 §3.1/§10.2/§13 |
| `0008_queue_dlq_cancellation.sql` | **no-op (superseded)** — `dead_letter` + `cancellation` were folded into 0007 inline; this file is a documented no-op so the migration sequence stays stable (re-creating them here would `already exists`-fail) | — |

## Ordering & reconciliation decisions (cross-area)

- **`projects` lands in `0003`, not `0005`.** `source_items.project_id` (0003) references
  `projects`, so the table must exist earlier than the area task's nominal grouping. The library
  migration (0005) only adds `assets` / `code_blocks` / `secret_scan_findings`.
- **Deferred FKs.** `game_dossiers`, `verifier_reports`, `assets`, `code_blocks`,
  `entity_merges`, `claim_contradictions`, and `inspiration_edges` declare `*_run_id` columns in
  0003–0006 but their FKs to `research_runs` / `agent_runs` are backfilled in `0007` (doc §8.2
  deferred-FK pattern), since those run tables land last.
- **`worker_jobs` AND `job_links` — two distinct tables (cross-language reconciliation).** pg-boss
  is TS-only, but ADR-0002 mandates a **Python** worker fleet as queue *consumers*; the fleet cannot
  import pg-boss. So `0007` creates `worker_jobs` (doc §3.1 `job` projection): the durable
  cross-language hand-off row that `packages/core/.../queue/dispatch.ts` INSERTs and the workers
  claim with `SELECT … FOR UPDATE SKIP LOCKED` (`services/workers/.../queue.py`). `job_links` (doc
  §11) is the *separate* thin mirror tying a pg-boss job to its source/entity/dossier relation for
  the §13 trace/queue UIs. pg-boss still owns durable scheduling/retries/backoff/idempotency for
  TS-side steps; Python only flips `worker_jobs` status + records attempt/result/error, so it does
  **not** reinvent pg-boss's engine. ADR-0003 is reframed accordingly (claiming an app-owned dispatch
  row ≠ the rejected "reinvent the durable queue"). Both tables `-- beyond-spec`.
- **`dead_letter` + `cancellation` are tables, created inline in `0007`.** Doc 15 §10.2
  (`dead_letter`) and §13 (`cancellation`) define both as first-class tables; `queue.py`
  (`_dead_letter()`, `is_cancelled()`) and `dispatch.ts` (`requestCancellation()`) read/write them
  directly, so `0007` materializes them with columns matching those call sites (cancellation's PK
  `research_run_id` is exactly dispatch.ts's `ON CONFLICT` target). This is distinct from
  `research_runs.cancel_requested` (also 0007), which is the run record's own flag; `cancellation`
  is the cross-language signal workers poll between expensive steps. `dead_letter.job_id`
  references `worker_jobs(id)`. (`0008_queue_dlq_cancellation.sql` is a no-op that records this
  consolidation — see the migration-files table.)
- **`index_runs` → `research_runs` (`run_kind = 'index'`).** Doc §8.1 reuses `research_runs` for
  the read-only project index runs; no separate table is invented.
- **`prototype_tasks`** has no §11 DDL in the spec; it is grounded in the inspiration-graph
  `prototype` edge target (§6) and the §24.2 prototype decision frame, and marked `-- beyond-spec`.
- **`agent_runs` is the trace store.** Doc §8.2 embeds the §19.2 trace fields (prompt/schema
  version, source IDs, model, cost, output hash) directly on `agent_runs` rather than a separate
  `agent_trace` table (the latter is a `packages/core` concern in doc 15).

## Open questions carried from the plan

Embedding dimension is a `VECTOR(1536)` placeholder (doc OQ1 — fix before any HNSW index ships in
production); inspiration-edge polymorphism (OQ2); `projects`⇄`entities` duality (OQ3); `game_id`
type enforcement (OQ4); field-level NA codes (OQ5). See doc §"Open questions / TODO".
