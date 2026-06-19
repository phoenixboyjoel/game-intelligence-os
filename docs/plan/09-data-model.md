# Data Model & Storage Architecture

## Source

- **Spec:** *Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1* (June 14, 2026).
- **Primary derivation:** Section 11 "Data Model and Storage Architecture" (pp. 19–20, representative DDL).
- **Supporting sections grounding the implied tables and constraints:**
  - §2 Correctness Model — confidence labels, NA codes, source tiers (p. 4).
  - §4 Component Specification — Source Item Store, Entity Registry, Claim Store, Patch System, Asset/Code Catalogs, Market Signal Store (p. 6).
  - §5 Universal Ingestion — intake state machine (p. 7).
  - §6 / §20 Source Adapters — adapter result contract, captured fields, `relationship` semantics (pp. 8–11, 33–34).
  - §7 / §21 Agent System — agent roles, traces, runbooks (pp. 12–15, 35–37).
  - §8 / §22 Dossier — dossier JSON skeleton, field dictionary, versioning (pp. 16, 38–39).
  - §9 / §23 Studio Asset & Code Library — asset/code metadata, secret scanning, licensing (pp. 17, 40).
  - §10 / §24 Market Intelligence — signal classes, comparable scoring, refresh cadence (pp. 18, 42–43).
  - §12 Search/RAG — full-text, semantic, graph, evidence packs, data-boundary enforcement (p. 21).
  - §15 Security — secrets, RBAC, data boundaries, audit (p. 26).
  - §19.1 / §19.2 Workflow contracts, job queue, budgets, traces, idempotency, DLQ (pp. 30–32).
  - Appendix B Verifier Report Schema; Appendix C Source Freshness Matrix (pp. 44–45).
- **Spec requirement IDs served:** PR-001 (universal intake → `source_items`), PR-002 (canonical entities + aliases + external IDs + ambiguity), PR-003 (dossiers with NA), PR-004 (verifier queue), PR-005 (read-only asset/code index), PR-006 (inspiration graph), PR-007 (market radar), PR-008 (provider abstraction → `provider_settings`), PR-009 (revision history → versioned dossiers + field versions).

This document expands the representative DDL into a complete, production-ready PostgreSQL schema. All architecture decisions follow the locked stack: **PostgreSQL + pgvector**, **pg-boss** Postgres-backed queue (no Redis), local-filesystem object storage referenced by URI, TS/Python sharing `packages/shared` schemas, Rust (Tauri) owning the file walker / hashing / keychain / secret scanner.

---

## 1. Design principles encoded in the schema

The product philosophy from §1–§2 is enforced at the data layer, not left to application code:

| Principle (spec) | Schema mechanism |
| --- | --- |
| Evidence before synthesis | `source_items` and `claims` are first-class; `game_dossiers.dossier_json` is a *view over* claims, never the canonical fact store. Dossiers reference `claim_id`/`source_item_id`. |
| Agents propose; humans approve | Agent writes land in `*_proposed` states and `patches`; canonical change requires an `approvals` row + `audit_log` entry. |
| NA is valid | Every claim carries `na_reason` (enum) and a nullable `normalized_value`; blank is a defect, NA is a value. |
| Facts vs interpretations vs predictions vs internal | `claims.claim_type` enum partitions the four classes; interpretive/predictive claims require `analysis_basis`. |
| Refreshability mandatory | `first_seen_at` / `last_verified_at` / `last_checked_at` / `stale_after` on every mutable claim and signal; `freshness_policies` table drives `stale_after`. |
| Adversarial verifier | `verifier_reports` (Appendix B shape) blocks approval; findings are retained even after resolution. |
| Provider independence (PR-008) | `provider_settings` stores adapter config + **secret references only** (keychain handle), never key material. |
| Private data protection | `data_boundaries` per source/project with the §15 enum; enforced before any model call. |
| Slow correctness | Phased migrations (§17) — Phase 0 ledger first; later phases add tables additively. |

**Conventions.** All PKs are `UUID` (default `gen_random_uuid()` via `pgcrypto`). All timestamps are `TIMESTAMPTZ`. Enumerated domains are implemented as **named ENUM types** for the closed sets the spec fixes (confidence label, NA code, source tier, claim relationship, verifier verdict/finding/action, fetch status) and as **`TEXT` + `CHECK`** where the spec leaves the set open or evolving (e.g. `source_type`, `engine`, `asset_type`) so new adapters do not require an `ALTER TYPE`. JSONB is used for raw payloads, model outputs, dossier sections, external IDs, dependencies, and policy notes per spec note [S36]. Embeddings use `vector` columns with HNSW indexes per [S38].

---

## 2. Extensions and enum types

