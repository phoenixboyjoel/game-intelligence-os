# Internal Library & Engine Indexers

## Source

This document derives from the *Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1*:

- **§9 Studio Asset and Code Library** (p.17) — asset metadata field set, code metadata field set, per-engine index summaries (Godot/Unity/Roblox), linking.
- **§23 Engine Indexers and Internal Library Design** (p.40) — read-only / local-first / secret-aware mandate; the per-area inspection/metadata/risk table for Godot, Unity, Roblox, cross-engine tags, dependency graph, secret scanning, licensing.
- **§23.1 Internal Asset and Code Taxonomy** (p.40) — the 10-item taxonomy with primary storage/linking rule per item.
- **§11 Data Model and Storage Architecture** (pp.19–20) — `assets` and `code_blocks` representative DDL.
- **§5 Intake** "Local project" routing (p.7); **§6 / §6.x** "Godot local" and "Unity local" adapter aspect tables (pp.10–11); **§10** market-signal note that engine is an identity signal (p.18); **§12** search/retrieval modes touching asset/code summaries (p.21).
- **§15 Privacy/Security/Compliance** data-boundary enum and "Local files" row (pp.26–27); **§16** security tests (p.27); **§18** risk register rows *Secrets leakage*, *Private data exposure* + DoD "Local indexing" (pp.29); **§22** connector matrix "Godot local" / "Unity local" rows (pp.33–34); **§22.x** workflow case "Private local code" (p.38).

**Requirement IDs served:** **PR-005** (Asset/code indexing — *Index Godot, Unity, Roblox projects read-only; No project file changes after scan*) as primary; **PR-001** (registering a project path is a valid intake source); **PR-006** (asset/code rows are the internal endpoints of inspiration edges); **PR-008** (provider independence — summarization runs through the adapter layer, never a hard-wired SDK). Honors the locked product philosophy: evidence before synthesis, NA-with-reason-code, refreshability (`last_indexed_at` / `stale_after`), read-only and opt-in upload of private studio data.

---

## 1. Mandate and invariants

§23 states the purpose verbatim: the internal library "is what turns research into production leverage" and must let the studio ask "*have we already built a movement controller that fits this reference? Do we have a shader close to this look? Which prototypes used this inventory pattern? Which systems are Unity-only, Godot-ready, or Roblox-feasible?*" §23 also states the posture mandate verbatim: "The indexers must be read-only, local-first, and **respectful of secrets and unreleased work**." §9 reinforces: indexers "summarize and link; they do not modify projects."

Five hard invariants flow from §9, §23, §15, and PR-005. They are non-negotiable and every component below is tested against them (§16 security tests; §18 DoD "Local indexing").

| Invariant | Spec basis | Enforcement point |
|---|---|---|
| **Read-only** — no project file is created, modified, deleted, or relocated by a scan. | §9, §23, PR-005 acceptance "No project file changes after scan", §22 "Read-only" guardrail | Rust walker opens files `O_RDONLY` only; never holds write handles; a post-scan acceptance check re-hashes a sampled manifest of project files and asserts no mutation (`scan_mutation_check`). |
| **Local-first** — indexing runs entirely on the developer machine; nothing leaves it without explicit opt-in. | §23 ("local-first"), §15 "Local files: no raw external upload by default", §18 *Private data exposure* | Data-boundary enum (§4) defaults `local_only`; Rust/Python workers have no network egress on the index path. |
| **Respectful of unreleased work** — in-development/unshipped projects are protected as private by default, independent of any secret detection; their bodies, names, and structure do not leave the machine without explicit per-project opt-in. | §23 posture mandate ("respectful of secrets and **unreleased work**"), §15 "Local files: no raw external upload by default", §18 *Private data exposure* | A newly registered project defaults to `data_boundary='local_only'` (§4) purely on the grounds that it is unreleased studio work — this default holds even when the secret scanner finds nothing. Raising the boundary is a deliberate human opt-in per project. |
| **Hash-based** — every indexed file is content-hashed; re-index is a hash diff, not a full re-parse. | §9 ("Indexers are read-only and hash-based"), §11 (`content_hash` on `assets` and `code_blocks`) | Rust walker computes BLAKE3 per file; parse jobs are skipped when `content_hash` is unchanged since `last_indexed_at`. |
| **Secret-aware** — likely secrets are detected and redacted *before* summarization or upload; files with secrets are blocked from external upload until cleared. | §23 posture mandate ("respectful of **secrets**…"), §23 Secret-scanning row ("Block external upload of files with secrets until cleared"), §15, §18 *Secrets leakage*, §22.x "Private local code" | Rust secret scanner runs in the walk pass, *before* any Python parser or LLM adapter sees content; a positive finding sets `upload_blocked = true` and excludes the file body from any prompt. |

