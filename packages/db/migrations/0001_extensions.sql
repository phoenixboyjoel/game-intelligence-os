-- 0001_extensions.sql
-- Source: docs/plan/09-data-model.md §2 (Extensions) and §14 (Migrations plan, Phase 0).
-- Required PostgreSQL extensions for the evidence ledger.
-- Migrations are split into @UP / @DOWN sections; the runner (src/migrate.ts) applies one direction.

-- @UP

-- gen_random_uuid() for all UUID primary keys (§2 Conventions). It is a CORE function in
-- PostgreSQL 13+ (PG16 server and the embedded PGlite build), so NO pgcrypto extension is
-- required. Dropping that dependency keeps the surface minimal and lets the identical migrations
-- run on the bundled embedded database. -- beyond-spec (dependency reduction; see ADR-0004 refinement)

-- pgvector for embedding columns + HNSW indexes [S38].
CREATE EXTENSION IF NOT EXISTS vector;

-- trigram fuzzy match for entity aliases / dedupe (PR-002).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- §14: "Migration 0001 runs CREATE SCHEMA IF NOT EXISTS pgboss; so pg-boss installs into a
-- known schema." pg-boss creates its own objects at runtime via boss.start(); packages/db only
-- guarantees the schema exists so the queue engine and the job_links mirror (0007) align.
CREATE SCHEMA IF NOT EXISTS pgboss;

-- @DOWN

-- Reversible: drop the schema we created. Extensions are intentionally NOT dropped on rollback —
-- pgcrypto/vector/pg_trgm may be shared by other schemas and dropping them is destructive; a
-- full teardown is a database drop, not a migration rollback. -- beyond-spec (rollback policy detail)
DROP SCHEMA IF EXISTS pgboss CASCADE;