```sql
-- Required extensions
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS vector;     -- pgvector (S38)
CREATE EXTENSION IF NOT EXISTS pg_trgm;    -- trigram fuzzy match for entity aliases / dedupe (PR-002)
-- pg-boss creates its own schema/objects on install; see §11 migrations.

-- §2 confidence labels (p.4) — closed set, fixed scores live in a lookup table below.
CREATE TYPE confidence_label AS ENUM (
  'confirmed','very_likely','likely','speculative','unsupported','contradicted','na'
);

-- §2 NA reason codes (p.4) — closed set.
CREATE TYPE na_reason_code AS ENUM (
  'NA_UNKNOWN','NA_NOT_APPLICABLE','NA_PERMISSION_REQUIRED','NA_RATE_LIMITED',
  'NA_BLOCKED_BY_TERMS','NA_SOURCE_CONFLICT','NA_USER_PRIVATE'
);
-- Note: §22 also uses field-specific NA codes (e.g. NA_DEVELOPER_UNKNOWN). Those are
-- dossier-field semantic codes stored in dossier_json, NOT collection-failure codes;
-- they are validated by the shared zod/JSON Schema, not this enum. (Implementation choice beyond spec.)

-- §2 source tiers (p.4).
CREATE TYPE source_tier AS ENUM ('tier_0','tier_1','tier_2','tier_3','tier_4','tier_5');

-- §2 claim classes (p.4): factual, interpretive, predictive, internal.
CREATE TYPE claim_class AS ENUM ('factual','interpretive','predictive','internal');

-- §11 claim_sources.relationship — verbatim CHECK set from the spec DDL.
CREATE TYPE claim_source_relationship AS ENUM ('supports','contradicts','mentions','context');

-- §19 claim lifecycle states (p.30): proposed, supported, contradicted, stale, rejected (the
-- 5 spec-enumerated states) + §11 verifier_status usage.
-- 'approved' is NOT one of the spec's 5 enumerated claim states; it applies §19.1 approval
-- (which the spec attaches to dossiers/fields) at the claim level. (Implementation choice beyond spec.)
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

-- §8 dossier status (p.16) + §19 dossier states (pp.30-31). The spec enumerates exactly four
-- dossier states: draft, verified, approved, superseded.
-- 'rejected' and 'archived' are NOT enumerated dossier states on pp.30-31; they are inferred from
-- behavioral text (rejection on verifier failure; archival on retirement). (Implementation choice beyond spec.)
CREATE TYPE dossier_status AS ENUM ('draft','verified','approved','superseded','archived','rejected');

-- §19 research_run states (p.30): planned, running, paused, completed_draft, abandoned
-- (the 5 spec-enumerated states).
-- 'failed' is NOT among the spec's 5 enumerated states; it is inferred from §19.2 failure handling
-- (terminal run failure distinct from a user-initiated 'abandoned'). (Implementation choice beyond spec.)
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
```

**Confidence label scores** (§2 fixes the numeric bands; store them as a lookup so the band is queryable and the verifier can validate `confidence_score` falls inside the label):

```sql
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
```

---

## 3. Core relational truth

### 3.1 `projects` — internal Phoenix Feather game projects

Implied by PR-005/PR-006, §4 (Entity Registry includes projects), §13 Projects screen, and the `project_id` FKs already present in the spec's `assets`/`code_blocks` DDL. The local engine path lives here so the read-only Rust walker has a registration record.

```sql
CREATE TABLE projects (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  slug               TEXT NOT NULL UNIQUE,
  engine             TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  local_path         TEXT,                 -- registered read-only root (PR-001, §19.1)
  pillars            JSONB NOT NULL DEFAULT '[]'::jsonb,  -- §13 Projects: design pillars
  description        TEXT,
  default_boundary   data_boundary_level NOT NULL DEFAULT 'local_only', -- §15 default
  entity_id          UUID,                 -- link to entities row (projects are entities, §4); FK added after entities
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 3.2 `source_items` — the evidence ledger (PR-001)

Expanded from the spec DDL. Added: `id` default, `state` (intake state machine §5/§19), `submitted_by`, `privacy_mode`/`data_boundary_id` (§19.1 contract requires `privacy_mode` at capture), `idempotency_key` (§19.2 — same URL finds existing item), media/extracted columns, FTS column, and last-error tracking. Original spec columns retained verbatim.

```sql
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
  privacy_mode    data_boundary_level NOT NULL DEFAULT 'local_only', -- §19.1 privacy_mode; defaults to the §1/§15 local-only posture (matches projects.default_boundary and the global data_boundaries seed). Opt-in is via data_boundaries resolution, which can relax the effective boundary above this floor for a given scope.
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

-- §19.2 idempotency: one live source per (canonical_url, content_hash) unless user forces re-snapshot.
CREATE UNIQUE INDEX uq_source_items_idem
  ON source_items (idempotency_key) WHERE idempotency_key IS NOT NULL;
```

### 3.3 `source_media` — normalized media references

The spec's adapter result returns a `media` array (§20.1). Pulling it into a child table keeps content hashes queryable for dedupe and lets the object store be the only place bytes live.

```sql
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
```

### 3.4 `entities` — canonical registry (PR-002)

Spec DDL kept verbatim; added timestamps, soft-merge pointer (`merged_into_id`), a description/summary for embedding, and an `embedding` column so §12 semantic search over "project concepts / mechanics / styles" works directly.

```sql
CREATE TABLE entities (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type    TEXT NOT NULL CHECK (entity_type IN
                   ('game','studio','person','engine','mechanic','genre','project','asset','code_block')),
  canonical_name TEXT NOT NULL,
  aliases        TEXT[] NOT NULL DEFAULT '{}',
  external_ids   JSONB NOT NULL DEFAULT '{}'::jsonb,  -- {igdb_id, steam_appid, universe_id, ...}
  summary        TEXT,                                 -- for embedding + dossier identity
  embedding      VECTOR(1536),                         -- §12 semantic search (model-dim configurable)
  merged_into_id UUID REFERENCES entities(id) ON DELETE SET NULL, -- §19 merge result (non-destructive)
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (entity_type, canonical_name)                 -- spec DDL constraint
);

-- close the projects.entity_id loop now that entities exists
ALTER TABLE projects
  ADD CONSTRAINT fk_projects_entity FOREIGN KEY (entity_id) REFERENCES entities(id) ON DELETE SET NULL;
```

### 3.5 `entity_merges` and `entity_ambiguities` — PR-002 dedupe state

§7/§21 Entity Resolver outputs "ambiguity records, merge suggestions" and the guardrail is *"prefer ambiguity over wrong merges"*; §19 makes ambiguity "a first-class state." Two tables: proposed/applied merges (auditable, reversible record) and open ambiguities (the resolver could not decide).

```sql
CREATE TABLE entity_merges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE, -- the duplicate
  target_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE, -- survivor
  status        TEXT NOT NULL DEFAULT 'proposed'
                  CHECK (status IN ('proposed','approved','rejected','reverted')),
  rationale     TEXT,
  proposed_by_run UUID,                     -- FK to agent_runs (added later)
  approved_by   TEXT,
  approved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_entity_id <> target_entity_id)
);