> **Implementation choice (beyond spec):** BLAKE3 is the chosen content hash (fast, parallel, 256-bit). The spec only requires "hash content" and does not name an algorithm. The hash is stored hex-encoded in `content_hash`.

---

## 2. Division of labor: Rust file-walker vs. Python parsers

The locked architecture assigns the **native read-only file walker, content hashing, OS-keychain secret storage, and the secret scanner** to **Rust (Tauri core)**, and the **engine-file parsing** (Godot `.tscn`/`.gd`/`.tres`, Unity YAML/`.meta`/asmdef, Roblox Luau/Rojo), **embeddings, and analysis** to the **Python worker fleet**. This section makes that boundary precise.

```
                         ┌─────────────────────────────────────────────┐
   register project ───► │ RUST (src-tauri)  — native, read-only        │
   path (PR-001)         │                                              │
                         │  1. resolve + canonicalize root              │
                         │  2. apply ignore rules (.gitignore-style,    │
                         │     engine ignores, size/binary caps)        │
                         │  3. walk tree, stat, classify file kind      │
                         │  4. BLAKE3 hash every candidate file         │
                         │  5. SECRET SCAN (regex+entropy) on text      │
                         │     files → redacted findings + block flag   │
                         │  6. emit FileManifest (one row per file):    │
                         │     {path, rel_path, kind, size, hash,       │
                         │      mtime, is_binary, upload_blocked,        │
                         │      secret_findings[]}                       │
                         └───────────────┬─────────────────────────────┘
                                         │ FileManifest (JSON, no file bodies for blocked files)
                                         ▼
                         ┌─────────────────────────────────────────────┐
   pg-boss enqueues      │ POSTGRES — index_runs, file_manifest         │
   parse jobs per        │ (hash diff vs. prior run decides what parses)│
   changed file          └───────────────┬─────────────────────────────┘
                                         │ parse_file jobs (priority lane: local-index)
                                         ▼
                         ┌─────────────────────────────────────────────┐
                         │ PYTHON (services/workers)                    │
                         │  • engine parsers (godot/unity/roblox)       │
                         │  • build assets[] + code_blocks[] rows       │
                         │  • cross-engine capability tagging           │
                         │  • dependency graph edges                    │
                         │  • embeddings (summaries only)               │
                         │  • LLM summarization via provider adapter    │
                         │    (PR-008) — NEVER on upload_blocked bodies │
                         └─────────────────────────────────────────────┘
```

### Responsibility table

| Concern | Owner | Rationale (spec / locked decision) |
|---|---|---|
| Resolve/canonicalize project root, detect engine | Rust | §5 "Local project: Detect engine, run read-only parser, compute hashes". Native FS access is the locked Rust role. |
| Tree walk, `stat`, file classification, ignore rules | Rust | Locked: "native read-only file walker". |
| Content hashing (BLAKE3) | Rust | Locked: "content hashing". §9 hash-based mandate. |
| Secret scanning + redaction + `upload_blocked` flag | Rust | Locked: "the secret scanner". Must precede any Python/LLM exposure (§22.x). |
| OS-keychain storage of any captured tokens | Rust (Tauri) | Locked: "OS-keychain secret storage". §15 "Never put them in prompts, traces, logs". |
| Hash-diff scheduling (decide which files to (re)parse) | TS core + Postgres | Locked: TS orchestration; pg-boss durable jobs. |
| Godot `.tscn`/`.tres`/`.gd`/`.gdshader` parsing | Python | Locked: engine-file parsing is Python. §23 Godot rows. |
| Unity YAML scene/prefab/`.meta`/asmdef parsing | Python | Locked. §23 Unity rows. |
| Roblox Rojo/Luau/`require` graph parsing | Python | Locked. §23 Roblox rows. |
| `assets` / `code_blocks` row construction | Python | §9 / §11 field sets. |
| Cross-engine capability tagging | Python | §23 Cross-engine tags row. |
| Dependency graph edge extraction | Python | §23 Dependency graph row. |
| Embeddings of summaries (pgvector) | Python | Locked: embeddings are Python. §12 semantic search. |
| Natural-language summaries (`summary`, `reuse_notes`, `quality_notes`) | Python → provider adapter | PR-008: never a direct SDK call. Skipped on `upload_blocked` files. |
| Linking (mechanic↔code, style↔asset, loop↔project) | TS core | §9 Linking row; this is dossier/inspiration orchestration. |

