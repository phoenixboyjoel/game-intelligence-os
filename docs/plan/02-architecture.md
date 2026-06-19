# Reference Architecture & Process Model

**Source:** Spec "Phoenix Feather Studios - Game Intelligence OS Complete Specification v1.1" §3 Reference Architecture (PDF p.5), §4 Component Specification (PDF p.6); supporting context from §2 Correctness Model (p.4), §5 Universal Ingestion Workflows (p.7), §6 Source Adapters (pp.8-9), §1.1 Product Requirements (p.3), §19.2 Job Queue/Budgets/Backpressure (pp.31-32), §16 Admin/Settings (RBAC, secrets, audit), and the Phase plan (Phase 0-6).
**Serves requirement IDs:** PR-001 (universal intake / immediate `source_item`), PR-004 (verifier queue), PR-005 (read-only asset/code indexing, no project mutation), PR-008 (provider abstraction — no agent depends on one SDK), PR-009 (revision history). Honors the architecture pillars on p.5: "modular, auditable, and worker-driven."

---

## 1. Purpose and scope

This document reproduces the spec's layered reference architecture and binds it to the **LOCKED stack**: a single **Tauri 2 desktop app** (Rust shell) hosting a **React 19 + TypeScript + Vite** frontend (Tailwind v4), a **TypeScript core service / orchestration layer**, a **Python worker fleet**, **PostgreSQL + pgvector**, **pg-boss** (Postgres-backed queue), a **local object store**, and an **OS-keychain secret manager**. It defines the eleven components of §4, the process/sidecar decomposition, the IPC vs in-process boundaries, Windows packaging/distribution, and a dev-environment outline.

The spec (p.5) leaves the frontend and backend choices open ("Next.js/React for web-first; **Tauri/React if local project indexing is a day-one requirement**"; "FastAPI/Python **or** Node/TypeScript"). PR-005 makes read-only local project indexing a MUST, so the Tauri/React branch is selected, and the backend is split: TypeScript for orchestration, Python for extraction/ML — exactly the trade the spec calls out ("Python is strong for extraction/ML workers; TypeScript is strong for full-stack speed").

---

## 2. The spec's layered reference architecture (reproduced verbatim in structure)

The spec (§3, p.5) defines five layers, top to bottom:

```
[Inbox / Evidence / Games / Dossiers / Market / Assets / Code / Verifier]   <- UI surfaces
                  |
                  v
             [API + RBAC + Audit]                                            <- canonical write path
                  |
        +---------+----------+
        v                    v
 [Job Orchestrator]     [Search/RAG]                                         <- long ops | retrieval
        |                    |
        v                    v
 [Workers: fetch, extract, resolve, research, synthesize, verify, index]     <- worker fleet
        |                    |
        v                    v
 [Postgres claims/entities/dossiers]   [Object store snapshots/media/raw]    <- data layer
 [Full text + vector indexes]          [Secret manager + policy engine]
```

Spec narrative (p.5), preserved as the layer contract:

| Layer | Spec responsibility (p.5) |
|---|---|
| **UI** | "captures sources and reviews outputs." The eight surfaces are Inbox, Evidence, Games, Dossiers, Market, Assets, Code, Verifier. |
| **API + RBAC + Audit** | "owns permissions and **canonical write paths**." All canonical truth changes pass here. |
| **Job Orchestrator** | "runs long operations with **retries and durable state**." |
| **Search / RAG** | retrieval lane parallel to the orchestrator; backed by full-text + vector indexes. |
| **Workers** | "handles fetch, extraction, entity resolution, research, market analysis, dossier composition, verification, and local indexing." |
| **Data layer** | "separates **canonical relational truth, raw object snapshots, search indexes, vectors, secrets, and audit logs**." |

The spec's recommended technology table (p.5) maps onto the LOCKED stack as follows (LOCKED choices override the spec's "options"; the spec's optionality is preserved as a future path).