CREATE TABLE entity_ambiguities (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id UUID REFERENCES source_items(id) ON DELETE CASCADE,
  observed_name TEXT NOT NULL,              -- e.g. ambiguous title shared across platforms
  candidate_entity_ids UUID[] NOT NULL DEFAULT '{}',
  context       JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','resolved','dismissed')),
  resolved_entity_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ
);
```

### 3.6 `claims` — the claim ledger (PR-003/PR-009)

Spec DDL expanded. Added: `claim_class` (§2 four-class partition), `claim_state` lifecycle (§19), `na_reason` as the typed enum, `analysis_basis` (§8 interpretive fields cite basis; Appendix A composer prompt), `field_path` (which dossier field this claim populates — enables field-level evidence), `last_checked_at` (§2 distinct from `last_verified_at`), and `embedding` for semantic retrieval of mechanics/design claims (§12).

```sql
CREATE TABLE claims (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,
  claim_type        TEXT NOT NULL,          -- semantic key, e.g. 'release_date','platform','core_loop.5_second'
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
  embedding         VECTOR(1536),            -- §12 semantic search
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at  TIMESTAMPTZ,
  last_checked_at   TIMESTAMPTZ,             -- §2/§6 freshness anchor for refresh agent
  stale_after       TIMESTAMPTZ,             -- §2/AppC; computed from freshness_policies
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- correctness invariants from §2:
  CONSTRAINT ck_na_reason   CHECK ((confidence = 'na') = (na_reason IS NOT NULL)),
  CONSTRAINT ck_na_value    CHECK (confidence <> 'na' OR normalized_value IS NULL),
  CONSTRAINT ck_interp_basis CHECK (claim_class = 'factual' OR confidence = 'na' OR analysis_basis IS NOT NULL)
);
```

### 3.7 `claim_sources` — evidence links (spec DDL, verbatim semantics)

Kept the spec's composite PK and `relationship` set; promoted `relationship` to the named enum and added `quote_or_pointer` plus a `confidence_in_link` and `tier_at_link` snapshot so the evidence table (§8) can show per-source tier without re-deriving.

```sql
CREATE TABLE claim_sources (
  claim_id        UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  source_item_id  UUID NOT NULL REFERENCES source_items(id) ON DELETE CASCADE,
  relationship    claim_source_relationship NOT NULL,   -- supports|contradicts|mentions|context
  quote_or_pointer TEXT,                                 -- exact quote / locator into the snapshot
  source_tier     source_tier,                           -- tier as judged at link time (§8 evidence table)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (claim_id, source_item_id, relationship)   -- spec DDL composite PK
);
```

### 3.8 `claim_versions` and `claim_contradictions` — PR-009 + §2 contradiction links

§2 requires "contradiction links" on claims and §1.1 PR-009 requires inspectable field diffs. `claim_versions` is an append-only history; `claim_contradictions` is the explicit edge §2 names.

```sql
CREATE TABLE claim_versions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id         UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  version          INT NOT NULL,
  snapshot         JSONB NOT NULL,          -- full claim row at this version (diffable)
  changed_by       TEXT,                    -- user or agent_run id
  change_reason    TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (claim_id, version)
);

CREATE TABLE claim_contradictions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id      UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  contradicts_claim_id UUID NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  detected_by_run UUID,                     -- agent_runs FK (added later)
  status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','resolved','accepted')),
  resolution    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (claim_id <> contradicts_claim_id),
  UNIQUE (claim_id, contradicts_claim_id)
);
```

---

## 4. Dossiers (PR-003 / PR-009)

### 4.1 `game_dossiers` — versioned dossier (spec DDL, verbatim core)

Spec DDL preserved (`UNIQUE(game_id, version)`); `game_id` made a real FK to `entities`, `status` promoted to the `dossier_status` enum, and `approved_by` added (Approval contract §19.1). `dossier_json` holds the §8 skeleton; `verifier_report` mirrors the latest `verifier_reports` row for fast read.

```sql
CREATE TABLE game_dossiers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  game_id         UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  version         INT NOT NULL,
  status          dossier_status NOT NULL DEFAULT 'draft',  -- §8 draft|verified|approved|archived (+§19 superseded/rejected)
  dossier_json    JSONB NOT NULL,           -- §8 skeleton: sections + evidence_table + open_questions
  verifier_report JSONB,                     -- denormalized latest report (canonical row in verifier_reports)
  research_run_id UUID,                      -- producing run (FK added later)
  generated_by_run UUID,                     -- agent_runs FK (added later)
  generated_at    TIMESTAMPTZ,
  approved_by     TEXT,                      -- §19.1 approval record
  approved_at     TIMESTAMPTZ,
  fts             TSVECTOR,                  -- §12 full-text over dossier prose
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (game_id, version)                  -- spec DDL constraint
);

-- Exactly one approved version per game at a time (§19: approval supersedes prior).
CREATE UNIQUE INDEX uq_dossier_one_approved
  ON game_dossiers (game_id) WHERE status = 'approved';