**Why the secret scan lives in Rust, before Python:** §22.x case "Private local code" requires that when the indexer finds a Unity API key in a config file, the scanner "redacts and blocks external model upload." If a Python parser or an LLM adapter saw the raw body first, the secret could already be in a prompt/trace, violating §18 *Secrets leakage*. The Rust walker therefore gates the body: for any file with a positive finding, the FileManifest carries only metadata + redacted findings, and the raw body is never forwarded.

---

## 3. Asset and code metadata field sets (§9 + §11)

§9 specifies the asset-metadata and code-metadata field lists; §11 provides representative DDL. The two are reconciled below. Fields the spec lists in §9 but not in the §11 DDL are added (clearly marked) because §11 states the SQL "is representative and should be finalized through migrations."

### 3.1 `assets`

§9 field list: `id, project_id, engine, asset_type, path_or_uri, content_hash, preview_uri, license, dependencies, tags, reuse_notes, last_indexed_at`.

```sql
CREATE TABLE assets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID REFERENCES projects(id),
  engine          TEXT,                 -- 'godot' | 'unity' | 'roblox'
  asset_type      TEXT,                 -- taxonomy item (see §6)
  path_or_uri     TEXT NOT NULL,        -- project-relative path
  content_hash    TEXT,                 -- BLAKE3 hex (§9 hash-based)
  preview_uri     TEXT,                 -- local thumbnail/snapshot under app data dir
  license         TEXT,                 -- 'unknown' defaults to restricted (§23 Licensing)
  tags            TEXT[],
  dependencies    JSONB,                -- [{rel:'uses', target_path|guid|require}]
  reuse_notes     TEXT,
  -- §9 field absent from §11 DDL; required by refreshability philosophy:
  last_indexed_at TIMESTAMPTZ,
  -- additions (beyond §11 DDL) to satisfy §23 / §15 / freshness:
  index_run_id    UUID REFERENCES index_runs(id),
  license_status  TEXT NOT NULL DEFAULT 'restricted',  -- 'restricted'|'cleared'|'attribution_required'
  license_source_url TEXT,             -- §23 Licensing 'source URL'
  attribution     TEXT,                -- §23 Licensing 'attribution'
  commercial_use  TEXT,                -- §23 Licensing 'commercial-use notes'
  upload_blocked  BOOLEAN NOT NULL DEFAULT false,  -- §23 secret-scanning block
  na_reason       TEXT,                -- NA-with-reason-code when a field cannot be derived
  stale_after     TIMESTAMPTZ          -- refreshability (locked philosophy)
);
```

### 3.2 `code_blocks`

§9 field list: `id, engine, language, module_name, file_path, summary, public_api, reusable_pattern, dependencies, tests_present, quality_notes`. §11 DDL adds `project_id` and `content_hash`.

```sql
CREATE TABLE code_blocks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       UUID REFERENCES projects(id),
  engine           TEXT,
  language          TEXT,               -- 'gdscript' | 'gdshader' | 'csharp' | 'luau'
  module_name      TEXT,
  file_path        TEXT NOT NULL,
  content_hash     TEXT,                -- §11
  summary          TEXT,                -- provider-adapter generated; skipped if upload_blocked
  public_api       JSONB,               -- functions/classes/exports/signals/remotes
  reusable_pattern TEXT,
  dependencies     JSONB,               -- requires/imports/extends/asmdef refs
  -- §9 fields absent from §11 DDL:
  tests_present    BOOLEAN,
  quality_notes    TEXT,
  -- additions (beyond §11 DDL):
  index_run_id     UUID REFERENCES index_runs(id),
  capability_tags  TEXT[],              -- §23 cross-engine tags
  upload_blocked   BOOLEAN NOT NULL DEFAULT false,
  secret_findings  JSONB,               -- redacted findings (no raw secret) §23
  na_reason        TEXT,
  last_indexed_at  TIMESTAMPTZ,
  stale_after      TIMESTAMPTZ
);
```

> **Implementation choice (beyond spec):** `index_runs`, `file_manifest`, `license_status`, `upload_blocked`, `secret_findings`, `na_reason`, and `stale_after` are additions not in the §11 representative DDL. They are required to implement the §23 risk/secret/licensing rules and the locked refreshability philosophy. §11 explicitly authorizes finalization through migrations.

### 3.3 Supporting tables (beyond §11 DDL; required by §23)

