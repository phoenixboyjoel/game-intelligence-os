-- 0007_ops.sql
-- Source: docs/plan/09-data-model.md §8 (Agents/runs/traces/verification), §9 (Approvals,
-- patches, audit), §10 (Config, policy, freshness), §11 (Job queue / pg-boss), §12 (Indexes).
--
-- This migration lands the operational + config tables, backfills every deferred FK that points
-- at research_runs / agent_runs (declared in 0003-0006), seeds the global data_boundaries default
-- and the system source_policies, and applies all indexes / FTS triggers / HNSW indexes
-- consolidated here (doc §14 migration 0010 "applied per-table as tables land; consolidated
-- tuning pass").
--
-- Name reconciliations vs. the area task contract:
--   * `job_links` (doc §11) is the thin application-side mirror that ties a *pg-boss* job to its
--     source/entity/dossier relation for the §13 trace/queue UIs. pg-boss owns durable
--     scheduling/retries/DLQ/idempotency for the TS-side orchestration steps. job_links is NOT a
--     durable queue and is never polled by the workers. -- beyond-spec (cross-package contract)
--   * `worker_jobs` (the locked cross-package contract; doc §3.1 `job` projection) is the
--     SEPARATE durable cross-language hand-off table. The Python fleet does not speak pg-boss, so
--     TS core (packages/core/src/queue/dispatch.ts) INSERTs rows here and the workers consume them
--     with `SELECT ... FOR UPDATE SKIP LOCKED` (services/workers/src/gios_workers/queue.py). Its
--     columns/status set are transcribed from doc §3.1 (the `job` table) — payload, attempt,
--     max_attempts, not_before, cancel_token, last_error, result/worker bookkeeping, the full
--     `job_status` set incl. failed_retryable/failed_terminal/paused_gate, and the
--     UNIQUE (job_type, idempotency_key) index the §3.2/§9 ON CONFLICT re-submission rule needs.
--     This converges job_links (thin pg-boss mirror) and worker_jobs (durable Python queue) as two
--     distinct tables rather than overloading job_links as both. -- beyond-spec (cross-package)
--   * `dead_letter` (doc §10.2) and `cancellation` (doc §13) are landed here too: they are the
--     terminal-failure and cancel-flag tables the worker_jobs consumer (queue.py) and TS
--     dispatch.ts depend on, and no earlier migration declares them.
--   * `agent_runs/traces` -> research_runs + agent_runs (doc §8.1/§8.2). The doc-09 model embeds
--     the §19.2 trace fields (prompt_version, schema_version, input_source_ids, model, cost,
--     output_hash) directly on agent_runs rather than a separate trace table.
--   * `index_runs` -> research_runs with run_kind='index' (doc §8.1: "Reused for the read-only
--     index runs of §13"). No separate index_runs table is invented.
--   * `freshness_policies` table is created in 0002; its Appendix C rows are loaded by src/seed.ts.

-- @UP

-- ---------------------------------------------------------------------------
-- §8.1 research_runs — bounded research + index runs (PR-007/§19/§19.2).
-- ---------------------------------------------------------------------------
CREATE TABLE research_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_kind          TEXT NOT NULL CHECK (run_kind IN ('dossier','refresh','index','market','expansion')),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  project_id        UUID REFERENCES projects(id) ON DELETE SET NULL,  -- index runs
  state             research_run_state NOT NULL DEFAULT 'planned',     -- §19
  plan              JSONB,                      -- §7 planner output: queries, adapter calls, stop conditions
  budgets           JSONB NOT NULL DEFAULT '{}'::jsonb,  -- §19.2 max sources/tokens/api_calls/pages/wall_time/cost
  spend             JSONB NOT NULL DEFAULT '{}'::jsonb,  -- running totals against budgets
  cancel_requested  BOOLEAN NOT NULL DEFAULT FALSE,      -- §19.2 cancellation token
  idempotency_key   TEXT,                       -- §19.2
  requested_by      TEXT,
  started_at        TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_research_runs_idem
  ON research_runs (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- ---------------------------------------------------------------------------
-- §8.2 agent_runs — per-agent trace (§7 / §19.2 trace retention). Secrets never enter traces.
-- ---------------------------------------------------------------------------
CREATE TABLE agent_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  research_run_id   UUID REFERENCES research_runs(id) ON DELETE CASCADE,
  agent_role        TEXT NOT NULL CHECK (agent_role IN
                      ('intake_classifier','extractor','entity_resolver','research_planner',
                       'source_expansion','market_analyst','design_analyst','implementation_analyst',
                       'asset_code_linker','dossier_composer','verifier','refresh')),  -- §7/§21 roster
  provider_key      TEXT,                       -- which provider_settings adapter (claude/openai/...)
  model             TEXT,                       -- §19.2 model
  prompt_version    TEXT,                       -- §19.2 prompt version
  schema_version    TEXT,                       -- §19.2 schema version
  input_source_ids  UUID[] NOT NULL DEFAULT '{}', -- §19.2 source IDs
  input             JSONB,                      -- bounded input bundle (no secrets)
  output            JSONB,                      -- structured output (proposed patches, not canonical)
  output_hash       TEXT,                       -- §19.2 output hash (regression testing)
  status            TEXT NOT NULL DEFAULT 'running'
                      CHECK (status IN ('running','succeeded','partial','failed','refused')),
  cost_usd          NUMERIC(10,4),              -- §19.2 cost
  tokens_in         INT,
  tokens_out        INT,
  error             JSONB,                      -- §7 failure artifact ("write failed/partial run artifact")
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at          TIMESTAMPTZ
);

-- §8.2 backfill the deferred FKs that point at agent_runs / research_runs (declared 0003-0006).
ALTER TABLE entity_merges        ADD CONSTRAINT fk_em_run  FOREIGN KEY (proposed_by_run)  REFERENCES agent_runs(id)    ON DELETE SET NULL;
ALTER TABLE claim_contradictions ADD CONSTRAINT fk_cc_run  FOREIGN KEY (detected_by_run)  REFERENCES agent_runs(id)    ON DELETE SET NULL;
ALTER TABLE inspiration_edges    ADD CONSTRAINT fk_ie_run  FOREIGN KEY (proposed_by_run)  REFERENCES agent_runs(id)    ON DELETE SET NULL;
ALTER TABLE game_dossiers        ADD CONSTRAINT fk_gd_run  FOREIGN KEY (generated_by_run) REFERENCES agent_runs(id)    ON DELETE SET NULL;
ALTER TABLE game_dossiers        ADD CONSTRAINT fk_gd_rr   FOREIGN KEY (research_run_id)  REFERENCES research_runs(id) ON DELETE SET NULL;
ALTER TABLE verifier_reports     ADD CONSTRAINT fk_vr_run  FOREIGN KEY (agent_run_id)     REFERENCES agent_runs(id)    ON DELETE SET NULL;
ALTER TABLE assets               ADD CONSTRAINT fk_as_run  FOREIGN KEY (index_run_id)     REFERENCES research_runs(id) ON DELETE SET NULL;
ALTER TABLE code_blocks          ADD CONSTRAINT fk_cb_run  FOREIGN KEY (index_run_id)     REFERENCES research_runs(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- §9 Approvals, patches, audit (PR-009 / §15). Approval is what makes a record canonical.
-- ---------------------------------------------------------------------------
CREATE TABLE patches (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_kind     TEXT NOT NULL CHECK (target_kind IN
                    ('claim','dossier','dossier_field','entity','inspiration_edge','market_signal','comparable')),
  target_id       UUID,                       -- NULL when the patch creates a new record
  operation       TEXT NOT NULL CHECK (operation IN ('create','update','merge','mark_na','reject')),
  proposed_by_run UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
  payload         JSONB NOT NULL,             -- the proposed value / diff
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','superseded')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE approvals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patch_id        UUID REFERENCES patches(id) ON DELETE SET NULL,
  target_kind     TEXT NOT NULL,
  target_id       UUID NOT NULL,
  decision        TEXT NOT NULL CHECK (decision IN ('approve','reject','mark_na','request_source')),
  approver        TEXT NOT NULL,              -- §19.1 user
  rationale       TEXT,                       -- §19.1 rationale
  diff            JSONB,                      -- §19.1 diff snapshot
  decided_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §15 audit_log — permanent append-only record; never cascaded (doc §13 cascade policy).
CREATE TABLE audit_log (
  id              BIGSERIAL PRIMARY KEY,      -- monotonic; cheap append-only
  action          audit_action NOT NULL,
  actor           TEXT NOT NULL,              -- user id or 'system'
  target_kind     TEXT,
  target_id       UUID,
  before          JSONB,                      -- prior state (NULL on create)
  after           JSONB,                      -- new state (NULL on delete)
  reason          TEXT,
  request_id      UUID,                       -- correlate to API call
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- §10 Configuration, policy, freshness.
-- ---------------------------------------------------------------------------

-- §10.1 provider_settings — PR-008. secret_ref is an OS-keychain handle ONLY (§15); key material
-- is never in Postgres, prompts, traces, or logs.
CREATE TABLE provider_settings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_key    TEXT NOT NULL UNIQUE,       -- 'claude' | 'openai' | 'youtube' | 'x' | 'igdb' | 'steam' | 'itch' | 'roblox'
  display_name    TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  is_fallback     BOOLEAN NOT NULL DEFAULT FALSE,  -- §17 Phase 6 provider fallback ordering
  priority        INT NOT NULL DEFAULT 100,
  default_model   TEXT,
  config          JSONB NOT NULL DEFAULT '{}'::jsonb, -- models, tool perms, schema/prompt versions, citation settings
  secret_ref      TEXT NOT NULL,             -- OS-keychain handle ONLY (§15) — never the key
  rate_limits     JSONB NOT NULL DEFAULT '{}'::jsonb, -- §19.2 per-endpoint cooldowns
  cost_ceilings   JSONB NOT NULL DEFAULT '{}'::jsonb,
  rotated_at      TIMESTAMPTZ,               -- §15 secret rotation tracking (logged in audit_log)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §10.2 data_boundaries — §15 per-source/per-project privacy. Enforced before any model call.
CREATE TABLE data_boundaries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_kind      TEXT NOT NULL CHECK (scope_kind IN ('global','project','source_item','asset','code_block')),
  scope_id        UUID,                       -- NULL for global default
  level           data_boundary_level NOT NULL,  -- §15 enum
  set_by          TEXT NOT NULL,
  reason          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scope_kind, scope_id)
);
INSERT INTO data_boundaries (scope_kind, scope_id, level, set_by, reason)
  VALUES ('global', NULL, 'local_only', 'system', 'Spec §1/§15 default: private studio data is local-only until opt-in.');

-- §10.3 source_policies — §6/§20 adapter compliance ("policy as code").
CREATE TABLE source_policies (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_name       TEXT NOT NULL UNIQUE,       -- 'steam_store','youtube','x','generic_web', ...
  allowed_collection JSONB NOT NULL DEFAULT '{}'::jsonb,  -- what may be collected (§20)
  forbidden_paths    JSONB NOT NULL DEFAULT '[]'::jsonb,  -- e.g. no paywall bypass, no consumer-UI automation
  rate_limit         JSONB NOT NULL DEFAULT '{}'::jsonb,
  retention_rules    JSONB NOT NULL DEFAULT '{}'::jsonb,  -- §20 retention/display limits (esp. X)
  default_tier       source_tier,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- §11 Job queue mirror (pg-boss owns execution). See header reconciliation note re: worker_jobs.
-- ---------------------------------------------------------------------------
CREATE TABLE job_links (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pgboss_job_id   UUID NOT NULL,             -- pgboss.job.id
  queue_name      TEXT NOT NULL              -- §19.2 priority lanes — canonical set (matches worker_jobs.lane + packages/core/src/queue/lanes.ts)
                    CHECK (queue_name IN ('manual','verifier_blocking','scheduled_refresh','bulk_import')),
  job_type        TEXT NOT NULL,             -- 'fetch','extract','resolve','research','verify','index','refresh'
  source_item_id  UUID REFERENCES source_items(id) ON DELETE CASCADE,
  entity_id       UUID REFERENCES entities(id) ON DELETE CASCADE,
  dossier_id      UUID REFERENCES game_dossiers(id) ON DELETE CASCADE,
  research_run_id UUID REFERENCES research_runs(id) ON DELETE CASCADE,
  idempotency_key TEXT,                       -- mirrors pg-boss singletonKey (§19.2)
  priority        INT NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued','active','completed','failed','dead_letter','cancelled')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- §11 / doc §3.1 worker_jobs — the DURABLE cross-language hand-off queue.
--
-- This is the table the Python worker fleet treats as the durable queue (it does not speak
-- pg-boss). TS core (packages/core/src/queue/dispatch.ts) INSERTs rows; the workers claim them
-- with `SELECT ... FOR UPDATE SKIP LOCKED` (services/workers/src/gios_workers/queue.py). Columns
-- and the status set are transcribed from doc 15 §3.1 (the `job` table) so the consumer contract
-- is satisfiable. Distinct from `job_links` (a thin pg-boss relation mirror, above).
-- job_lane / job_status are TEXT + CHECK here (matching the migration's existing TEXT+CHECK style
-- and the `status text` shape documented in dispatch.ts) rather than named ENUMs — a new lane or
-- status never requires an ALTER TYPE (cf. 0002 §2 Conventions). -- beyond-spec (cross-package)
CREATE TABLE worker_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- durable, app-owned, never reused
  pgboss_job_id   UUID,                       -- link to pg-boss row while live (NULL for pure-Python jobs)
  lane            TEXT NOT NULL               -- §3.1 job_lane: priority lanes are separate queues (§5)
                    CHECK (lane IN ('manual','verifier_blocking','scheduled_refresh','bulk_import')),
  job_type        TEXT NOT NULL,              -- 'intake_classify','fetch','extract','resolve','research','synthesize','verify','index'
  idempotency_key TEXT NOT NULL,              -- §3.2; UNIQUE per (job_type, key) — see index below
  status          TEXT NOT NULL DEFAULT 'queued'  -- §3.1 job_status — full set the consumer (queue.py) emits
                    CHECK (status IN (
                      'created','queued','active','completed',
                      'failed_retryable','failed_terminal','dead_letter','cancelled','paused_gate')),
  priority        INT  NOT NULL DEFAULT 0,    -- within-lane fine ordering (§5)
  attempt         INT  NOT NULL DEFAULT 0,    -- incremented on claim (§3.3 retry accounting)
  max_attempts    INT  NOT NULL,             -- from RETRY_POLICY[job_type].retryLimit (§3.3)
  payload         JSONB NOT NULL,            -- validated by @gios/shared job-payload schema (§3.1)
  result          JSONB,                     -- §4 complete: schema-validated outcome envelope (adapter-result / verifier-report)
  last_error      JSONB,                     -- §3.1 {category, message, retryable, occurred_at}; no secrets/PII (§15)
  not_before      TIMESTAMPTZ,               -- rate-limit cooldown / scheduled start / retry backoff (§7, §3.3)
  cancel_token    UUID NOT NULL DEFAULT gen_random_uuid(),  -- §13 cancellation token
  worker_id       TEXT,                      -- which poller holds the job (observability; not a secret)
  -- spec §3.1 "source/entity/dossier relation" — inspectability + UI routing.
  source_item_id  UUID REFERENCES source_items(id)  ON DELETE CASCADE,
  entity_id       UUID REFERENCES entities(id)      ON DELETE CASCADE,
  dossier_id      UUID REFERENCES game_dossiers(id) ON DELETE CASCADE,
  research_run_id UUID REFERENCES research_runs(id) ON DELETE CASCADE,
  parent_job_id   UUID REFERENCES worker_jobs(id)   ON DELETE SET NULL,  -- step lineage within a run (§5)
  claimed_at      TIMESTAMPTZ,               -- stamped on claim (§3 claim)
  finished_at     TIMESTAMPTZ,               -- stamped on complete/terminal/cancel (§4)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- §3.2 / §9 idempotent re-submission: dispatch.ts uses ON CONFLICT (job_type, idempotency_key).
CREATE UNIQUE INDEX worker_jobs_idem_uq ON worker_jobs (job_type, idempotency_key);

-- §10.2 dead_letter — terminal failures retained with payload, adapter, error category, next action.
-- Written by services/workers queue._dead_letter(); preserves the originating source_item.
CREATE TABLE dead_letter (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          UUID NOT NULL REFERENCES worker_jobs(id) ON DELETE CASCADE,
  lane            TEXT NOT NULL,             -- mirrors worker_jobs.lane (§3.1 job_lane)
  adapter         TEXT,                      -- which adapter/provider failed (spec: "adapter")
  error_category  TEXT NOT NULL,             -- §10.1 category
  payload         JSONB NOT NULL,            -- full original job payload (spec: "payload")
  error_detail    JSONB NOT NULL,            -- redacted last_error envelope (§15: no secrets/PII)
  next_action     TEXT NOT NULL,             -- §10.1 default next action (human-readable + code)
  source_item_id  UUID REFERENCES source_items(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,               -- set when retried / converted to manual note
  resolution      TEXT
);

-- §13 cancellation — run-level cancel flag the workers poll between expensive steps (queue.is_cancelled).
-- Written by TS dispatch.requestCancellation(); workers checkpoint against it, never mid-write.
CREATE TABLE cancellation (
  research_run_id UUID PRIMARY KEY REFERENCES research_runs(id) ON DELETE CASCADE,
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  requested_by    TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- §12.1 Full-text (GIN over tsvector, maintained by triggers).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_source_items_fts() RETURNS trigger AS $$
BEGIN
  NEW.fts := to_tsvector('english', coalesce(NEW.title,'') || ' ' || coalesce(NEW.raw_text,''));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER source_items_fts BEFORE INSERT OR UPDATE OF title, raw_text
  ON source_items FOR EACH ROW EXECUTE FUNCTION trg_source_items_fts();

-- Analogous triggers for dossiers/assets/code_blocks (doc §12.1 "(analogous triggers …)").
-- -- beyond-spec (the doc only writes out the source_items trigger explicitly).
CREATE OR REPLACE FUNCTION trg_game_dossiers_fts() RETURNS trigger AS $$
BEGIN
  -- Index the dossier prose. dossier_json is JSONB; project it to text for the tsvector.
  NEW.fts := to_tsvector('english', coalesce(NEW.dossier_json::text,''));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER game_dossiers_fts BEFORE INSERT OR UPDATE OF dossier_json
  ON game_dossiers FOR EACH ROW EXECUTE FUNCTION trg_game_dossiers_fts();

CREATE OR REPLACE FUNCTION trg_assets_fts() RETURNS trigger AS $$
BEGIN
  NEW.fts := to_tsvector('english',
    coalesce(NEW.path_or_uri,'') || ' ' || coalesce(NEW.preview_text,'') || ' ' ||
    coalesce(array_to_string(NEW.tags,' '),'') || ' ' || coalesce(NEW.reuse_notes,''));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER assets_fts BEFORE INSERT OR UPDATE OF path_or_uri, preview_text, tags, reuse_notes
  ON assets FOR EACH ROW EXECUTE FUNCTION trg_assets_fts();

CREATE OR REPLACE FUNCTION trg_code_blocks_fts() RETURNS trigger AS $$
BEGIN
  NEW.fts := to_tsvector('english',
    coalesce(NEW.module_name,'') || ' ' || coalesce(NEW.file_path,'') || ' ' ||
    coalesce(NEW.summary,'') || ' ' || coalesce(NEW.reusable_pattern,'') || ' ' ||
    coalesce(NEW.quality_notes,''));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER code_blocks_fts BEFORE INSERT OR UPDATE OF module_name, file_path, summary, reusable_pattern, quality_notes
  ON code_blocks FOR EACH ROW EXECUTE FUNCTION trg_code_blocks_fts();

CREATE INDEX idx_source_items_fts  ON source_items  USING GIN (fts);
CREATE INDEX idx_game_dossiers_fts ON game_dossiers USING GIN (fts);
CREATE INDEX idx_assets_fts        ON assets        USING GIN (fts);
CREATE INDEX idx_code_blocks_fts   ON code_blocks   USING GIN (fts);

-- ---------------------------------------------------------------------------
-- §12.2 Semantic / pgvector HNSW (cosine). Build params tuned later (m=16, ef_construction=64).
-- ---------------------------------------------------------------------------
CREATE INDEX idx_entities_embed    ON entities    USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_claims_embed      ON claims      USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_assets_embed      ON assets      USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_code_blocks_embed ON code_blocks USING hnsw (summary_embedding vector_cosine_ops);

-- ---------------------------------------------------------------------------
-- §12.3 Exact / lookup / trigram / JSONB indexes + hot-path partials.
-- ---------------------------------------------------------------------------
CREATE INDEX idx_source_items_canon_url ON source_items (canonical_url);
CREATE INDEX idx_source_items_state     ON source_items (state);
CREATE INDEX idx_source_items_content_hash ON source_items (content_hash); -- idempotency/change detection
CREATE INDEX idx_claims_subject         ON claims (subject_entity_id);
CREATE INDEX idx_claims_state           ON claims (state) WHERE state <> 'approved';
CREATE INDEX idx_claims_stale           ON claims (stale_after) WHERE stale_after IS NOT NULL;
CREATE INDEX idx_market_signals_subject ON market_signals (subject_entity_id, metric_key, observed_at DESC);

CREATE INDEX idx_entities_external_ids  ON entities USING GIN (external_ids jsonb_path_ops);
CREATE INDEX idx_source_items_ext_ids   ON source_items USING GIN (external_ids jsonb_path_ops);

CREATE INDEX idx_entities_name_trgm     ON entities USING GIN (canonical_name gin_trgm_ops);
CREATE INDEX idx_entities_aliases_trgm  ON entities USING GIN (aliases);  -- array containment

CREATE INDEX idx_findings_open ON verifier_findings (status, severity) WHERE status = 'open';

-- job_links hot paths (doc §11).
CREATE INDEX idx_job_links_status ON job_links (queue_name, status);
CREATE INDEX idx_job_links_source ON job_links (source_item_id);

-- worker_jobs hot paths — match the claim query (TS + Python):
--   WHERE status IN ('queued','failed_retryable') AND lane = ANY(...) AND (not_before IS NULL OR not_before <= now())
--   ORDER BY priority DESC, created_at ASC  FOR UPDATE SKIP LOCKED
CREATE INDEX idx_worker_jobs_claim ON worker_jobs (lane, status, not_before, priority DESC, created_at);
CREATE INDEX idx_worker_jobs_run   ON worker_jobs (research_run_id);  -- dispatch cancellation sweep + lineage
CREATE INDEX idx_worker_jobs_source ON worker_jobs (source_item_id);
CREATE INDEX idx_dead_letter_category ON dead_letter (error_category, created_at) WHERE resolved_at IS NULL;

-- @DOWN

-- Indexes on tables dropped here:
DROP INDEX IF EXISTS idx_dead_letter_category;
DROP INDEX IF EXISTS idx_worker_jobs_source;
DROP INDEX IF EXISTS idx_worker_jobs_run;
DROP INDEX IF EXISTS idx_worker_jobs_claim;
DROP INDEX IF EXISTS worker_jobs_idem_uq;
DROP INDEX IF EXISTS idx_job_links_source;
DROP INDEX IF EXISTS idx_job_links_status;
DROP INDEX IF EXISTS idx_findings_open;
DROP INDEX IF EXISTS idx_entities_aliases_trgm;
DROP INDEX IF EXISTS idx_entities_name_trgm;
DROP INDEX IF EXISTS idx_source_items_ext_ids;
DROP INDEX IF EXISTS idx_entities_external_ids;
DROP INDEX IF EXISTS idx_market_signals_subject;
DROP INDEX IF EXISTS idx_claims_stale;
DROP INDEX IF EXISTS idx_claims_state;
DROP INDEX IF EXISTS idx_claims_subject;
DROP INDEX IF EXISTS idx_source_items_content_hash;
DROP INDEX IF EXISTS idx_source_items_state;
DROP INDEX IF EXISTS idx_source_items_canon_url;
DROP INDEX IF EXISTS idx_code_blocks_embed;
DROP INDEX IF EXISTS idx_assets_embed;
DROP INDEX IF EXISTS idx_claims_embed;
DROP INDEX IF EXISTS idx_entities_embed;
DROP INDEX IF EXISTS idx_code_blocks_fts;
DROP INDEX IF EXISTS idx_assets_fts;
DROP INDEX IF EXISTS idx_game_dossiers_fts;
DROP INDEX IF EXISTS idx_source_items_fts;

-- FTS triggers + functions:
DROP TRIGGER IF EXISTS code_blocks_fts ON code_blocks;
DROP TRIGGER IF EXISTS assets_fts ON assets;
DROP TRIGGER IF EXISTS game_dossiers_fts ON game_dossiers;
DROP TRIGGER IF EXISTS source_items_fts ON source_items;
DROP FUNCTION IF EXISTS trg_code_blocks_fts();
DROP FUNCTION IF EXISTS trg_assets_fts();
DROP FUNCTION IF EXISTS trg_game_dossiers_fts();
DROP FUNCTION IF EXISTS trg_source_items_fts();

-- Tables created here (drop FK-dependents before their parents):
DROP TABLE IF EXISTS cancellation;
DROP TABLE IF EXISTS dead_letter;
DROP TABLE IF EXISTS worker_jobs;
DROP TABLE IF EXISTS job_links;
DROP TABLE IF EXISTS source_policies;
DROP TABLE IF EXISTS data_boundaries;
DROP TABLE IF EXISTS provider_settings;
DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS approvals;
DROP TABLE IF EXISTS patches;

-- Deferred FK backfills (drop before dropping agent_runs/research_runs):
ALTER TABLE code_blocks          DROP CONSTRAINT IF EXISTS fk_cb_run;
ALTER TABLE assets               DROP CONSTRAINT IF EXISTS fk_as_run;
ALTER TABLE verifier_reports     DROP CONSTRAINT IF EXISTS fk_vr_run;
ALTER TABLE game_dossiers        DROP CONSTRAINT IF EXISTS fk_gd_rr;
ALTER TABLE game_dossiers        DROP CONSTRAINT IF EXISTS fk_gd_run;
ALTER TABLE inspiration_edges    DROP CONSTRAINT IF EXISTS fk_ie_run;
ALTER TABLE claim_contradictions DROP CONSTRAINT IF EXISTS fk_cc_run;
ALTER TABLE entity_merges        DROP CONSTRAINT IF EXISTS fk_em_run;

DROP TABLE IF EXISTS agent_runs;
DROP TABLE IF EXISTS research_runs;
