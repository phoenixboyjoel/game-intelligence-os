-- 0004_dossiers.sql
-- Source: docs/plan/09-data-model.md §4 (Dossiers) and §8.3 (verifier_reports / verifier_findings).
-- Dossiers (PR-003/PR-009) are a versioned VIEW over claims, never the canonical fact store.
--
-- FK ordering note: game_dossiers.research_run_id / generated_by_run and
-- verifier_reports.agent_run_id point at research_runs / agent_runs, which land in 0007_ops.
-- Per the doc's deferred-FK pattern (§8.2), those columns are declared here and their FKs are
-- backfilled in 0007 with ALTER TABLE ... ADD CONSTRAINT. This keeps the dossier + verifier
-- tables grouped together (per the area task contract) without forward references.

-- @UP

-- §4.1 game_dossiers — versioned dossier (spec DDL: UNIQUE(game_id, version) retained).
-- game_id is bound to entities(id) filtered to entity_type='game' (enforcement mechanism is OQ4).
CREATE TABLE game_dossiers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  game_id          UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  version          INT NOT NULL,
  status           dossier_status NOT NULL DEFAULT 'draft',  -- §8 draft|verified|approved|archived (+§19 superseded/rejected)
  dossier_json     JSONB NOT NULL,           -- §8 skeleton: sections + evidence_table + open_questions
  verifier_report  JSONB,                     -- denormalized latest report (canonical row in verifier_reports; OQ9)
  research_run_id  UUID,                      -- producing run (FK backfilled in 0007)
  generated_by_run UUID,                      -- agent_runs FK (backfilled in 0007)
  generated_at     TIMESTAMPTZ,
  approved_by      TEXT,                      -- §19.1 approval record
  approved_at      TIMESTAMPTZ,
  fts              TSVECTOR,                  -- §12 full-text over dossier prose
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (game_id, version)                   -- spec DDL constraint
);

-- Exactly one approved version per game at a time (§19: approval supersedes prior).
CREATE UNIQUE INDEX uq_dossier_one_approved
  ON game_dossiers (game_id) WHERE status = 'approved';

-- §4.2 dossier_field_versions — field-level diffs + field-level approval (PR-009, §13, §19.1).
CREATE TABLE dossier_field_versions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dossier_id     UUID NOT NULL REFERENCES game_dossiers(id) ON DELETE CASCADE,
  field_path     TEXT NOT NULL,             -- §22 dossier field dictionary key, e.g. 'identity.release_date'
  value          JSONB,                      -- NULL when NA
  confidence     confidence_label NOT NULL,
  na_reason      na_reason_code,
  claim_id       UUID REFERENCES claims(id) ON DELETE SET NULL, -- backing claim (factual)
  analysis_basis TEXT,                       -- interpretive fields
  approved       BOOLEAN NOT NULL DEFAULT FALSE,  -- field-level approval (§19.1)
  approved_by    TEXT,
  approved_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dossier_id, field_path)
);

-- §8.3 verifier_reports — Appendix B schema (PR-004). One row per verifier pass over a draft.
-- agent_run_id FK backfilled in 0007 (agent_runs lands there).
CREATE TABLE verifier_reports (
  id                             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dossier_id                     UUID NOT NULL REFERENCES game_dossiers(id) ON DELETE CASCADE,
  agent_run_id                   UUID,                                 -- FK backfilled in 0007
  verdict                        verifier_verdict NOT NULL,            -- AppB verdict
  summary                        TEXT,
  fields_forced_to_na            JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence_changes             JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_additional_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_blockers              JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §8.3 verifier_findings — normalized AppB findings so the Verifier Queue (§13) can filter by
-- finding_type / severity / status.
CREATE TABLE verifier_findings (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  verifier_report_id UUID NOT NULL REFERENCES verifier_reports(id) ON DELETE CASCADE,
  finding_type       verifier_finding_type NOT NULL,      -- AppB finding_type
  field_path         TEXT,
  claim_id           UUID REFERENCES claims(id) ON DELETE SET NULL,
  severity           finding_severity NOT NULL,
  explanation        TEXT,
  cited_source_ids   UUID[] NOT NULL DEFAULT '{}',
  recommended_action verifier_action NOT NULL,            -- AppB recommended_action
  status             TEXT NOT NULL DEFAULT 'open'         -- PR-004: user resolves findings
                       CHECK (status IN ('open','resolved','overridden','dismissed')),
  resolution_note    TEXT,                                 -- §13 "override with reason"
  resolved_by        TEXT,
  resolved_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- @DOWN

DROP TABLE IF EXISTS verifier_findings;
DROP TABLE IF EXISTS verifier_reports;
DROP TABLE IF EXISTS dossier_field_versions;
DROP TABLE IF EXISTS game_dossiers;