```sql
CREATE TABLE projects (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT,
  engine        TEXT,                  -- detected engine
  engine_version TEXT,                 -- §23 'engine version if available'
  root_path     TEXT NOT NULL,
  data_boundary TEXT NOT NULL DEFAULT 'local_only',  -- §15 enum
  last_indexed_at TIMESTAMPTZ
);

CREATE TABLE index_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID REFERENCES projects(id),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  files_seen    INT,
  files_parsed  INT,
  files_skipped_unchanged INT,
  secrets_found INT,
  parse_errors  INT,
  status        TEXT                   -- 'ok'|'partial'|'failed'
);

CREATE TABLE file_manifest (             -- Rust walker output, one row per file
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  index_run_id  UUID REFERENCES index_runs(id),
  project_id    UUID REFERENCES projects(id),
  rel_path      TEXT NOT NULL,
  file_kind     TEXT,                  -- 'godot_scene'|'unity_meta'|'luau_module'|...
  size_bytes    BIGINT,
  content_hash  TEXT,
  is_binary     BOOLEAN,
  upload_blocked BOOLEAN NOT NULL DEFAULT false,
  -- secret_findings: §23 fields = redacted, severity, suggested_action (file path = rel_path above).
  -- rule_id + byte_offset are added beyond §23 for triage/navigation (see §5.4 callout).
  secret_findings JSONB,               -- [{redacted, severity, suggested_action, rule_id, byte_offset}]
  UNIQUE (project_id, rel_path)
);

CREATE TABLE dependency_edges (          -- §23 dependency-graph row
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID REFERENCES projects(id),
  src_kind      TEXT,                  -- 'asset'|'code_block'
  src_id        UUID,
  dst_kind      TEXT,
  dst_id        UUID,
  relation      TEXT,                  -- 'requires'|'instances'|'extends'|'references_guid'|'uses_asset'
  resolved      BOOLEAN,               -- false => orphaned/unresolved
  UNIQUE (src_kind, src_id, dst_kind, dst_id, relation)
);
```

---

## 4. Data boundary and upload gating (§15, §18, §22.x)

§15 defines per-source/per-project data boundaries: `local_only`, `metadata_only`, `summaries_allowed`, `external_model_allowed`, `full_upload_allowed`. Indexed projects default to `local_only` (§15 "Local files: no raw external upload by default"; §18 mitigation "Local-only defaults, data boundaries, explicit upload opt-in").

| Boundary | What may leave the machine to an external model/provider |
|---|---|
| `local_only` (default) | Nothing. Index, hash, parse, embed locally only. |
| `metadata_only` | Path, type, hash, tags, GUIDs, API signatures — never file bodies. |
| `summaries_allowed` | Generated summaries / `reuse_notes` / `quality_notes` (derived prose), not raw source. |
| `external_model_allowed` | Raw text snippets may be sent in a prompt for analysis. |
| `full_upload_allowed` | Raw files may be uploaded/snapshotted off-machine. |

**Hard gate (overrides boundary):** any file with `upload_blocked = true` (positive secret finding) is excluded from *every* tier above `local_only` until cleared, regardless of project boundary. This implements §23 "Block external upload of files with secrets until cleared" and the §22.x case "Secret scanner redacts and blocks external model upload."

```ts
// packages/core — boundary + secret gate evaluated before any provider call (PR-008)
function mayExpose(file: FileRow, boundary: DataBoundary, level: ExposureLevel): boolean {
  if (file.upload_blocked) return level <= ExposureLevel.LocalOnly; // hard block
  return boundaryAllows(boundary, level);
}
```

---

## 5. §23 indexer specification — per engine

The following reproduces the §23 "Indexer area / What to inspect / Metadata to store / Risks-notes" table and elaborates it into implementation detail. Source policy boundaries are taken from the §6 "Godot local" / "Unity local" adapter tables and the §22 connector matrix.

### 5.1 Godot indexer

§9 Godot index: `project.godot, .tscn, .tres, .gd, .gdshader, addons, autoloads, input map, import metadata [S23]-[S26]`. §6 "Godot local" policy boundary: *"Respect `.gdignore`. Do not modify project. Prefer metadata/summaries over raw upload."*

| §23 indexer area | What to inspect | Metadata to store | Risks / notes |
|---|---|---|---|
| **Godot project root** | Detect `project.godot`, addons, scenes, scripts, resources, import metadata. | project name, engine version if available, scenes, autoloads, input map, addons, export presets. | Case sensitivity; `.import` generated files; binary `.res`; absolute paths; **secrets in settings**. |
| **Godot scene graph** | Parse `.tscn` where feasible; summarize nodes/resources/signals. | root node, child tree, attached scripts, exported variables, signals, groups, resources. | Large scenes; custom resources; engine-version differences. |
| **Godot code** | Summarize `.gd` classes, functions, signals, enums, dependencies. | `class_name`, `extends`, functions, signals, exported vars, TODOs, reusable patterns. | Dynamic typing; tool scripts (`@tool`); editor plugins; generated code. |

