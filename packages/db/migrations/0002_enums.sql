-- 0002_enums.sql
-- Source: docs/plan/09-data-model.md §2 (enum types + confidence_bands) and §10.4
-- (freshness_policies table). All named ENUM types for the closed sets the spec fixes.
-- Open/evolving sets (source_type, engine, asset_type, ...) are TEXT + CHECK at their tables,
-- so a new adapter never requires an ALTER TYPE (§2 Conventions).

-- @UP

-- §2 confidence labels (p.4) — closed set; numeric bands live in confidence_bands below.
CREATE TYPE confidence_label AS ENUM (
  'confirmed','very_likely','likely','speculative','unsupported','contradicted','na'
);

-- §2 NA reason codes (p.4) — closed collection-failure set.
-- (§22 field-specific NA codes like NA_DEVELOPER_UNKNOWN are validated by the shared dossier
-- schema, NOT this enum — see §2 note and Open Question 5.)
CREATE TYPE na_reason_code AS ENUM (
  'NA_UNKNOWN','NA_NOT_APPLICABLE','NA_PERMISSION_REQUIRED','NA_RATE_LIMITED',
  'NA_BLOCKED_BY_TERMS','NA_SOURCE_CONFLICT','NA_USER_PRIVATE'
);

-- §2 source tiers (p.4).
CREATE TYPE source_tier AS ENUM ('tier_0','tier_1','tier_2','tier_3','tier_4','tier_5');

-- §2 claim classes (p.4): factual, interpretive, predictive, internal.
CREATE TYPE claim_class AS ENUM ('factual','interpretive','predictive','internal');

-- §11 claim_sources.relationship — verbatim CHECK set from the spec DDL.
CREATE TYPE claim_source_relationship AS ENUM ('supports','contradicts','mentions','context');

-- §19 claim lifecycle. The 5 spec-enumerated states + 'approved'.
-- 'approved' is NOT one of the spec's 5 enumerated claim states; it applies §19.1 approval at
-- the claim level. -- beyond-spec (per §2 note)
CREATE TYPE claim_state AS ENUM ('proposed','supported','contradicted','stale','rejected','approved');

-- §20.1 adapter fetch_status (p.34) — also the source_item access_status domain.
CREATE TYPE fetch_status AS ENUM (
  'fetched','blocked_auth','blocked_policy','failed_retryable','failed_terminal'
);

-- §5 + §19 source_item ingestion state machine (pp.7, 30).
CREATE TYPE source_item_state AS ENUM (
  'submitted','normalized','queued','fetching','fetched','partial_extraction',
  'extracted','blocked_auth','blocked_policy','rate_limited','failed_retryable',
  'failed_terminal','resolved','ambiguous','unresolved','linked','archived'
);

-- §8 dossier status (p.16) + §19 dossier states (pp.30-31). Spec enumerates exactly four:
-- draft, verified, approved, superseded. 'archived' and 'rejected' inferred from behavioral
-- text. -- beyond-spec (per §2 note)
CREATE TYPE dossier_status AS ENUM ('draft','verified','approved','superseded','archived','rejected');

-- §19 research_run states (p.30): planned, running, paused, completed_draft, abandoned.
-- 'failed' inferred from §19.2 failure handling (terminal run failure). -- beyond-spec
CREATE TYPE research_run_state AS ENUM (
  'planned','running','paused','completed_draft','abandoned','failed'
);

-- Appendix B verifier verdict (p.44).
CREATE TYPE verifier_verdict AS ENUM ('supported','needs_review','rejected');

-- Appendix B finding types (p.44).
CREATE TYPE verifier_finding_type AS ENUM (
  'unsupported_claim','contradiction','policy_risk','schema_error','stale_data','source_mismatch'
);

-- Appendix B / §13 recommended actions (pp.44, 23).
CREATE TYPE verifier_action AS ENUM (
  'approve','reject','mark_na','request_source','refresh','edit','merge_duplicate'
);
CREATE TYPE finding_severity AS ENUM ('critical','high','medium','low');

-- §15 data boundary levels (p.26) — least-privilege ordering.
CREATE TYPE data_boundary_level AS ENUM (
  'local_only','metadata_only','summaries_allowed','external_model_allowed','full_upload_allowed'
);

-- §15 audit action categories (p.26).
CREATE TYPE audit_action AS ENUM (
  'canonical_change','approval','override','provider_setting_change',
  'policy_change','secret_rotation','merge','index_run','data_boundary_change'
);

-- §2 confidence label scores — fixed numeric bands stored as a queryable lookup so the verifier
-- can validate confidence_score falls inside the label band.
CREATE TABLE confidence_bands (
  label          confidence_label PRIMARY KEY,
  score_min      NUMERIC(4,3),   -- NULL for 'na' (not scored)
  score_max      NUMERIC(4,3),
  description    TEXT NOT NULL
);
INSERT INTO confidence_bands (label, score_min, score_max, description) VALUES
  ('confirmed',    0.900, 1.000, 'Official / first-party / platform API / internal parse; no known contradiction.'),
  ('very_likely',  0.750, 0.890, 'Multiple strong sources but not direct official or not freshly verified.'),
  ('likely',       0.600, 0.740, 'Partially supported; limited by age, ambiguity, or source quality.'),
  ('speculative',  0.300, 0.590, 'Inference or hypothesis; must be labeled.'),
  ('unsupported',  0.010, 0.290, 'No sufficient evidence; draft note only, not canonical fact.'),
  ('contradicted', 0.000, 0.000, 'Reliable sources disagree; requires review.'),
  ('na',           NULL,  NULL,  'Unknown, inaccessible, not applicable, blocked, or intentionally not collected.');

-- §10.4 freshness_policies — Appendix C source freshness matrix. Drives stale_after computation
-- for claims and market_signals. Rows are seeded by src/seed.ts (Appendix C), not inline here,
-- so the seed step owns the data per the area task contract.
CREATE TABLE freshness_policies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  field_key       TEXT NOT NULL UNIQUE,       -- 'current_players','review_count','price',...
  min_interval    INTERVAL,                   -- lower bound of stale window
  max_interval    INTERVAL,                   -- upper bound; NULL = no routine expiry
  expires         BOOLEAN NOT NULL DEFAULT TRUE,
  reason          TEXT
);

-- @DOWN

DROP TABLE IF EXISTS freshness_policies;
DROP TABLE IF EXISTS confidence_bands;

DROP TYPE IF EXISTS audit_action;
DROP TYPE IF EXISTS data_boundary_level;
DROP TYPE IF EXISTS finding_severity;
DROP TYPE IF EXISTS verifier_action;
DROP TYPE IF EXISTS verifier_finding_type;
DROP TYPE IF EXISTS verifier_verdict;
DROP TYPE IF EXISTS research_run_state;
DROP TYPE IF EXISTS dossier_status;
DROP TYPE IF EXISTS source_item_state;
DROP TYPE IF EXISTS fetch_status;
DROP TYPE IF EXISTS claim_state;
DROP TYPE IF EXISTS claim_source_relationship;
DROP TYPE IF EXISTS claim_class;
DROP TYPE IF EXISTS source_tier;
DROP TYPE IF EXISTS na_reason_code;
DROP TYPE IF EXISTS confidence_label;
