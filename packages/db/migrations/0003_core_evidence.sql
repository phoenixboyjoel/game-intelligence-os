-- 0003_core_evidence.sql
-- Source: docs/plan/09-data-model.md §3 (Core relational truth) — projects, source_items,
-- source_media, entities, entity_merges, entity_ambiguities, claims, claim_sources,
-- claim_versions, claim_contradictions.
-- This is the evidence ledger (PR-001/PR-002/PR-003/PR-009): source_items and claims are
-- first-class; dossiers (0004) are a view over claims, never the canonical fact store.

-- @UP

-- §3.1 projects — internal Phoenix Feather game projects. The local engine path lives here so
-- the read-only Rust walker has a registration record. entity_id FK is closed after entities.
CREATE TABLE projects (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  slug               TEXT NOT NULL UNIQUE,
  engine             TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  local_path         TEXT,                 -- registered read-only root (PR-001, §19.1)
  pillars            JSONB NOT NULL DEFAULT '[]'::jsonb,  -- §13 Projects: design pillars
  description        TEXT,
  default_boundary   data_boundary_level NOT NULL DEFAULT 'local_only', -- §15 default
  entity_id          UUID,                 -- projects are entities (§4); FK added after entities
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §3.2 source_items — the evidence ledger (PR-001). source_item is created BEFORE validation
-- (§19.1 URL capture); the original input is never lost.
CREATE TABLE source_items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type     TEXT NOT NULL,            -- url|screenshot|youtube|x|steam|itch|roblox|godot_local|unity_local|web|document|note
  original_url    TEXT,
  canonical_url   TEXT,
  platform        TEXT,
  title           TEXT,
  raw_text        TEXT,
  raw_json_uri    TEXT,                      -- object-store://...  (§20.1 raw_payload_uri)
  snapshot_uri    TEXT,                      -- object-store://...  (HTML/screenshot snapshot)
  content_hash    TEXT,                      -- Rust-computed; idempotency + change detection
  access_status   fetch_status,             -- §20.1 fetch_status
  state           source_item_state NOT NULL DEFAULT 'submitted',  -- §5/§19 machine
  source_tier     source_tier,              -- §2 tier classification
  adapter_name    TEXT,                      -- which adapter handled it (§20.1)
  adapter_version TEXT,
  submitted_by    TEXT,                      -- §19.1 submitted_by
  privacy_mode    data_boundary_level NOT NULL DEFAULT 'local_only', -- §19.1 privacy_mode; §1/§15 local-only floor
  policy_notes    JSONB NOT NULL DEFAULT '[]'::jsonb,  -- §20.1 policy_notes
  external_ids    JSONB NOT NULL DEFAULT '{}'::jsonb,  -- §20.1 external_ids (steam_appid, video_id, ...)
  quota_usage     JSONB,                     -- §20.1 quota_usage {provider, units, cost_usd_estimate}
  last_error      JSONB,                     -- error category + message for retryable/terminal
  idempotency_key TEXT,                      -- §19.2 idempotency
  project_id      UUID REFERENCES projects(id) ON DELETE SET NULL, -- local-file sources
  fts             TSVECTOR,                  -- §12 full-text (title + raw_text)
  submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  fetched_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §19.2 idempotency: one live source per idempotency key unless user forces re-snapshot.
CREATE UNIQUE INDEX uq_source_items_idem
  ON source_items (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- §3.3 source_media — normalized media references (§20.1 adapter media[]). Bytes live only in
-- the object store; this table keeps content hashes queryable for dedupe.
CREATE TABLE source_media (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id UUID NOT NULL REFERENCES source_items(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('image','video','thumbnail','audio','document')),
  uri            TEXT NOT NULL,             -- object-store://...
  content_hash   TEXT,
  width          INT,
  height         INT,
  duration_s     NUMERIC,
  ocr_confidence NUMERIC,                   -- §6 document/file adapter
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §3.4 entities — canonical registry (PR-002). embedding for §12 semantic search.
CREATE TABLE entities (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type    TEXT NOT NULL CHECK (entity_type IN
                   ('game','studio','person','engine','mechanic','genre','project','asset','code_block')),
  canonical_name TEXT NOT NULL,
  aliases        TEXT[] NOT NULL DEFAULT '{}',
  external_ids   JSONB NOT NULL DEFAULT '{}'::jsonb,  -- {igdb_id, steam_appid, universe_id, ...}
  summary        TEXT,                                 -- for embedding + dossier identity
  embedding      VECTOR(1536),                         -- §12 semantic search (dim placeholder; OQ1)
  merged_into_id UUID REFERENCES entities(id) ON DELETE SET NULL, -- §19 merge result (non-destructive)
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (entity_type, canonical_name)                 -- spec DDL constraint
);

-- Close the projects.entity_id loop now that entities exists (§3.4).
ALTER TABLE projects
  ADD CONSTRAINT fk_projects_entity FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE SET NULL;

-- §3.5 entity_merges — auditable, reversible merge record (§7 "prefer ambiguity over wrong merge").
-- proposed_by_run FK to agent_runs is added in 0007 (agent_runs lands later).
CREATE TABLE entity_merges (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE, -- the duplicate
  target_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE, -- survivor
  status           TEXT NOT NULL DEFAULT 'proposed'
                     CHECK (status IN ('proposed','approved','rejected','reverted')),
  rationale        TEXT,
  proposed_by_run  UUID,                     -- FK to agent_runs added in 0007
  approved_by      TEXT,
  approved_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_entity_id <> target_entity_id)
);

-- §3.5 entity_ambiguities — open ambiguities the resolver could not decide (§19 first-class state).
CREATE TABLE entity_ambiguities (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id       UUID REFERENCES source_items(id) ON DELETE CASCADE,
  observed_name        TEXT NOT NULL,
  candidate_entity_ids UUID[] NOT NULL DEFAULT '{}',
  context              JSONB NOT NULL DEFAULT '{}'::jsonb,
  status               TEXT NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open','resolved','dismissed')),
  resolved_entity_id   UUID REFERENCES entities(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at          TIMESTAMPTZ
);

-- §3.6 claims — the claim ledger (PR-003/PR-009). Correctness invariants from §2 enforced here.
CREATE TABLE claims (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,
  claim_type        TEXT NOT NULL,          -- semantic key, e.g. 'release_date','core_loop.5_second'
  claim_class       claim_class NOT NULL,   -- §2 factual|interpretive|predictive|internal
  field_path        TEXT,                   -- §8/§22 dossier field this claim backs (e.g. 'identity.developer')
  claim_text        TEXT NOT NULL,
  normalized_value  JSONB,                   -- structured value; NULL when NA
  confidence        confidence_label NOT NULL,
  confidence_score  NUMERIC(4,3),
  na_reason         na_reason_code,          -- §2; required iff confidence='na'
  analysis_basis    TEXT,                    -- §8 interpretive/predictive must cite basis
  state             claim_state NOT NULL DEFAULT 'proposed',  -- §19
  verifier_status   TEXT,                    -- last verifier verdict tag (denormalized for queue speed)
  embedding         VECTOR(1536),            -- §12 semantic search (dim placeholder; OQ1)
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at  TIMESTAMPTZ,
  last_checked_at   TIMESTAMPTZ,             -- §2/§6 freshness anchor for refresh agent
  stale_after       TIMESTAMPTZ,             -- §2/AppC; computed from freshness_policies
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- correctness invariants from §2:
  CONSTRAINT ck_na_reason    CHECK ((confidence = 'na') = (na_reason IS NOT NULL)),
  CONSTRAINT ck_na_value     CHECK (confidence <> 'na' OR normalized_value IS NULL),
  CONSTRAINT ck_interp_basis CHECK (claim_class = 'factual' OR confidence = 'na' OR analysis_basis IS NOT NULL)
);

-- §3.7 claim_sources — evidence links (spec DDL composite PK retained verbatim).
CREATE TABLE claim_sources (
  claim_id         UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  source_item_id   UUID NOT NULL REFERENCES source_items(id) ON DELETE CASCADE,
  relationship     claim_source_relationship NOT NULL,   -- supports|contradicts|mentions|context
  quote_or_pointer TEXT,                                  -- exact quote / locator into the snapshot
  source_tier      source_tier,                           -- tier as judged at link time (§8 evidence table)
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (claim_id, source_item_id, relationship)    -- spec DDL composite PK
);

-- §3.8 claim_versions — append-only history (PR-009 field diffs).
CREATE TABLE claim_versions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id      UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  version       INT NOT NULL,
  snapshot      JSONB NOT NULL,          -- full claim row at this version (diffable)
  changed_by    TEXT,                    -- user or agent_run id
  change_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (claim_id, version)
);

-- §3.8 claim_contradictions — the explicit contradiction edge §2 names.
-- detected_by_run FK to agent_runs added in 0007.
CREATE TABLE claim_contradictions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id             UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  contradicts_claim_id UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  detected_by_run      UUID,                     -- FK to agent_runs added in 0007
  status               TEXT NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open','resolved','accepted')),
  resolution           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (claim_id <> contradicts_claim_id),
  UNIQUE (claim_id, contradicts_claim_id)
);

-- @DOWN

DROP TABLE IF EXISTS claim_contradictions;
DROP TABLE IF EXISTS claim_versions;
DROP TABLE IF EXISTS claim_sources;
DROP TABLE IF EXISTS claims;
DROP TABLE IF EXISTS entity_ambiguities;
DROP TABLE IF EXISTS entity_merges;
ALTER TABLE projects DROP CONSTRAINT IF EXISTS fk_projects_entity;
DROP TABLE IF EXISTS entities;
DROP TABLE IF EXISTS source_media;
DROP TABLE IF EXISTS source_items;
DROP TABLE IF EXISTS projects;