**Implementation notes (beyond spec):**
- Parse `project.godot` (INI-like) for `config/name`, `config/features` (engine version), `[autoload]`, `[input]`, `[application]`, addons under `addons/`. Treat `[autoload]` entries as global `code_blocks` with `module_name` = autoload name.
- `.tscn` is a text format with `[gd_scene]`, `[ext_resource]`, `[sub_resource]`, `[node]`, and `[connection]` sections. Parse `[ext_resource]` → `dependency_edges (relation='instances'|'uses_asset')`; `[connection]` → signal wiring captured in `public_api.signals`.
- **Skip `.import`-generated artifacts and binary `.res`** (risk row): index the *source* asset (`.png`, `.ogg`) plus its `.import` metadata for importer settings, not the generated `.ctex`/`.res`.
- Honor `.gdignore` directories (Godot excludes them from the resource system) — the Rust walker must read `.gdignore` and exclude those subtrees (§6 policy boundary).
- `@tool` scripts and `addons/*/plugin.gd` are flagged `is_editor_code = true` in `quality_notes`; they are reusable-package candidates (§6.1 taxonomy "Reusable package: Godot addon").

### 5.2 Unity indexer

§9 Unity index: `Assets, .meta GUIDs, scenes, prefabs, C# scripts, packages, asmdefs, materials/shaders, ignoring Library [S27]-[S29]`. §6 "Unity local" policy boundary: *"Ignore Library. Preserve GUID mapping. Do not separate `.meta` from assets."* §22 row: *"Read-only. Preserve GUID semantics. Exclude Library by default."*

| §23 indexer area | What to inspect | Metadata to store | Risks / notes |
|---|---|---|---|
| **Unity project root** | Detect `Assets`, `Packages`, `ProjectSettings`, `.meta` GUIDs, asmdefs. | Unity version if available, packages, scenes, prefabs, assembly layout, tags/layers. | **Library must be ignored**; `.meta` files are source truth; package cache noise. |
| **Unity assets** | Index prefabs, scenes, materials, shaders, ScriptableObjects, audio, sprites, models. | GUID, importer settings, dependencies, preview, license, asset bundle/addressables markers. | Binary YAML; missing `.meta`; generated artifacts; huge media. |
| **Unity code** | Summarize C# MonoBehaviours, ScriptableObjects, editor tools, systems, tests. | namespaces, classes, public fields, serialized fields, dependencies, tests, asmdefs. | Reflection; partial classes; generated code; package code boundaries. |

**Implementation notes (beyond spec):**
- **Exclude `Library/`, `Temp/`, `Obj/`, `Logs/`, `UserSettings/` by default** at the Rust-walker layer (§23 risk row; §22 "Exclude Library by default"). Unity version comes from `ProjectSettings/ProjectVersion.txt`; tags/layers from `ProjectSettings/TagManager.asset`.
- **`.meta` files are source truth for GUIDs** (§6): every asset's identity is its `.meta` `guid`. Store `assets.content_hash` for the asset body but key dependency resolution on GUID. Cross-file references in scenes/prefabs are `{fileID, guid}` pairs → `dependency_edges (relation='references_guid')`. A **missing `.meta`** is recorded as `na_reason='meta_missing'`, not dropped silently.
- **Do not separate `.meta` from its asset** (§6) — they are indexed as one logical asset row.
- Detect Addressables/AssetBundle membership from `AddressableAssetSettings` / `*.bundle` markers → store in `tags`.
- `asmdef`/`asmref` define assembly boundaries → C# `code_blocks` carry the owning asmdef in `dependencies`; package code under `Packages/` is flagged `is_package_code = true` (risk: "package code boundaries"). Binary YAML (force-text serialization off) is recorded `is_binary=true`, `na_reason='binary_yaml'`.

### 5.3 Roblox indexer

§9 Roblox index: `Rojo project files, Luau scripts, ModuleScript require graph, services, remotes, Open Cloud metadata [S30]-[S33]`. §23 Roblox code row caveat: *"ModuleScripts run once per environment; client/server separation matters [S31]."*

