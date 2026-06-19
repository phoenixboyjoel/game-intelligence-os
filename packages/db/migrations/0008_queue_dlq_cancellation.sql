-- 0008_queue_dlq_cancellation.sql
-- SUPERSEDED — intentionally a no-op. Do not add DDL here; see the note below.
--
-- This migration originally created `dead_letter` (doc 15 §10.2) and `cancellation` (doc 15 §13)
-- as standalone tables. During coherence repair the cross-language queue was reconciled onto
-- **option (a)**: a real `worker_jobs` durable hand-off table (doc §3.1 `job` projection) consumed
-- by the Python fleet with `SELECT ... FOR UPDATE SKIP LOCKED`, alongside the thin `job_links`
-- pg-boss mirror. As part of that reconciliation, `0007_ops.sql` now creates ALL THREE operational
-- queue tables inline — `worker_jobs`, `dead_letter`, and `cancellation` — with columns that match
-- exactly what packages/core/src/queue/{dispatch.ts,boss.ts} and
-- services/workers/src/gios_workers/queue.py read and write.
--
-- Re-creating `dead_letter` / `cancellation` here would therefore throw `relation already exists`
-- and break `pnpm db:migrate` at this step. The tables are intact in 0007; this file is kept (not
-- deleted) so the zero-padded migration sequence and any already-recorded `schema_migrations`
-- rows stay stable. The runner records a row for this name with no schema effect.
-- -- beyond-spec (coherence repair: queue tables consolidated into 0007 under ADR-0003 reframed)

-- @UP

-- No-op: dead_letter + cancellation (and worker_jobs) are created in 0007_ops.sql.
SELECT 1;

-- @DOWN

-- No-op: nothing to roll back here. The queue tables roll back with 0007_ops.sql @DOWN.
SELECT 1;
