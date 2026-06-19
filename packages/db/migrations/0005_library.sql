-- 0005_library.sql
-- Source: docs/plan/09-data-model.md §5 (Studio asset & code library, PR-005) —
-- assets, code_blocks, secret_scan_findings.
--
-- Note on `projects`: the area task lists `projects` under this migration, but `source_items`
-- (0003) carries a FK to projects(id), so the projects table is created earlier in 0003 to
-- satisfy that dependency. It is intentionally NOT re-created here. -- beyond-spec (ordering)
--
-- FK ordering: assets.index_run_id / code_blocks.index_run_id reference research_runs, which
-- lands in 0007_ops; those FKs are backfilled there (doc §8.2 deferred-FK pattern).

-- @UP

-- §5.1 assets — spec DDL expanded. embedding for §12 style-to-asset search; license_status
-- defaults to 'restricted' (§23: unknown license defaults to restricted).
CREATE TABLE assets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
  entity_id       UUID REFERENCES entities(id) ON DELETE SET NULL,
  engine          TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  asset_type      TEXT,                      -- sprite|tileset|model|material|shader|vfx|font|audio|scene|prefab|resource|plugin
  path_or_uri     TEXT,
  content_hash    TEXT,                      -- Rust hash; drives 'changed' state (§19)
  preview_uri     TEXT,
  preview_text    TEXT,                      -- description for embedding
  embedding       VECTOR(1536),              -- §12 semantic style search (dim placeholder; OQ1)
  license         TEXT,
  license_status  TEXT NOT NULL DEFAULT 'restricted'
                    CHECK (license_status IN ('restricted','permissive','proprietary','unknown','cleared')), -- §23
  tags            TEXT[] NOT NULL DEFAULT '{}',
  dependencies    JSONB NOT NULL DEFAULT '{}'::jsonb,
  reuse_notes     TEXT,
  index_run_id    UUID,                      -- research_runs FK backfilled in 0007
  fts             TSVECTOR,
  last_indexed_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, path_or_uri)
);

-- §5.2 code_blocks — spec DDL expanded. summary_embedding for §12 code-pattern search.
CREATE TABLE code_blocks (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        UUID REFERENCES projects(id) ON DELETE CASCADE,
  entity_id         UUID REFERENCES entities(id) ON DELETE SET NULL,
  engine            TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  language          TEXT,                     -- gdscript|csharp|luau|...
  module_name       TEXT,
  file_path         TEXT,
  content_hash      TEXT,
  summary           TEXT,
  summary_embedding VECTOR(1536),             -- §12 code-pattern semantic search (dim placeholder; OQ1)
  public_api        JSONB NOT NULL DEFAULT '{}'::jsonb,   -- §9 public_api
  reusable_pattern  TEXT,
  dependencies      JSONB NOT NULL DEFAULT '{}'::jsonb,
  tests_present     BOOLEAN,                  -- §9 tests_present
  quality_notes     TEXT,                     -- §9 quality_notes
  index_run_id      UUID,                     -- research_runs FK backfilled in 0007
  fts               TSVECTOR,
  last_indexed_at   TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, file_path, module_name)
);

-- §5.3 secret_scan_findings — §15/§23 secret scanner. Rust scanner writes redacted findings;
-- the raw secret is NEVER stored (§15). Blocks external upload until cleared (§23).
CREATE TABLE secret_scan_findings (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       UUID REFERENCES projects(id) ON DELETE CASCADE,
  file_path        TEXT NOT NULL,
  rule_id          TEXT NOT NULL,             -- detector that matched
  severity         finding_severity NOT NULL,
  redacted_excerpt TEXT,                      -- masked; NEVER store the raw secret (§15)
  suggested_action TEXT,
  status           TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','cleared','false_positive')),
  blocks_upload    BOOLEAN NOT NULL DEFAULT TRUE,  -- §23: block external upload until cleared
  detected_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_by       TEXT,
  cleared_at       TIMESTAMPTZ
);

-- @DOWN

DROP TABLE IF EXISTS secret_scan_findings;
DROP TABLE IF EXISTS code_blocks;
DROP TABLE IF EXISTS assets;