| §23 indexer area | What to inspect | Metadata to store | Risks / notes |
|---|---|---|---|
| **Roblox project** | Detect Rojo/Studio sync structures, ModuleScripts, LocalScripts, ServerScripts. | service location, module API, requires, remotes, datastores, monetization references. | Cloud/local mismatch; plugin-generated code; **secret leakage**; private assets. |
| **Roblox code** | Summarize Luau modules and runtime boundaries. | returned module API, environment, services used, remote events/functions, data stores. | ModuleScripts run once per environment; client/server separation matters [S31]. |

**Implementation notes (beyond spec):**
- Parse the Rojo `*.project.json` tree to map filesystem paths → Roblox service locations (`ServerScriptService`, `ReplicatedStorage`, `StarterPlayerScripts`, etc.). The service location determines the **runtime boundary** (`environment` = `server` | `client` | `shared`), which §23 marks as load-bearing.
- File-suffix convention maps to instance class: `*.server.luau` → `Script`, `*.client.luau` → `LocalScript`, `*.luau` → `ModuleScript`. Store as `language='luau'`, with `public_api` = the table the module `return`s.
- Build the **ModuleScript require graph** from `require(...)` calls (path-based and instance-path-based) → `dependency_edges (relation='requires')`. Record `RemoteEvent`/`RemoteFunction`/`BindableEvent` usage and `DataStoreService` access in `public_api.remotes` / `public_api.datastores`.
- **Monetization references** (`MarketplaceService`, product/gamepass IDs) are captured as metadata (§23) but product/pass IDs are treated as **non-secret identifiers**; API keys / Open Cloud keys are secrets (§5.4 scanner).
- **Open Cloud metadata** (universe IDs, place IDs) is identity metadata; any Open Cloud **API key** found in a config triggers the secret block. Cloud/local mismatch (the place in Studio diverges from the Rojo source) is recorded as `na_reason='cloud_local_mismatch'` rather than asserted as fact (evidence-before-synthesis).

### 5.4 Secret scanning (§23, §18, §22.x) — Rust, pre-parse

§23 Secret-scanning row: inspect "likely keys/tokens/passwords before summarization or upload"; store "redacted finding, file path, severity, suggested action"; risk: **"Block external upload of files with secrets until cleared."** The §23 per-engine risk columns reinforce this on two engines — "secrets in settings" (Godot project root) and "secret leakage" (Roblox project). The §23 Unity project-root risk column does *not* list secrets (it lists Library-ignored / `.meta`-source-truth / package-cache-noise); the Unity "secrets in settings" concern instead comes from the **§22 connector matrix**, not the §23 Unity risk column.

The scanner runs in the **Rust walk pass**, on text files only (`is_binary=false`), before any FileManifest body reaches Python or a provider.

The §23 Secret-scanning row mandates exactly four stored fields: **redacted finding, file path, severity, suggested action.** All four are represented below. The §23 "file path" is not duplicated per finding: each `secret_findings[]` entry hangs off a `file_manifest` row whose `rel_path` (and the absolute `path`) *is* the §23 file path, so the field is stored once on the parent rather than repeated in every finding object.

| Finding field (stored in `secret_findings`) | §23 field | Source |
|---|---|---|
| **(parent) `file_manifest.rel_path`** | **file path** | The §23-mandated "file path" — held on the owning `file_manifest` row (§3.3), not copied into each finding. Absolute `path` is also available there. |
| `redacted` | redacted finding | the match with the secret body replaced by `••••` — **never the raw secret** (§15 "Never put them in prompts, traces, logs") |
| `severity` | severity | `high` / `medium` / `low` |
| `suggested_action` | suggested action | e.g. "move to OS keychain / .env excluded from index; rotate key" |
| `rule_id` | *(not in §23 — see callout)* | which detector matched (e.g. `aws_access_key`, `roblox_open_cloud`, `unity_services_key`, `generic_high_entropy`, `password_assignment`) |
| `byte_offset` | *(not in §23 — see callout)* | location within the file, so the developer can navigate straight to the match |

Detection = **regex provider patterns + Shannon-entropy heuristic** on token-like substrings. A positive `high`/`medium` finding sets `file_manifest.upload_blocked = true` and propagates to the resulting `assets`/`code_blocks` row. Cleared status is a human action (audited per §15 "secret rotations") that resets `upload_blocked`.

> **Implementation choice (beyond spec):** entropy threshold and the specific rule set are an implementation detail; the spec only requires detection of "likely keys/tokens/passwords." Additionally, `rule_id` and `byte_offset` are **added storage fields beyond the §23-listed set** (redacted finding, file path, severity, suggested action); they are kept for triage (which detector fired) and navigation (where in the file), and are not mandated by §23. Captured tokens are never stored in DB — only redacted findings. If the developer chooses to keep a token, OS-keychain storage (Tauri) is the only sanctioned home (§15, locked decision).

