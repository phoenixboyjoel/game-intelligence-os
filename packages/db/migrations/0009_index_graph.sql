-- 0009_index_graph.sql
-- Source: docs/plan/07-internal-library-indexers.md §3.3 (dependency_edges) + §4 (upload gating).
-- Phase 3 read-only engine indexing additions:
--   * dependency_edges — the §23 dependency graph (advisory; engine import rules remain source of truth).
--   * assets.upload_blocked / code_blocks.upload_blocked — the §23 secret-scan hard block: a file with
--     a positive secret finding is excluded from any external exposure above local_only until cleared.
-- The assets/code_blocks/secret_scan_findings tables themselves are in 0005_library.sql.

-- @UP

ALTER TABLE assets ADD COLUMN IF NOT EXISTS upload_blocked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE code_blocks ADD COLUMN IF NOT EXISTS upload_blocked BOOLEAN NOT NULL DEFAULT FALSE;

-- §3.2 cross-engine capability tags (beyond the §11 representative DDL) — what makes the library
-- answer "which projects have a movement system?" (§5.6). Never asserts portability by itself.
ALTER TABLE code_blocks ADD COLUMN IF NOT EXISTS capability_tags TEXT[] NOT NULL DEFAULT '{}';

-- §23 dependency graph: typed edges between internal endpoints (assets/code_blocks). `resolved=false`
-- marks an orphaned/unresolved target (e.g. a Unity GUID with no matching .meta). Advisory only.
CREATE TABLE dependency_edges (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  src_kind    TEXT NOT NULL CHECK (src_kind IN ('asset','code_block')),
  src_id      UUID NOT NULL,
  dst_kind    TEXT NOT NULL CHECK (dst_kind IN ('asset','code_block')),
  dst_id      UUID NOT NULL,
  relation    TEXT NOT NULL,  -- requires|instances|extends|references_guid|uses_asset
  resolved    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (src_kind, src_id, dst_kind, dst_id, relation)
);
CREATE INDEX ix_dependency_edges_project ON dependency_edges (project_id);

-- @DOWN

DROP TABLE IF EXISTS dependency_edges;
ALTER TABLE code_blocks DROP COLUMN IF EXISTS capability_tags;
ALTER TABLE code_blocks DROP COLUMN IF EXISTS upload_blocked;
ALTER TABLE assets DROP COLUMN IF EXISTS upload_blocked;