| Spec layer (p.5) | Spec recommendation | LOCKED resolution | Rationale / deviation |
|---|---|---|---|
| Frontend | Next.js/React web-first; Tauri/React if local indexing is day-one | **Tauri 2 + React 19 + TS + Vite + Tailwind v4** | PR-005 makes local read-only indexing a day-one MUST → Tauri branch chosen. |
| Backend | FastAPI/Python **or** Node/TS | **Split**: TS core/orchestration + **Python worker fleet** | Spec sanctions both; we take both for their stated strengths. |
| Database | PostgreSQL | **PostgreSQL** | Direct. |
| JSON | JSONB for raw payloads, model outputs, dossier sections, source metadata [S36] | **JSONB** | Direct. |
| Search | Postgres full-text first; Meilisearch/Typesense/OpenSearch later [S37] | **Postgres FTS + pgvector hybrid first** | Matches spec's "start simple"; Meilisearch later. |
| Vector | pgvector in Postgres initially [S38] | **pgvector** | Direct. |
| Jobs | BullMQ (Redis) **or** Temporal (durable workflows) [S39][S40] | **pg-boss (Postgres-backed)** | Implementation choice (beyond spec): eliminates the Redis dependency for a single-user desktop app while preserving §19.2's durable jobs, priority lanes, retries+jittered backoff, scheduling, idempotency, dead-letter queue, cancellation tokens, and trace retention. Temporal/BullMQ noted as future scale-up. |
| Object storage | S3/R2/MinIO/local filesystem [snapshots, HTML, raw JSON, thumbnails, transcripts] | **Local filesystem under app data dir** | Spec lists local FS as a valid option; S3/R2 optional later for backup/sync. |
| Browser/article extraction | Playwright + Readability where allowed [S41][S42] | **Playwright + Mozilla Readability (policy-gated)** | Direct. |
| Providers | OpenAI Responses/Structured Outputs **and** Claude tool use behind adapters [S1]-[S7] | **Claude-first behind adapter; OpenAI second** | PR-008: no agent depends on one SDK. Provider independence is mandatory. |

---

## 3. Mapping the layers onto one desktop app (process model)

Although the spec is written as if for a multi-tier server deployment, the LOCKED architecture collapses the five layers into **one Tauri desktop application** composed of cooperating OS processes. Tauri's model is: a **Rust core process** (the "core") owns the OS window, the WebView, native APIs, and any **sidecar** child processes it spawns; the **WebView** renders the React frontend; **sidecars** are bundled native/interpreted executables the Rust core launches and supervises.