```

### 4.2 `dossier_field_versions` — field-level diffs (PR-009, §13 Dossier View)

§13 Dossier View requires "field-level confidence … and version diff"; §19.1 approval can be field-level ("Approve field/version"). This table records each field's value, the backing claim, and confidence per dossier version so the UI diff and field-level approval work without re-parsing JSON.

```sql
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
```

---

## 5. Studio asset & code library (PR-005)

### 5.1 `assets` — spec DDL expanded

Original columns kept verbatim; added `id` default, `last_indexed_at` (§9 metadata list explicitly includes `last_indexed_at`), `preview` text + `embedding` for §12 style-to-asset semantic search, `license_status` for §23 "unknown license defaults to restricted," `entity_id` (assets are entities, §4), `index_run_id`, and FTS.

```sql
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
  embedding       VECTOR(1536),              -- §12 semantic style search
  license         TEXT,
  license_status  TEXT NOT NULL DEFAULT 'restricted'
                    CHECK (license_status IN ('restricted','permissive','proprietary','unknown','cleared')), -- §23
  tags            TEXT[] NOT NULL DEFAULT '{}',
  dependencies    JSONB NOT NULL DEFAULT '{}'::jsonb,
  reuse_notes     TEXT,
  index_run_id    UUID,                      -- research_runs/index FK (added later)
  fts             TSVECTOR,
  last_indexed_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, path_or_uri)
);
```

### 5.2 `code_blocks` — spec DDL expanded

Original columns kept verbatim; added `tests_present` and `quality_notes` (§9 code metadata names both), `summary` embedding, `entity_id`, `last_indexed_at`, FTS, and a uniqueness constraint on `(project_id, file_path, module_name)`.

```sql
CREATE TABLE code_blocks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       UUID REFERENCES projects(id) ON DELETE CASCADE,
  entity_id        UUID REFERENCES entities(id) ON DELETE SET NULL,
  engine           TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  language         TEXT,                     -- gdscript|csharp|luau|...
  module_name      TEXT,
  file_path        TEXT,
  content_hash     TEXT,
  summary          TEXT,
  summary_embedding VECTOR(1536),            -- §12 code-pattern semantic search
  public_api       JSONB NOT NULL DEFAULT '{}'::jsonb,   -- §9 public_api
  reusable_pattern TEXT,
  dependencies     JSONB NOT NULL DEFAULT '{}'::jsonb,
  tests_present    BOOLEAN,                  -- §9 tests_present
  quality_notes    TEXT,                     -- §9 quality_notes
  index_run_id     UUID,
  fts              TSVECTOR,
  last_indexed_at  TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, file_path, module_name)
);
```

### 5.3 `secret_scan_findings` — §15 / §23 secret scanner

§15 mandates local secret scanning and §23 requires blocking external upload of files containing secrets until cleared. The Rust scanner writes findings here (redacted — never the secret itself).

```sql
CREATE TABLE secret_scan_findings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
  file_path       TEXT NOT NULL,
  rule_id         TEXT NOT NULL,             -- detector that matched
  severity        finding_severity NOT NULL,
  redacted_excerpt TEXT,                     -- masked; NEVER store the raw secret (§15)
  suggested_action TEXT,
  status          TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','cleared','false_positive')),
  blocks_upload   BOOLEAN NOT NULL DEFAULT TRUE,  -- §23: block external upload until cleared
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_by      TEXT,
  cleared_at      TIMESTAMPTZ
);
```

---

## 6. Inspiration graph (PR-006)

`inspiration_edges` connects external claims/mechanics/games to internal projects/assets/code with evidence and an approval state (PR-006 acceptance: "Edges show evidence and approval state"). §24.2 decision frames generate edges of distinct kinds (asset/code reference, negative reference, prototype). Modeled as a typed, source-cited edge plus a missing-capability table (§7 Asset/Code Linker outputs "missing capability records").

```sql
CREATE TABLE inspiration_edges (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- source side (external inspiration)
  from_kind        TEXT NOT NULL CHECK (from_kind IN ('game','mechanic','claim','dossier','source_item')),
  from_id          UUID NOT NULL,            -- polymorphic; integrity enforced in app + per-kind partial FKs in views
  -- target side (internal)
  to_kind          TEXT NOT NULL CHECK (to_kind IN ('project','asset','code_block','prototype')),
  to_id            UUID NOT NULL,
  edge_type        TEXT NOT NULL CHECK (edge_type IN
                     ('borrow_structurally','asset_reference','code_reference','negative_reference',
                      'prototype_candidate','avoid')),  -- §24.2 decision frames
  rationale        TEXT,
  ethical_note     TEXT,                     -- §19.1: ethical adaptation note required for close inspirations
  evidence_claim_ids UUID[] NOT NULL DEFAULT '{}',      -- PR-006: edges show evidence
  confidence       confidence_label NOT NULL DEFAULT 'speculative',
  status           TEXT NOT NULL DEFAULT 'proposed'
                     CHECK (status IN ('proposed','approved','rejected')),  -- PR-006 approval state
  proposed_by_run  UUID,
  approved_by      TEXT,
  approved_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE missing_capabilities (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID REFERENCES projects(id) ON DELETE CASCADE,
  capability    TEXT NOT NULL,               -- e.g. 'coyote-time input buffer (Roblox)'
  description   TEXT,
  engine        TEXT CHECK (engine IN ('godot','unity','roblox','other')),
  source_claim_ids UUID[] NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','planned','built','dismissed')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

> **Spec ambiguity (flagged):** the spec describes the inspiration graph (PR-006, §13) but its §11 DDL does not define an edge table. The polymorphic `from_id`/`to_id` design is an **Implementation choice (beyond spec)**; an alternative normalized design with one nullable FK column per target type is noted in Open Questions.

---

## 7. Market intelligence (PR-007)

`market_signals` implements §4 Market Signal Store + §10/§24 signal classes, with mandatory source/freshness/confidence (PR-007 acceptance). `comparables` implements §24.1 comparable scoring with per-dimension reasons.

```sql
CREATE TABLE market_signals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE CASCADE,  -- game/studio
  signal_class    TEXT NOT NULL CHECK (signal_class IN
                    ('identity','attention','store','player','launch','comparable','risk','opportunity')), -- §10
  metric_key      TEXT NOT NULL,             -- e.g. 'steam_current_players','youtube_views','price_usd'
  value           JSONB,                      -- numeric/text value; NULL when NA
  unit            TEXT,
  is_private      BOOLEAN NOT NULL DEFAULT FALSE,  -- §10: own-app Steamworks stored separately w/ access control
  confidence      confidence_label NOT NULL,
  na_reason       na_reason_code,
  source_item_id  UUID REFERENCES source_items(id) ON DELETE SET NULL, -- PR-007: source
  source_tier     source_tier,
  observed_at     TIMESTAMPTZ NOT NULL,       -- when the metric value was true
  last_checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),  -- PR-007: freshness
  stale_after     TIMESTAMPTZ,               -- AppC freshness matrix
  is_volatile     BOOLEAN NOT NULL DEFAULT TRUE,  -- §10: current players etc. are volatile
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_signal_na CHECK ((confidence = 'na') = (na_reason IS NOT NULL))
);

-- Append-only by design: refresh "never erases old evidence; it creates a new observation" (§19.1).
-- Latest value per (subject, metric) is a query (DISTINCT ON observed_at DESC), not an UPDATE.

CREATE TABLE comparables (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_entity_id   UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  comparable_entity_id UUID NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  comparable_score    NUMERIC(4,3),          -- §24.1 weighted score (advisory, never fact)
  dimension_scores    JSONB NOT NULL DEFAULT '{}'::jsonb, -- per-dimension score + REASON (§24.1 rule)
  similarity_basis    TEXT NOT NULL,         -- §10: each comparable states similarity basis
  difference_basis    TEXT NOT NULL,         -- §10: ...and difference basis
  evidence_claim_ids  UUID[] NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (subject_entity_id <> comparable_entity_id),
  UNIQUE (subject_entity_id, comparable_entity_id)
);
```

---

## 8. Agents, runs, traces, and verification

### 8.1 `research_runs` — bounded research + index runs (PR-007/§19/§19.2)

§19 research_run states + §19.2 budgets/idempotency/cancellation. Reused for the read-only index runs of §13 (`POST /projects/{id}/index`).

```sql
CREATE TABLE research_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_kind        TEXT NOT NULL CHECK (run_kind IN ('dossier','refresh','index','market','expansion')),
  subject_entity_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  project_id      UUID REFERENCES projects(id) ON DELETE SET NULL,  -- index runs
  state           research_run_state NOT NULL DEFAULT 'planned',     -- §19
  plan            JSONB,                      -- §7 planner output: queries, adapter calls, stop conditions
  budgets         JSONB NOT NULL DEFAULT '{}'::jsonb,  -- §19.2 max sources/tokens/api_calls/pages/wall_time/cost
  spend           JSONB NOT NULL DEFAULT '{}'::jsonb,  -- running totals against budgets
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,     -- §19.2 cancellation token
  idempotency_key TEXT,                       -- §19.2
  requested_by    TEXT,
  started_at      TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_research_runs_idem
  ON research_runs (idempotency_key) WHERE idempotency_key IS NOT NULL;
```

### 8.2 `agent_runs` — per-agent trace (§7 / §19.2 trace retention)

§19.2 requires each agent call to store "prompt version, schema version, source IDs, model, cost, and output hash." Secrets never enter traces (§15).

```sql
CREATE TABLE agent_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  research_run_id UUID REFERENCES research_runs(id) ON DELETE CASCADE,
  agent_role      TEXT NOT NULL CHECK (agent_role IN
                    ('intake_classifier','extractor','entity_resolver','research_planner',
                     'source_expansion','market_analyst','design_analyst','implementation_analyst',
                     'asset_code_linker','dossier_composer','verifier','refresh')),  -- §7/§21 roster
  provider_key    TEXT,                       -- which provider_settings adapter (claude/openai/...)
  model           TEXT,                       -- §19.2 model
  prompt_version  TEXT,                       -- §19.2 prompt version
  schema_version  TEXT,                       -- §19.2 schema version
  input_source_ids UUID[] NOT NULL DEFAULT '{}', -- §19.2 source IDs
  input           JSONB,                      -- bounded input bundle (no secrets)
  output          JSONB,                      -- structured output (proposed patches, not canonical)
  output_hash     TEXT,                       -- §19.2 output hash (regression testing)
  status          TEXT NOT NULL DEFAULT 'running'
                    CHECK (status IN ('running','succeeded','partial','failed','refused')),
  cost_usd        NUMERIC(10,4),              -- §19.2 cost
  tokens_in       INT,
  tokens_out      INT,
  error           JSONB,                      -- §7 failure artifact ("write failed/partial run artifact")
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ
);
```

Now backfill the deferred FKs that point at `agent_runs` / `research_runs`:

```sql
ALTER TABLE entity_merges          ADD CONSTRAINT fk_em_run  FOREIGN KEY (proposed_by_run)  REFERENCES agent_runs(id) ON DELETE SET NULL;
ALTER TABLE claim_contradictions   ADD CONSTRAINT fk_cc_run  FOREIGN KEY (detected_by_run)  REFERENCES agent_runs(id) ON DELETE SET NULL;
ALTER TABLE inspiration_edges      ADD CONSTRAINT fk_ie_run  FOREIGN KEY (proposed_by_run)  REFERENCES agent_runs(id) ON DELETE SET NULL;
ALTER TABLE game_dossiers          ADD CONSTRAINT fk_gd_run  FOREIGN KEY (generated_by_run) REFERENCES agent_runs(id) ON DELETE SET NULL;
ALTER TABLE game_dossiers          ADD CONSTRAINT fk_gd_rr   FOREIGN KEY (research_run_id)  REFERENCES research_runs(id) ON DELETE SET NULL;
ALTER TABLE assets                 ADD CONSTRAINT fk_as_run  FOREIGN KEY (index_run_id)     REFERENCES research_runs(id) ON DELETE SET NULL;
ALTER TABLE code_blocks            ADD CONSTRAINT fk_cb_run  FOREIGN KEY (index_run_id)     REFERENCES research_runs(id) ON DELETE SET NULL;
```

### 8.3 `verifier_reports` — Appendix B schema (PR-004)

Canonical store for the verifier report (Appendix B). One row per verifier pass over a dossier draft; `findings` are normalized into `verifier_findings` so the Verifier Queue (§13) can filter by `finding_type`/`severity`/`status`.

```sql
CREATE TABLE verifier_reports (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dossier_id      UUID NOT NULL REFERENCES game_dossiers(id) ON DELETE CASCADE,
  agent_run_id    UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
  verdict         verifier_verdict NOT NULL,           -- AppB verdict
  summary         TEXT,
  fields_forced_to_na JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence_changes  JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_additional_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_blockers   JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE verifier_findings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  verifier_report_id UUID NOT NULL REFERENCES verifier_reports(id) ON DELETE CASCADE,
  finding_type    verifier_finding_type NOT NULL,      -- AppB finding_type
  field_path      TEXT,
  claim_id        UUID REFERENCES claims(id) ON DELETE SET NULL,
  severity        finding_severity NOT NULL,
  explanation     TEXT,
  cited_source_ids UUID[] NOT NULL DEFAULT '{}',
  recommended_action verifier_action NOT NULL,         -- AppB recommended_action
  status          TEXT NOT NULL DEFAULT 'open'         -- PR-004: user resolves findings
                    CHECK (status IN ('open','resolved','overridden','dismissed')),
  resolution_note TEXT,                                 -- §13 "override with reason"
  resolved_by     TEXT,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

---

## 9. Approvals, patches, and audit (PR-009 / §15)

§4 Patch System ("agents propose changes as patches; approval creates canonical records") + §15 Audit + §19.1 Human approval contract.

```sql
-- Agent-proposed changes awaiting human approval. Approval is what makes a record canonical.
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

-- Discrete approval records (§19.1: user, timestamp, version, diff, rationale).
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

-- §15 audit: canonical changes, approvals, overrides, provider settings, policy changes, secret rotations.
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
```

---

## 10. Configuration, policy, and freshness

### 10.1 `provider_settings` — PR-008, secret refs only (§15)

Stores adapter configuration and a **reference** to the OS-keychain handle (Tauri). Key material is never in Postgres, prompts, traces, or logs (§15).

```sql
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
```

### 10.2 `data_boundaries` — §15 per-source/per-project privacy

§15: "Per-source and per-project settings: local_only, metadata_only, summaries_allowed, external_model_allowed, full_upload_allowed." Enforced before any model call (§12 data-boundary enforcement).

```sql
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
```

### 10.3 `source_policies` — §6/§20 adapter compliance ("policy as code")

§20: "the product should treat adapter policy as code." Per-adapter collection rules, rate-limit posture, retention/display limits, and forbidden paths.

```sql
CREATE TABLE source_policies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_name    TEXT NOT NULL UNIQUE,       -- 'steam_store','youtube','x','generic_web', ...
  allowed_collection JSONB NOT NULL DEFAULT '{}'::jsonb,  -- what may be collected (§20)
  forbidden_paths JSONB NOT NULL DEFAULT '[]'::jsonb,     -- e.g. no paywall bypass, no consumer-UI automation
  rate_limit      JSONB NOT NULL DEFAULT '{}'::jsonb,
  retention_rules JSONB NOT NULL DEFAULT '{}'::jsonb,     -- §20 retention/display limits (esp. X)
  default_tier    source_tier,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 10.4 `freshness_policies` — Appendix C source freshness matrix

Drives computation of `stale_after` for claims and `market_signals`. Seeded from Appendix C (durations stored as `INTERVAL`; ranges keep both bounds).

```sql
CREATE TABLE freshness_policies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  field_key       TEXT NOT NULL UNIQUE,       -- 'current_players','review_count','price','tags',...
  min_interval    INTERVAL,                   -- lower bound of stale window
  max_interval    INTERVAL,                   -- upper bound; NULL = no routine expiry
  expires         BOOLEAN NOT NULL DEFAULT TRUE,
  reason          TEXT
);
INSERT INTO freshness_policies (field_key, min_interval, max_interval, expires, reason) VALUES
  ('current_players',         INTERVAL '1 hour',  INTERVAL '24 hours', TRUE,  'Volatile activity metric.'),
  ('review_count',            INTERVAL '7 days',  INTERVAL '30 days',  TRUE,  'Fast near launch, slower later.'),
  ('price_discount',          INTERVAL '24 hours',INTERVAL '7 days',   TRUE,  'Sales change frequently.'),
  ('tags',                    INTERVAL '30 days', INTERVAL '30 days',  TRUE,  'Discovery metadata can change.'),
  ('release_date_prelaunch',  INTERVAL '7 days',  INTERVAL '30 days',  TRUE,  'Dates can slip.'),
  ('release_date_postlaunch', NULL,               NULL,                FALSE, 'Stable once platform-confirmed.'),
  ('youtube_stats',           INTERVAL '24 hours',INTERVAL '7 days',   TRUE,  'Attention metrics update.'),
  ('x_engagement',            INTERVAL '1 hour',  INTERVAL '24 hours', TRUE,  'Volatile, access-tier dependent.'),
  ('internal_files',          NULL,               NULL,                TRUE,  'Re-check on hash change, not time.'),
  ('legal_api_docs',          INTERVAL '30 days', INTERVAL '90 days',  TRUE,  'Verify before shipping.');
```

---

## 11. Job queue (pg-boss, PR-001 / §19.2)

Per the locked decision, **pg-boss** replaces BullMQ/Redis. pg-boss owns its own tables (created by `boss.start()` in a dedicated schema, default `pgboss`). The application does **not** hand-author the queue table; instead it relies on pg-boss's durable jobs, priority, retry+backoff, scheduling, dead-letter (`onComplete`/dead-letter queues), and `singletonKey` for idempotency. We add one thin **application-side view table** to satisfy §19.2's requirement that jobs carry a `source/entity/dossier relation` and are inspectable in the UI alongside business state.

```sql
-- Application-facing job index. pg-boss remains the execution engine; this row mirrors
-- the durable pg-boss job id and ties it to domain objects for the §13 trace/queue UIs.
CREATE TABLE job_links (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pgboss_job_id   UUID NOT NULL,             -- pgboss.job.id
  queue_name      TEXT NOT NULL,             -- §19.2 priority lanes: 'user' | 'verifier' | 'refresh' | 'bulk'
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
CREATE INDEX idx_job_links_status ON job_links (queue_name, status);
CREATE INDEX idx_job_links_source ON job_links (source_item_id);
```

**Priority lanes** (§19.2) map to four pg-boss queues: `user` (manual paste — highest), `verifier` (verifier-blocking fetches), `refresh` (scheduled), `bulk` (imports — lowest). **Dead-letter:** pg-boss dead-letter queues retain payload + error; `job_links.status='dead_letter'` surfaces them to the §13 failure UI. **Cancellation:** the `research_runs.cancel_requested` token is polled between expensive steps (§19.2). **Caching:** raw-fetch/API-payload/embedding caches are keyed by `content_hash`/`idempotency_key` and stored as object-store URIs on `source_items`/`source_media`.

---

## 12. Indexes

### 12.1 Full-text (§12, [S37])

```sql
-- Maintain tsvector columns via trigger; index with GIN.
CREATE INDEX idx_source_items_fts  ON source_items  USING GIN (fts);
CREATE INDEX idx_game_dossiers_fts ON game_dossiers USING GIN (fts);
CREATE INDEX idx_assets_fts        ON assets        USING GIN (fts);
CREATE INDEX idx_code_blocks_fts   ON code_blocks   USING GIN (fts);

CREATE OR REPLACE FUNCTION trg_source_items_fts() RETURNS trigger AS $$
BEGIN
  NEW.fts := to_tsvector('english',
    coalesce(NEW.title,'') || ' ' || coalesce(NEW.raw_text,''));
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER source_items_fts BEFORE INSERT OR UPDATE OF title, raw_text
  ON source_items FOR EACH ROW EXECUTE FUNCTION trg_source_items_fts();
-- (analogous triggers for dossiers/assets/code_blocks)
```

### 12.2 Semantic / pgvector HNSW (§12, [S38])

```sql
-- HNSW indexes for cosine similarity over each embedding column.
CREATE INDEX idx_entities_embed     ON entities     USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_claims_embed       ON claims       USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_assets_embed       ON assets       USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_code_blocks_embed  ON code_blocks  USING hnsw (summary_embedding vector_cosine_ops);
-- HNSW build params tuned later: WITH (m = 16, ef_construction = 64); query-time SET hnsw.ef_search.
```

### 12.3 Exact / lookup / trigram (§12 exact search; PR-002 dedupe)

```sql
-- B-tree for ID/URL/path/title exact lookups.
CREATE INDEX idx_source_items_canon_url ON source_items (canonical_url);
CREATE INDEX idx_source_items_state     ON source_items (state);
CREATE INDEX idx_claims_subject         ON claims (subject_entity_id);
CREATE INDEX idx_claims_state           ON claims (state) WHERE state <> 'approved';
CREATE INDEX idx_claims_stale           ON claims (stale_after) WHERE stale_after IS NOT NULL;
CREATE INDEX idx_market_signals_subject ON market_signals (subject_entity_id, metric_key, observed_at DESC);

-- JSONB external-id lookups (igdb_id, steam_appid, ...).
CREATE INDEX idx_entities_external_ids  ON entities USING GIN (external_ids jsonb_path_ops);
CREATE INDEX idx_source_items_ext_ids   ON source_items USING GIN (external_ids jsonb_path_ops);

-- Trigram fuzzy matching for alias/name dedupe (PR-002, entity resolver).
CREATE INDEX idx_entities_name_trgm     ON entities USING GIN (canonical_name gin_trgm_ops);
CREATE INDEX idx_entities_aliases_trgm  ON entities USING GIN (aliases);  -- array containment

-- Verifier queue hot path (§13).
CREATE INDEX idx_findings_open ON verifier_findings (status, severity) WHERE status = 'open';
```

---

## 13. Constraints & invariants summary

| Invariant | Where enforced | Spec basis |
| --- | --- | --- |
| NA implies a reason code and no value | `claims` CHECK `ck_na_reason`, `ck_na_value`; `market_signals` CHECK | §2 NA-with-reason |
| Interpretive/predictive claims cite a basis | `claims` CHECK `ck_interp_basis` | §8, AppA composer |
| `confidence_score` falls within label band | App + `confidence_bands` lookup validation | §2 score bands |
| One approved dossier version per game | partial UNIQUE `uq_dossier_one_approved` | §19 supersede |
| `(game_id, version)` unique | UNIQUE on `game_dossiers` | spec §11 DDL |
| Idempotent source/run submission | partial UNIQUE on `idempotency_key` | §19.2 idempotency |
| Entities never wrong-merge silently | `entity_merges` + `entity_ambiguities` as states | §7 guardrail, §19 |
| Canonical change requires approval + audit | `patches`→`approvals`→`audit_log` | §4, §15, §19.1 |
| Secrets never in DB rows | `provider_settings.secret_ref` (handle only); `secret_scan_findings` redacted | §15 |
| Refresh is additive, never destructive | `market_signals` append-only; `claim_versions` history | §19.1 |

**Cascade policy:** evidence and child rows cascade-delete from their owning aggregate (e.g. `source_media` on `source_items`, `verifier_findings` on `verifier_reports`); cross-aggregate references (`claim_id` on a finding, `index_run_id` on assets) use `ON DELETE SET NULL` to preserve history. The audit log is never cascaded — it is the permanent record.

---

## 14. Migrations plan (`packages/db`)

Versioned, forward-only SQL migrations (timestamped files) aligned to the §17 roadmap so each phase ships only the tables it needs. Each migration is idempotent (`IF NOT EXISTS`) and reversible via a paired `down` where practical.

| Migration | Tables / objects | Roadmap phase |
| --- | --- | --- |
| `0001_extensions_enums` | pgcrypto, vector, pg_trgm; all ENUM types; `confidence_bands`, `freshness_policies` seeds | Phase 0 |
| `0002_ledger` | `source_items`, `source_media`, `data_boundaries` (global default), `source_policies`, `job_links` | Phase 0 |
| `0003_entities_claims` | `entities`, `projects` (+entity FK), `claims`, `claim_sources`, `claim_versions`, `claim_contradictions`, `entity_merges`, `entity_ambiguities` | Phase 1 |
| `0004_dossiers` | `game_dossiers`, `dossier_field_versions` | Phase 1 |
| `0005_agents_verifier` | `research_runs`, `agent_runs`, deferred FK backfills, `verifier_reports`, `verifier_findings`, `patches`, `approvals` | Phase 1 |
| `0006_library` | `assets`, `code_blocks`, `secret_scan_findings` | Phase 3 |
| `0007_inspiration` | `inspiration_edges`, `missing_capabilities` | Phase 4 |
| `0008_market` | `market_signals`, `comparables` | Phase 5 |
| `0009_admin_audit` | `provider_settings`, `audit_log` (audit landed earlier in dev but formalized + RBAC here) | Phase 0/6 |
| `0010_indexes_fts_hnsw` | all GIN/HNSW/B-tree/trigram indexes + FTS triggers (applied per-table as tables land; consolidated tuning pass here) | per phase |

> pg-boss objects are created at runtime by `boss.start()` (its own migration mechanism), not by `packages/db`. The `packages/db` migrations must run **before** the first worker boot. Migration `0001` runs `CREATE SCHEMA IF NOT EXISTS pgboss;` so pg-boss installs into a known schema.

JSON Schema / zod parity: every JSONB payload that crosses the TS↔Python boundary (`dossier_json`, `agent_runs.output`, `verifier_reports.*`, adapter result, `claims.normalized_value`) is validated against the shared schemas in `packages/shared` (`source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report`). The database stores the JSONB; `packages/shared` is the contract.

---

## 15. Entity-relationship overview

```
projects ─1:N─ assets, code_blocks, missing_capabilities
entities ─1:N─ claims, market_signals ; ─self─ entity_merges, comparables
source_items ─1:N─ source_media ; ─N:M(claim_sources)─ claims
claims ─1:N─ claim_versions ; ─self(claim_contradictions)─ claims
entities(game) ─1:N─ game_dossiers ─1:N─ dossier_field_versions, verifier_reports ─1:N─ verifier_findings
research_runs ─1:N─ agent_runs ─N:1─ provider_settings
patches ─1:1?─ approvals ; everything canonical ─writes─ audit_log
inspiration_edges: {game|mechanic|claim|dossier|source_item} ──▶ {project|asset|code_block|prototype}
job_links ─mirror─ pgboss.job  ; data_boundaries/source_policies/freshness_policies = config
```

This realizes the §12 graph-traversal path: `games → claims → sources → projects → assets → code → comparables`.

---

## Open questions / TODO

1. **Embedding dimension.** Columns are declared `VECTOR(1536)` as a placeholder. Note that Claude-first (per the locked decision / ADR-0005) does NOT by itself imply an embedding model or dimension — Anthropic/Claude ships no first-party embeddings API. The embedding provider and dimension are therefore an independent decision, most likely a secondary provider behind the adapter interface (PR-008). Whatever is chosen, its dimension must be fixed before `0010` ships; changing it later requires an index rebuild. Confirm provider + model + dim.
2. **Inspiration-edge polymorphism.** The spec defines the inspiration graph conceptually but gives no DDL. The `from_id`/`to_id` polymorphic design trades referential integrity for flexibility. Decide between (a) polymorphic + app-enforced integrity (current), (b) one nullable typed FK per target kind, or (c) a generic `graph_edges` table. Flagged as Implementation choice beyond spec.
3. **`projects` ⇄ `entities` duality.** §4 lists `project`/`asset`/`code_block` as entity types, yet they also have their own tables. Current design keeps the rich table as source of truth with an optional `entity_id` shadow for uniform graph traversal/embedding. Confirm this is the intended relationship vs. collapsing into `entities` + JSONB.
4. **`game_id` semantics.** Spec §11 DDL types `game_id UUID` with no FK; this doc binds it to `entities(id)` filtered to `entity_type='game'`. Postgres cannot CHECK a referenced row's type via FK alone — needs a trigger or a `games` view/partial-unique. Decide enforcement mechanism.
5. **Field-specific NA codes (§22).** §22 introduces ~30 field-level codes (e.g. `NA_DEVELOPER_UNKNOWN`) distinct from the 7 collection-failure codes in §2. Current design keeps the §2 set as the `na_reason_code` enum and validates §22 codes in the shared dossier schema. Confirm whether field-level codes should also be a DB enum.
6. **RBAC tables.** §15 requires RBAC over private analytics/approval/admin, but for a single-user desktop app (developer's machine) full RBAC tables may be premature. Phase 6 deliverable — decide whether to model `roles`/`role_grants` now or defer to a `actor`/`capabilities` JSONB until collaboration (§17 Phase 6) lands.
7. **pg-boss version coupling.** `job_links` mirrors `pgboss.job.id`; pg-boss schema changes across major versions could break the mirror. Pin the pg-boss version in `services/workers` and add a smoke migration test.
8. **Object-store URI scheme.** `object-store://` is used as a logical scheme for local-filesystem-under-app-data-dir; the resolver mapping (and future S3/R2 backup) lives in `packages/core`, not the DB. Confirm the URI grammar.
9. **Spec ambiguity — dossier `verifier_report` duplication.** Spec §11 keeps `verifier_report JSONB` on `game_dossiers`; this doc adds a normalized `verifier_reports` table and treats the JSONB column as a denormalized cache of the latest report. Confirm both are wanted, or drop the column in favor of a view.