### 5.5 Licensing (§23)

§23 Licensing row: inspect/track "license/source for assets and third-party packages"; store "license text, attribution, commercial-use notes, source URL"; rule: **"Unknown license defaults to restricted until reviewed."**

Implementation: every `asset` and every `code_block` derived from a third-party package gets `license_status` defaulting to `'restricted'`. The indexer looks for `LICENSE`/`COPYING` files, SPDX headers, Unity package `package.json` `license` field, Godot addon README license lines, and Roblox module headers. When none is found → `license = 'unknown'`, `license_status = 'restricted'`, `na_reason = 'license_unknown'`. Status only moves to `cleared`/`attribution_required` by human review (audited).

### 5.6 Cross-engine capability tags (§23) and dependency graph (§23)

**Cross-engine tags** — §23 normalization set: `movement, camera, inventory, dialogue, AI, save, procedural generation, UI, networking`. These are stored in `code_blocks.capability_tags` / `assets.tags` and are what makes the library answer "Which systems are Unity-only, Godot-ready, or Roblox-feasible?" (§23 opening). §23 caveat: **"Avoid false equivalence: same tag can imply different implementation costs."** Therefore a capability tag never asserts portability by itself; engine-feasibility mapping (§9 Linking: "engine feasibility mapping") is a separate, evidence-bearing edge owned by the linking layer, not the indexer.

**Dependency graph** — §23 row: build a graph "from files, scenes, prefabs, modules, scripts, assets"; store "nodes, edges, cycles, orphaned assets, high-reuse modules"; rule: **"Graph is advisory; engine import rules remain source of truth."** Implemented as `dependency_edges` (§3.3). Cycles and orphans are computed at query time; `resolved=false` marks orphaned/unresolved targets. The graph never overrides the engine's own import semantics (Unity GUIDs, Godot resource paths, Roblox require resolution) — it is a navigation/reuse aid only.

---

## 6. §23.1 Internal Asset and Code Taxonomy (reproduced verbatim, with storage rule)

This is the §23.1 taxonomy table, reproduced with its primary storage/linking rule per item. `asset_type` / `code_blocks.module_name` classification maps to the left column.

| Taxonomy item | Examples | **Primary storage / linking rule** |
|---|---|---|
| **Gameplay system** | movement, camera, combat, inventory, crafting, dialogue, AI, save/load, procedural generation, quests, economy | `code_blocks` + project link + engine compatibility |
| **Game feel component** | hitstop, camera shake, input buffering, coyote time, animation curves, VFX burst, audio feedback | code + tuning variables + sample scene/prefab |
| **UI component** | menus, HUD, tooltips, settings, accessibility widgets, dialogue UI, inventory UI | asset + code + UX notes |
| **Art asset** | sprite, tileset, 3D model, material, shader, VFX, font, icon, environment kit | preview, license, style tags, source project |
| **Audio asset** | music loop, stinger, ambience, UI sound, Foley, combat feedback, voice line | duration, loop points, license, mood tags |
| **Prototype** | playable experiment, mechanic spike, greybox scene, Roblox place, Godot scene, Unity scene | goal, result, known issues, linked inspirations |
| **Design note** | manual insight, decision record, pitch fragment, lesson from a game, postmortem note | source link, related project, confidence |
| **Reusable package** | Unity package, Godot addon, Roblox module folder, shared tooling | version, dependencies, docs, tests, license |
| **Research pack** | Approved dossier set for a game concept or market segment | games, claims, comparables, prototype recommendations |
| **Studio decision** | A canonical choice such as engine choice, mechanic rejection, market target, art direction | evidence, owner, date, rationale, future review date |

Mapping notes: *Gameplay system*, *Game feel component*, and the code half of *UI component* land in `code_blocks`; *Art asset*, *Audio asset*, and the asset half of *UI component* land in `assets`. *Prototype* links a scene/place to its inspirations (PR-006 edges). *Design note*, *Research pack*, and *Studio decision* are not produced by the file indexer — they are dossier/decision artifacts that the linking layer connects *to* indexed code/assets. The indexer's job ends at populating `assets` + `code_blocks` + `dependency_edges` + `capability_tags`; everything from *Design note* down is human/agent-authored (evidence before synthesis; humans approve canonical truth).

---

## 7. Linking (§9) — the indexer's outputs as inspiration endpoints