### 3.1 Process inventory

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Tauri Desktop App (single installed application)                          │
│                                                                            │
│  ┌────────────────────────┐         Tauri IPC          ┌────────────────┐  │
│  │  WebView (OS WebView2)  │  <----- invoke/event ----> │  Rust Core     │  │
│  │  React 19 + TS + Vite   │                            │  (tauri::App)  │  │
│  │  UI surfaces:           │                            │  - window/menu │  │
│  │   Inbox/Evidence/Games/ │                            │  - fs walker   │  │
│  │   Dossiers/Market/      │                            │  - hashing     │  │
│  │   Assets/Code/Verifier  │                            │  - keychain    │  │
│  └────────────────────────┘                            │  - secret scan │  │
│             ^                                           │  - sidecar mgr │  │
│             | local HTTP/WS (127.0.0.1, token-auth)     └───────┬────────┘  │
│             v                                                   │ spawn     │
│  ┌────────────────────────────────────────────┐                v           │
│  │  TS Core Service (sidecar: Node runtime)     │      ┌──────────────────┐ │
│  │  - API + RBAC + Audit (canonical writes)     │----> │ Python Worker    │ │
│  │  - Job Orchestrator (pg-boss producer)       │      │ Fleet (sidecar:  │ │
│  │  - Search/RAG query layer                    │<---- │ uv venv)         │ │
│  │  - Provider adapters (Claude/OpenAI/MCP)     │      │ pg-boss consumers│ │
│  └───────────────┬──────────────────────────────┘      │ extract/OCR/parse│ │
│                  │ SQL (pg wire, 127.0.0.1)             │ embed/agents     │ │
│                  v                                      └────────┬─────────┘ │
│  ┌──────────────────────────────────────────────────────────────┴────────┐ │
│  │  PostgreSQL + pgvector  (managed local instance / docker in dev)        │ │
│  │  canonical truth · pg-boss queue · FTS · vectors · audit log            │ │
│  └─────────────────────────────────────────────────────────────────────────┘
│                                                                            │
│  Local object store: %APPDATA%/PhoenixFeather/GameIntelOS/objects/...      │
│  Secrets: Windows Credential Manager (via Tauri keychain plugin)           │
└──────────────────────────────────────────────────────────────────────────┘
```

### 3.2 Component-to-process table

| # | Architecture element (spec layer) | Lives in (OS process) | Language/runtime | Spec / LOCKED anchor |
|---|---|---|---|---|
| 1 | **UI surfaces** (Inbox…Verifier) | WebView (WebView2 on Windows) | React 19 + TS + Vite, Tailwind v4 | §3 UI layer (p.5) |
| 2 | **Native file walker** (read-only project indexing) | Rust Core | Rust | PR-005; §5 Local project (p.7) |
| 3 | **Content hashing** (hash-based asset/code dedup) | Rust Core | Rust | §5 "compute hashes" (p.7) |
| 4 | **Secret manager** (keychain) | Rust Core → OS Credential Manager | Rust + native API | §3 data layer "secrets"; §16 secret manager |
| 5 | **Secret scanner** (redaction / leak guard) | Rust Core | Rust | §16 "secret scanner"; Risk: "Secrets leakage" |
| 6 | **API + RBAC + Audit** (canonical write path) | TS Core Service | TypeScript / Node | §3 "API owns permissions and canonical write paths" |
| 7 | **Job Orchestrator** (durable jobs, retries) | TS Core Service (producer) + Postgres (pg-boss) | TS + SQL | §3 orchestrator; §19.2 |
| 8 | **Search / RAG** (query/retrieval) | TS Core Service (query) + Postgres (FTS+pgvector) | TS + SQL | §3 Search/RAG; Search/Vector rows (p.5) |
| 9 | **Provider adapters** (Claude/OpenAI/MCP) | TS Core Service (orchestration); Python (in-worker calls) | TS + Python | PR-008; §6 adapters (pp.8-9) |
| 10 | **Worker fleet** (fetch/extract/resolve/research/synthesize/verify/index) | Python Worker Fleet (sidecar) | Python (uv) | §3 workers; §5/§6 |
| 11 | **Data layer** (relational truth, vectors, FTS, queue, audit) | PostgreSQL + pgvector | SQL | §3 data layer |
| — | **Raw object snapshots / media** | Local object store (filesystem) | — | §3 "Object store snapshots/media/raw"; Object storage row (p.5) |
| — | **Policy engine** (source/platform policy as code) | TS Core Service (policy module) + Python (adapter enforcement) | TS + Python | §3 "policy engine"; §6, §20 "treat adapter policy as code" |

> Note on counting: §4 of the spec lists **eleven components by name** (Inbox, Source Item Store, Entity Registry, Claim Store, Dossier Builder, Patch System, Asset Catalog, Code Catalog, Market Signal Store, Evaluation Harness, Admin). Those are the *domain* components and are enumerated in §5 below. The table above is the *infrastructure / process* decomposition of §3's layers. The two views are orthogonal: the eleven §4 components are implemented **across** these processes (e.g., the Claim Store is API+RBAC+Audit logic in the TS core writing to Postgres; the Asset/Code Catalogs are fed by the Rust walker + Python parsers and persisted via the TS core).

---

## 4. The eleven §4 components mapped to the process model

Reproduced from §4 (p.6) with the process that owns each. The spec's "Responsibility" column is preserved verbatim in substance; the right column is the LOCKED-stack placement.

| # | Component | Responsibility (§4, p.6) | Owning process(es) & persistence |
|---|---|---|---|
| 1 | **Inbox** | Creates `source_items` immediately from URLs, screenshots, notes, files, and local paths. **Never waits for research before preserving the input.** | UI surface (WebView) → TS Core API (`POST /sources`) writes `source_item` synchronously to Postgres before any job is enqueued (PR-001). |
| 2 | **Source Item Store** | Stores original URL/text, canonical URL, platform, status, timestamps, raw payload URI, snapshot URI, media URIs, hash, policy notes. | TS Core API → Postgres rows; URIs point into the local object store; hash computed by Rust core for files. |
| 3 | **Entity Registry** | Canonical games, studios, people, engines, mechanics, genres, projects, assets, code blocks with aliases and external IDs. | TS Core API → Postgres; entity resolution proposals come from Python workers as patches (PR-002). |
| 4 | **Claim Store** | Statements, normalized values, source links, confidence, verifier status, stale windows. | TS Core API → Postgres; every claim carries `confidence`, `sources`, `verifier_status`, `first_seen_at`, `last_verified_at`, `stale_after`, contradiction links (§2, p.4). |
| 5 | **Dossier Builder** | Composes versioned, structured dossiers from claims and evidence. | Python `synthesize` worker drafts → TS Core persists versioned dossier (PR-003, PR-009). A dossier is a *view over claims*, not the source of truth (§2). |
| 6 | **Patch System** | Agents propose changes as patches; approval creates canonical records. | Python workers emit patches → Postgres `patches` table → human approval via UI → TS Core applies canonical write + audit entry (PR-009; "agents propose, humans approve"). |
| 7 | **Asset Catalog** | Internal art/audio/scenes/prefabs/resources/shaders/plugins with previews, tags, license, dependencies. | Rust walker enumerates + hashes (read-only) → Python parsers summarize → TS Core persists (PR-005; no project file changes after scan). |
| 8 | **Code Catalog** | Reusable systems/scripts/modules with APIs, summaries, dependencies, tests, quality notes. | Same pipeline as Asset Catalog; Python parsers for GDScript/C#/Luau. |
| 9 | **Market Signal Store** | Mutable observations and derived signals with source, freshness, confidence. | Python `market` worker → TS Core persists; every signal has `last_checked_at`/`stale_after` (PR-007; refreshability mandate). |
| 10 | **Evaluation Harness** | Golden datasets, verifier tests, hallucination traps, schema tests, prompt regressions. | TS Core test harness + Python eval runners; trace retention per §19.2 enables prompt regressions. |
| 11 | **Admin** | Providers, secrets, policies, local paths, rate limits, RBAC, schedules, evals. | UI surface → TS Core; secrets routed to Rust keychain; schedules registered as pg-boss cron jobs. |

---

## 5. IPC vs in-process boundaries

Three distinct transports connect the processes. Choosing the right one per boundary is load-bearing for the security model (secrets never cross into the WebView; private files never leave the machine unless opt-in).

### 5.1 Boundary catalog

| Boundary | Transport | Direction | What crosses | Why this transport |
|---|---|---|---|---|
| WebView ↔ Rust Core | **Tauri IPC** (`invoke` commands + `emit`/`listen` events) | bidirectional | UI intents (pick folder, start scan), native results (file lists, hashes), progress events | Native, sandboxed; the WebView cannot touch the FS/keychain directly — only via explicit Rust commands. |
| WebView ↔ TS Core Service | **Local HTTP + WebSocket** on `127.0.0.1`, bearer-token authed | bidirectional | REST calls (create source, fetch dossier, approve patch), live job/verifier events over WS | The UI talks to the API like a normal client; loopback-only + token prevents other local processes from calling it. |
| Rust Core ↔ TS Core Service | **Sidecar stdio / local socket** | Rust spawns + supervises | startup handshake, DB connection string injection, keychain-fetched secrets, shutdown | Rust is the trust root; it injects secrets so they never live in the WebView or in env dumps. |
| TS Core ↔ Python Worker Fleet | **pg-boss (Postgres queue)** for jobs; **local HTTP** for synchronous adapter calls if needed | producer→consumer (jobs); request/response (sync) | job payloads (source_id, budget, idempotency key), results as patches/claims written back to DB | §19.2 mandates durable jobs with retries, priority lanes, DLQ — a DB-backed queue gives all of that with no Redis. |
| TS Core / Python ↔ Postgres | **PostgreSQL wire protocol** on `127.0.0.1` | bidirectional | canonical reads/writes, pg-boss queue ops, FTS/vector queries | Single source of relational truth + queue + search co-located. |
| Any process ↔ Object store | **Local filesystem** (path/URI) | read/write | snapshots, media, raw JSON, thumbnails, transcripts | URIs are stored in Postgres; payloads stay on disk to keep rows small (JSONB only for structured metadata per [S36]). |
| Rust Core ↔ OS Credential Manager | **Native keychain API** | read/write | provider/API keys, OAuth tokens | Secrets live in the OS vault; never in prompts, traces, logs, or client responses. |

### 5.2 In-process boundaries (no IPC)

| Within process | In-process modules | Shared via |
|---|---|---|
| **TS Core Service** | API + RBAC + Audit, Job Orchestrator (producer), Search/RAG query layer, provider-adapter orchestration, policy engine | direct function calls; shared zod schemas from `packages/shared` |
| **Python Worker Fleet** | fetch, extract, resolve, research, synthesize (dossier), market, verify, index, embeddings, OCR, engine parsers | in-process Python imports; queue-driven dispatch; shared JSON Schemas from `packages/shared` |
| **Rust Core** | window/menu, fs walker, hashing, keychain, secret scanner, sidecar supervisor | direct Rust calls |

### 5.3 Why workers consume from Postgres, not call the core directly

The spec's §19.2 requires durable job identity, idempotency keys, retry policy, priority lanes (manual / verifier-blocking / scheduled refresh / bulk import), jittered backoff on 429, caching by stable keys, a dead-letter queue, cancellation tokens, and trace retention. A **Postgres-backed queue (pg-boss)** satisfies every one of these in a single-user desktop context without standing up Redis:

| §19.2 concern | pg-boss mechanism | LOCKED note |
|---|---|---|
| Job identity + idempotency | job `id` + `singletonKey`/dedup key | Submitting the same URL finds the existing source unless a new snapshot is explicitly requested. |
| Priority lanes | separate named queues per lane | Manual user requests must not be blocked by a bulk import. |
| Retries + jittered backoff | `retryLimit` + `retryBackoff` + jitter | Adapters store per-provider/endpoint cooldowns; 429 → backoff. |
| Scheduling | pg-boss cron schedules | Scheduled refreshes for stale signals (refreshability mandate). |
| Dead-letter queue | failed-job retention with payload | Terminal failures retained with payload, adapter, error category, next action. |
| Cancellation tokens | cancel flag polled between steps | Jobs observe cancellation between expensive steps; no state corruption. |
| Trace retention | `traces` table keyed by job | Stores prompt version, schema version, source IDs, model, cost, output hash. |

---

## 6. Trust boundaries and the canonical write rule

The spec's strongest structural invariant (§3 + §2 + PR-008/PR-009) is that **canonical truth changes only through the API + RBAC + Audit layer, and only via approved patches.** This is enforced at the process level:

1. The **WebView never writes to Postgres directly.** It can only call the TS Core API (HTTP) or the Rust core (IPC).
2. **Python workers never write canonical records directly.** They write *proposals* — claims, candidate entities, dossier drafts — into staging/`patches` tables. Promotion to canonical requires a human approval that the TS Core records in the **audit log** (PR-009; "agents propose; humans approve").
3. **Secrets never enter the WebView or worker logs.** The Rust core reads them from the OS keychain and injects them into the TS core / Python adapters at process start; the secret scanner redacts them from traces (Risk register: "Secrets leakage").
4. **Local project data is read-only and opt-in to upload.** The Rust walker opens files read-only and hashes them; PR-005 acceptance is "no project file changes after scan." External upload of private local files is a §19.2 *human gate*.

---

## 7. Worker fleet decomposition (Python sidecar)

The spec's worker verbs (§3, p.5) map to discrete consumer types, each subscribing to one or more pg-boss queues. All implement the typed adapter-result contract from §6 (p.8): "metadata, raw payload pointers, candidate entities, candidate claims, policy notes, freshness recommendations, and error states. Adapters must fail safely and visibly."

| Worker | Spec verb | Inputs | Outputs (proposals) | Key §6/§5 constraints |
|---|---|---|---|---|
| `fetch` | fetch | source_item, adapter | raw payload URI, snapshot URI, policy notes | Official APIs only; Playwright+Readability only where policy allows; 429 → backoff. |
| `extract` | extract | raw payload | candidate claims, media refs, visible text | Unstructured/OCR for docs/screenshots; do not assume YouTube transcript access (NA_PERMISSION_REQUIRED). |
| `resolve` | entity resolution | candidate claims | candidate entities + aliases | Duplicate names merge or flag ambiguity (PR-002). |
| `research` | research | resolved entity | multi-source candidate claims | Budgeted + resumable (§19.2 budgets: max sources/tokens/calls/pages/wall-time/cost). |
| `synthesize` | dossier composition | claims + evidence | versioned dossier draft | NA-with-reason-code for unknowns; schema validation passes (PR-003). |
| `market` | market analysis | comparable entities | market signals | Source/freshness/confidence on every signal (PR-007). |
| `verify` | verification | dossier draft + claims | verifier report | Adversarial: did the adapter convert missing access into false data, overstate metrics, or omit policy notes? (§6 verifier focus, PR-004). |
| `index` | local indexing | walker output (paths+hashes) | asset/code catalog entries | Read-only, hash-based; engine parsers for Godot/Unity/Roblox (PR-005). |

The **state machine** these workers advance is §5's universal intake machine (p.7): `submitted → normalized → fetch_queued → fetched|fetch_failed|permission_required|blocked_by_policy|rate_limited → extraction_queued → extracted|partial_extraction|extraction_failed → entity_resolution_queued → resolved|ambiguous|unresolved → research_queued → research_complete|research_partial|research_failed → dossier_draft_created → verifier_queued → ready_for_review|needs_review|rejected → human_approved|human_rejected|archived`. Each transition is a pg-boss job; downstream failures become *visible states*, not lost work.

---

## 8. Monorepo to process mapping

The LOCKED monorepo (pnpm workspaces + a uv-managed Python project) maps cleanly onto the processes above:

| Workspace package | Produces | Runs as (process) |
|---|---|---|
| `apps/desktop` (`src-tauri/` Rust + `src/` React) | the installed app | Rust Core + WebView |
| `packages/core` (TS domain logic, API/orchestration, provider adapters) | TS Core Service bundle | Node sidecar |
| `packages/shared` (zod schemas + JSON Schemas) | `source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report` contracts | imported by TS (zod) **and** Python (JSON Schema) — the cross-language contract |
| `packages/db` (SQL migrations, schema, seed) | Postgres schema incl. pgvector + pg-boss + audit | applied against Postgres |
| `services/workers` (Python: queue consumers, adapters, parsers, agents) | Python Worker Fleet bundle | Python sidecar (uv venv / packaged interpreter) |

`packages/shared` is the linchpin of PR-008 and PR-003: the same schemas validate adapter results in Python and bind structured outputs / RBAC writes in TypeScript, so "no agent directly depends on one SDK" and "schema validation passes" hold across the language boundary.

---

## 9. Windows packaging & distribution

Target Windows first (the developer's machine), cross-platform capable.

### 9.1 What ships in the installer

| Artifact | Bundling approach | Notes |
|---|---|---|
| Rust Core + WebView app | Tauri build → **MSI** (WiX) and/or **NSIS** `.exe` installer | WebView2 runtime is evergreen on Win 11; declare it as a bootstrapper dependency so older machines auto-install it. |
| React frontend | Vite build → static assets embedded in the Tauri binary | served by the WebView from the bundle. |
| TS Core Service | bundled Node runtime **or** compiled single-file binary (e.g. via Node SEA / pkg-style) shipped as a **Tauri sidecar** (`externalBin`) | declared with the platform triple suffix (`-x86_64-pc-windows-msvc`) per Tauri sidecar convention. |
| Python Worker Fleet | packaged interpreter (PyInstaller/PyOxidizer or a pinned embedded CPython + uv-resolved wheels) as a **Tauri sidecar** | heavy native deps (Unstructured, OCR, embeddings) pinned at build time. |
| PostgreSQL + pgvector | **bundled/managed local instance** | Implementation choice (beyond spec): ship a versioned local Postgres (with the pgvector extension) initialized into the app data dir on first run; in dev this is docker-compose (see §10). |
| Playwright browser | downloaded on first run into app data, or bundled | policy-gated; only used where source policy allows. |
| Local object store | created under `%APPDATA%/PhoenixFeather/GameIntelOS/objects/` on first run | snapshots/media/raw/thumbnails/transcripts. |

### 9.2 First-run lifecycle

1. Rust core resolves the app data dir, ensures `objects/` and the Postgres data dir exist.
2. Rust core starts the bundled Postgres, runs `packages/db` migrations (idempotent), enables `pgvector` and `pg-boss` schemas.
3. Rust core reads provider keys from the **OS Credential Manager** (empty on first run → Admin prompts the user to add them).
4. Rust core spawns the **TS Core sidecar**, injecting the DB connection string + a freshly generated loopback bearer token; the TS core binds the local HTTP/WS server on `127.0.0.1`.
5. Rust core spawns the **Python Worker sidecar**, which connects to Postgres and begins consuming pg-boss queues.
6. WebView loads, handshakes with the TS core over loopback HTTP using the injected token.
7. On window close / quit, Rust core sends cancellation + graceful-shutdown signals to both sidecars and stops Postgres.

### 9.3 Updates & signing

- **Tauri updater** for the shell + embedded frontend (signed update artifacts).
- Sidecar binaries and the Postgres bundle version-pinned and replaced atomically by the updater; DB migrations run forward-only on launch.
- Code signing: sign the MSI/NSIS and the updater artifacts (Authenticode) to avoid SmartScreen friction. *(Implementation choice beyond spec — the spec does not prescribe signing.)*

---

## 10. Dev-environment outline (docker-compose)

For development, Postgres runs in Docker (the bundled instance is a distribution concern). The TS core and Python workers run from source with hot reload; the Tauri app runs via `tauri dev` (Vite dev server in the WebView).

```yaml
# docker-compose.dev.yml  — dev only; production ships a bundled local Postgres
services:
  postgres:
    image: pgvector/pgvector:pg16          # Postgres 16 + pgvector preinstalled
    environment:
      POSTGRES_USER: gameintel
      POSTGRES_PASSWORD: gameintel_dev      # dev only; prod uses keychain-managed creds
      POSTGRES_DB: gameintel
    ports:
      - "127.0.0.1:5432:5432"               # loopback-only, never 0.0.0.0
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U gameintel -d gameintel"]
      interval: 5s
      timeout: 3s
      retries: 10

  # Optional, Phase 5+: full-text upgrade path the spec defers ([S37]).
  # meilisearch:
  #   image: getmeili/meilisearch:v1
  #   ports: ["127.0.0.1:7700:7700"]
  #   profiles: ["search-upgrade"]

