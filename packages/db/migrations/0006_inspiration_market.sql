-- 0006_inspiration_market.sql
-- Source: docs/plan/09-data-model.md §6 (Inspiration graph, PR-006) and §7 (Market intelligence,
-- PR-007) — inspiration_edges, missing_capabilities, market_signals, comparables.
-- Plus prototype_tasks (see beyond-spec note below).
--
-- FK ordering: inspiration_edges.proposed_by_run references agent_runs (0007); FK backfilled there.

-- @UP

-- §6 inspiration_edges — typed, source-cited edge from external inspiration to internal targets
-- (PR-006: edges show evidence and approval state). Polymorphic from_id/to_id is an
-- Implementation choice (doc §6 note / OQ2): integrity enforced in app + per-kind views.
CREATE TABLE inspiration_edges (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- source side (external inspiration)
  from_kind          TEXT NOT NULL CHECK (from_kind IN ('game','mechanic','claim','dossier','source_item')),
  from_id            UUID NOT NULL,            -- polymorphic; integrity enforced in app
  -- target side (internal)
  to_kind            TEXT NOT NULL CHECK (to_kind IN ('project','asset','code_block','prototype')),
  to_id              UUID NOT NULL,
  edge_type          TEXT NOT NULL CHECK (edge_type IN
                       ('borrow_structurally','asset_reference','code_reference','negative_reference',
                        'prototype_candidate','avoid')),  -- §24.2 decision frames
  rationale          TEXT,
  ethical_note       TEXT,                     -- §19.1: ethical adaptation note for close inspirations
  evidence_claim_ids UUID[] NOT NULL DEFAULT '{}',      -- PR-006: edges show evidence
  confidence         confidence_label NOT NULL DEFAULT 'speculative',
  status             TEXT NOT NULL DEFAULT 'proposed'
                       CHECK (status IN ('proposed','approved','rejected')),  -- PR-006 approval state
  proposed_by_run    UUID,                     -- agent_runs FK backfilled in 0007
  approved_by        TEXT,
  approved_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §6 missing_capabilities — §7 Asset/Code Linker "missing capability records".
CREATE TABLE missing_capabilities (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       UUID REFERENCES projects(id) ON DELETE CASCADE,
  capability       TEXT NOT NULL,               -- e.g. 'coyote-time input buffer (Roblox)'
  description      TEXT,
  engine           TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  source_claim_ids UUID[] NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open','planned','built','dismissed')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- prototype_tasks — the inspiration_edges 'prototype' / 'prototype_candidate' target made
-- concrete. The data-model doc references "prototype" as an edge target (§6) and §24.2 lists a
-- prototype decision frame, but defines no prototype table. This table is required by the area
-- task contract and is grounded in those references. -- beyond-spec (no §11 DDL for it)
CREATE TABLE prototype_tasks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       UUID REFERENCES projects(id) ON DELETE CASCADE,
  title            TEXT NOT NULL,
  hypothesis       TEXT,                        -- what the prototype tests (§24.2 frame)
  engine           TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  source_edge_id   UUID REFERENCES inspiration_edges(id) ON DELETE SET NULL, -- originating prototype_candidate edge
  source_claim_ids UUID[] NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'proposed'
                     CHECK (status IN ('proposed','accepted','in_progress','done','dropped')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §7 market_signals — §4 Market Signal Store + §10/§24 signal classes. Mandatory
-- source/freshness/confidence (PR-007). Append-only: latest value is a query, never an UPDATE.
CREATE TABLE market_signals (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,  -- game/studio
  signal_class      TEXT NOT NULL CHECK (signal_class IN
                      ('identity','attention','store','player','launch','comparable','risk','opportunity')), -- §10
  metric_key        TEXT NOT NULL,             -- e.g. 'steam_current_players','youtube_views','price_usd'
  value             JSONB,                      -- numeric/text value; NULL when NA
  unit              TEXT,
  is_private        BOOLEAN NOT NULL DEFAULT FALSE,  -- §10: own-app Steamworks stored w/ access control
  confidence        confidence_label NOT NULL,
  na_reason         na_reason_code,
  source_item_id    UUID REFERENCES source_items(id) ON DELETE SET NULL, -- PR-007: source
  source_tier       source_tier,
  observed_at       TIMESTAMPTZ NOT NULL,       -- when the metric value was true
  last_checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),  -- PR-007: freshness
  stale_after       TIMESTAMPTZ,               -- AppC freshness matrix
  is_volatile       BOOLEAN NOT NULL DEFAULT TRUE,  -- §10: current players etc. are volatile
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_signal_na CHECK ((confidence = 'na') = (na_reason IS NOT NULL))
);

-- §7 comparables — §24.1 comparable scoring with per-dimension reasons (advisory, never fact).
CREATE TABLE comparables (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id    UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  comparable_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  comparable_score     NUMERIC(4,3),          -- §24.1 weighted score (advisory)
  dimension_scores     JSONB NOT NULL DEFAULT '{}'::jsonb, -- per-dimension score + REASON (§24.1)
  similarity_basis     TEXT NOT NULL,         -- §10: each comparable states similarity basis
  difference_basis     TEXT NOT NULL,         -- §10: ...and difference basis
  evidence_claim_ids   UUID[] NOT NULL DEFAULT '{}',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (subject_entity_id <> comparable_entity_id),
  UNIQUE (subject_entity_id, comparable_entity_id)
);

-- @DOWN

DROP TABLE IF EXISTS comparables;
DROP TABLE IF EXISTS market_signals;
DROP TABLE IF EXISTS prototype_tasks;
DROP TABLE IF EXISTS missing_capabilities;
DROP TABLE IF EXISTS inspiration_edges;