§9 Linking row: "Mechanic-to-code, style-to-assets, loop-to-project, missing capability detection, engine feasibility mapping." The indexer does **not** create these edges; it produces the internal endpoints (`code_blocks`, `assets`, projects) that PR-006's inspiration graph attaches external mechanics/styles/risks to. "Missing capability detection" is computed by querying for the absence of a `capability_tag` across a project's `code_blocks` — i.e., the library can report "no inventory system exists in any Godot project," which §23's opening question demands.

---

## 8. Index lifecycle, freshness, and incremental re-scan

Refreshability is a locked philosophy: mutable fields carry `last_checked_at` / `stale_after`. For indexed rows the analog is `last_indexed_at` (§9 field) + `stale_after`.

1. **Register** a project path (PR-001 intake "register project path"; §5 "Local project").
2. **Walk** (Rust): produce `file_manifest`, hashes, secret findings. Default `data_boundary='local_only'`.
3. **Diff**: compare each file's `content_hash` to the prior `index_run`. Unchanged → skip parse (hash-based mandate); changed/new → enqueue `parse_file`; deleted → mark its `assets`/`code_blocks` rows `stale_after = now()` and record removal.
4. **Parse** (Python): populate `assets` / `code_blocks` / `dependency_edges`, set `last_indexed_at = now()`.
5. **Summarize/embed** (Python via provider adapter, PR-008): only for files where `mayExpose(...)` permits given the project boundary and `upload_blocked`.
6. **Acceptance check**: re-hash a sampled manifest and assert zero mutation (PR-005 "No project file changes after scan"; §18 DoD "scans are read-only and useful").

Re-scan is triggered manually or on a schedule (pg-boss). It is always incremental via the hash diff.

---

## 9. Failure states and NA handling

Honoring NA-with-reason-code-beats-blanks and the §6 verifier focus ("did not convert missing access into false data"), the indexer never fabricates a field it cannot derive. Common states (from §23 risk columns and §6 "Godot/Unity local" failure rows):

| State | `na_reason` / handling |
|---|---|
| `.tscn` / YAML / Luau parse error | `na_reason='parse_error'`; file still recorded in `file_manifest` with hash. Row marked `partial`. |
| Unity `.meta` missing | `na_reason='meta_missing'`; asset indexed, GUID-based edges left `resolved=false`. |
| Binary `.res` / binary YAML / huge media | `is_binary=true`, `na_reason='binary'`; metadata only, no body parse. |
| Generated artifacts (`.import` outputs, Library) | excluded at walk layer; not indexed. |
| Engine version unavailable | `projects.engine_version=NULL`; `na_reason='engine_version_unknown'` on version-dependent summaries. |
| Secret found | `upload_blocked=true`; body never summarized; redacted finding stored (§5.4). |
| Unknown license | `license='unknown'`, `license_status='restricted'`, `na_reason='license_unknown'` (§5.5). |
| Roblox cloud/local mismatch | `na_reason='cloud_local_mismatch'`; reported, not asserted. |

---

## Open questions / TODO

1. **Embedding scope under `local_only`.** §12 wants semantic search over code/asset summaries, but `local_only` projects (the default) forbid sending anything to an external model. Confirm the local embedding path (local embedding model vs. summaries gated behind `summaries_allowed`). The spec does not specify a local embedding model.
2. **Roblox source of truth.** §9/§23 reference Rojo project files *and* "Cloud/Studio sync structures." For a Studio-only place (no Rojo, `.rbxl`/`.rbxlx`), the binary `.rbxl` is not text-parseable. TODO: decide whether to support `.rbxlx` (XML) parsing or require a Rojo/`rbxlx` export. Spec is ambiguous here.
3. **Secret-scanner rule set + entropy threshold.** Spec mandates detection but names no detectors or threshold (§5.4). Needs a concrete, versioned, eval-tested rule pack (§16 security tests).
4. **`preview_uri` generation for engine-specific assets.** §9/§23 want previews, but rendering a Godot `.tscn` or Unity prefab thumbnail headlessly is non-trivial and may require launching the engine (which conflicts with read-only/local-first minimalism). TODO: decide between cheap heuristic previews (sprite/texture files directly) vs. engine-assisted rendering. Spec lists `preview_uri`/`preview` but not how to generate it.
5. **"High-reuse modules" metric.** §23 dependency-graph row wants high-reuse modules surfaced; define the in-degree threshold and whether it is per-project or cross-project.
6. **Hash algorithm confirmation.** BLAKE3 is an implementation choice; if the project later wants dedup against `source_items.content_hash` (§11), confirm both use the same algorithm.
7. **Clearing workflow audit.** §15 audits "secret rotations"; define the exact UI/permission for moving `upload_blocked` → cleared and who may do it (RBAC, §15).