volumes:
  pgdata:
```

Local dev loop (outside compose):

```bash
# 1. infra
docker compose -f docker-compose.dev.yml up -d
pnpm --filter @gameintel/db migrate        # apply migrations, enable pgvector + pg-boss

# 2. python workers (uv-managed venv)
uv sync                                      # services/workers
uv run -- python -m gameintel_workers.main  # connects to 127.0.0.1:5432, consumes pg-boss

# 3. ts core service (sidecar in prod; standalone in dev)
pnpm --filter @gameintel/core dev            # binds 127.0.0.1 HTTP/WS

# 4. tauri shell + react frontend (Vite HMR inside WebView)
pnpm --filter @gameintel/desktop tauri dev
```

Dev/prod parity notes:
- **Same Postgres major + pgvector version** in compose and in the bundled distribution to keep migrations identical.
- **Secrets**: in dev, provider keys may come from a `.env` consumed only by the TS core/Python (never committed); in prod they come exclusively from the OS keychain. The secret scanner runs in both.
- **Loopback-only everywhere**: dev Postgres and the TS core HTTP server bind `127.0.0.1`, matching the desktop process model.

---

## 11. Cross-cutting concerns realized by this architecture

| Spec mandate | Where realized |
|---|---|
| Evidence before synthesis | `source_item` written synchronously by Inbox (PR-001) before any synthesize job; dossier is a view over claims, not truth. |
| NA-with-reason-code beats blanks | enforced in `packages/shared` schemas; `synthesize`/`verify` workers emit NA codes; verify worker blocks blanks. |
| Facts vs interpretations vs predictions vs internal claims | claim `type` field (§2 p.4) carried through every layer. |
| Agents propose; humans approve | Patch System (component 6); canonical writes gated by TS Core API + audit. |
| Refreshability (`last_checked_at` + `stale_after`) | claim/signal schema; scheduled-refresh pg-boss cron lane (§19.2). |
| Adversarial verifier rewarded for blocking false confidence | `verify` worker → verifier queue → review UI (PR-004); §6 verifier focus. |
| Official APIs only; no scraping against terms; no paywall bypass | adapter policy engine + per-adapter policy-as-code (§6, §20); `blocked_by_policy` state. |
| Private studio data read-only & opt-in | Rust read-only walker (PR-005); external upload is a §19.2 human gate. |
| Provider independence (PR-008) | provider adapters in `packages/core`; shared schemas; no worker imports a single vendor SDK directly. |

---

## Open questions / TODO

- **TS Core sidecar runtime form.** Choose between a bundled Node runtime vs a single-file compiled binary (Node SEA) for the sidecar — affects installer size and update granularity. Spec is silent; decide in the packaging spec.
- **Bundled Postgres mechanism.** The spec lists only options ("PostgreSQL"); it does not say *how* to ship a local instance. Decide between an embedded/portable Postgres binary vs a first-run installer step vs a managed service wrapper. Validate the pgvector extension is loadable in the chosen distribution form on Windows.
- **Spec ambiguity — frontend/backend optionality.** §3 (p.5) explicitly leaves frontend (Next.js vs Tauri) and backend (FastAPI vs Node) open. We resolved both via the LOCKED decisions (Tauri because PR-005 makes local indexing day-one; split TS/Python backend). Confirm no later section assumes a web-server deployment that conflicts with the single-desktop-process model.
- **Spec ambiguity — Jobs row.** §3 recommends BullMQ **or** Temporal; pg-boss is a LOCKED substitution. Confirm §19.2's full feature set (priority lanes, DLQ, cancellation, trace retention, scheduling) is achievable on pg-boss in practice and document any gaps (e.g., complex multi-step durable workflows) as a Temporal upgrade trigger.
- **Search/RAG process placement.** The spec draws Search/RAG as a peer of the Job Orchestrator. We placed the *query* side in the TS core and the *index-building* side in Python workers. Confirm embedding generation (Python) vs query-time vector search (TS via SQL) split is the right seam, and define who owns reranking.
- **Policy engine ownership.** §3 shows "policy engine" beside the secret manager in the data layer, but policy is enforced both at orchestration (TS) and at adapter-execution (Python) time. Decide whether policy rules are a single shared `packages/shared` artifact (preferred) or duplicated, to avoid drift.
- **Loopback auth token rotation.** The local HTTP/WS bearer token is generated at startup; define its lifetime, storage (in-memory only?), and whether it rotates on sidecar restart.
- **Multi-window / multi-instance.** The process model assumes one app instance. Decide whether a second launched instance attaches to the running core or is blocked (single-instance lock), given the single bundled Postgres.
