# Architecture Decision Records (ADR Log)

**Source:** Spec "Phoenix Feather Studios - Game Intelligence OS Complete Specification v1.1" — §3 Reference Architecture and its technology-recommendation table (PDF p.5), §4 Component Specification (p.6); supporting context from §2 Correctness Model (p.4), §6 Source Adapters & Platform Constraints — Generic web/article adapter (p.10), §11 Data Model & Storage Architecture (pp.19-20), §12 Search/Retrieval/RAG (p.21), §15 Security/Privacy/Terms (p.26), §17 Implementation Roadmap (p.28), §19.2 Job Queue/Budgets/Backpressure (pp.31-32), §20 Adapter Field Maps & Compliance Checklists (p.33), §23 Engine Indexers (pp.40-41); Bibliography S36 (Postgres JSON), S37 (Postgres FTS), S38 (pgvector), S39 (Temporal), S40 (BullMQ), S41 (Playwright), S42 (Readability), S43 (Unstructured), S1-S7 (provider APIs).
**Serves requirement IDs:** PR-001 (universal intake), PR-002 (entity catalog), PR-003 (dossier generation), PR-004 (verifier queue), PR-005 (read-only asset/code indexing), PR-007 (market radar), PR-008 (provider abstraction — *no agent depends on one SDK*), PR-009 (revision history). Honors the p.5 architecture pillar: "modular, auditable, and worker-driven."

This document is the **decision record** counterpart to [`02-architecture.md`](./02-architecture.md). Doc 02 describes *how the chosen stack is wired into one desktop app* (process model, IPC seams, packaging). This doc records *why each locked choice was made*, the alternatives weighed, and the consequences accepted — so a future reviewer can reopen any decision with full context rather than re-deriving it. Each ADR is grounded in the spec's p.5 fork table; where a decision goes beyond what the spec states, it is explicitly labelled **Implementation choice (beyond spec)**.

---

## How to read this log

| Field | Meaning |
|---|---|
| **Status** | `Accepted` = locked for the project. `Superseded by ADR-NNN` would mark a future reversal. |
| **Context** | The forces at play: what the spec says, what the developer's situation demands, what constraints bind us. |
| **Decision** | The single sentence of record. |
| **Consequences** | What becomes true (good and bad) once the decision is taken. |
| **Alternatives considered** | Options the spec or industry offered, and why they lost. |
| **How it honors the spec** | The exact spec text / PR-ID / section the decision satisfies, and any deviation made explicit. |

The spec's p.5 recommendation table is the **fork map**. Most rows offer options ("A or B", "X first, Y later"); these ADRs resolve each fork once and consistently.

| Spec p.5 row | Spec recommendation (verbatim sense) | Resolved by |
|---|---|---|
| Frontend | "Next.js/React for web-first; **Tauri/React if local project indexing is a day-one requirement**." | ADR-0001 |
| Backend | "FastAPI/Python **or** Node/TypeScript. Python is strong for extraction/ML workers; TypeScript is strong for full-stack speed." | ADR-0002 |
| Jobs | "BullMQ for straightforward Redis queues **or** Temporal for durable long-running workflows [S39],[S40]." | ADR-0003 |
| Database / JSON / Vector | "PostgreSQL"; "JSONB … [S36]"; "pgvector in Postgres initially [S38]." | ADR-0004 |
| Providers | "OpenAI Responses/Structured Outputs **and** Claude tool use behind adapters [S1]-[S7]." | ADR-0005 |
| Object storage | "S3/R2/MinIO/local filesystem …" | ADR-0006 |
| Search | "Postgres full text first; optional Meilisearch/Typesense/OpenSearch later [S37]." | ADR-0007 |
| Browser/article extraction | "Playwright and Readability where allowed by policy [S41],[S42]." | ADR-0009 |
| (repo layout — not a p.5 row) | derived from the split backend + shared-schema mandate (PR-008, PR-003) | ADR-0008 |

---

## ADR-0001 — Tauri 2 desktop app over a Next.js web app

**Status:** Accepted

### Context
The spec's p.5 frontend row is an explicit fork: *"Next.js/React for web-first; Tauri/React if local project indexing is a day-one requirement."* The deciding force is **PR-005** (priority **MUST**): "Index Godot, Unity, Roblox projects read-only" with acceptance "No project file changes after scan." The spec's §5 "Local project" workflow (p.7) requires "Detect engine, run read-only parser, compute hashes, summarize assets/code, respect privacy boundary"; §23 (pp.40-41) details read-only, *local-first* indexers that must respect secrets and unreleased work. A browser sandbox cannot walk an arbitrary local filesystem, compute content hashes over thousands of project files, or run a secret scanner against on-disk config — at least not without a separate native helper that would reintroduce the very desktop runtime Tauri provides natively. The product is also single-user (the developer's own machine) and handles **private, unreleased studio code/assets** that §15 (p.26) says must be local-only by default and opt-in to upload — a posture that argues against shipping that data to a hosted web tier at all.

### Decision
Build the product as a **Tauri 2 desktop application** (Rust core process) hosting a **React 19 + TypeScript + Vite** frontend styled with **Tailwind v4**, targeting **Windows first**, cross-platform capable. Native, **read-only** local file access for engine indexing is a first-class capability of the Rust core, not a bolt-on.

### Consequences
- **Positive:** Day-one local indexing (PR-005) is satisfied by the Rust core's native FS walker + hashing + secret scanner; private data never has to leave the machine (§15). No server hosting, no auth-at-scale, no multi-tenant isolation to build for a single user. The OS keychain becomes the natural secret store (§15 "secret manager").
- **Negative / accepted cost:** We own native packaging, code signing, and an updater (see `02-architecture.md` §9); WebView2 quirks on Windows; and a more complex multi-process runtime than a single Next.js deployment. No "open a URL and it just works" access from another device (mitigated: a hosted companion is a future path, not a v1 need).
- **Forecloses:** A purely web-hosted deployment for v1. If a multi-user/hosted mode is ever required, it becomes a *second* delivery target behind the same `packages/core`, not a rewrite — because business logic lives in the provider-agnostic TS core (ADR-0002, ADR-0005), not in the shell.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Next.js web app (the spec's "web-first" branch)** | Cannot do day-one read-only local project indexing (PR-005) without a separate native agent; would push private studio files toward a hosted tier, conflicting with §15 local-only defaults. |
| **Electron desktop app** | Heavier runtime, larger installer, JS-only main process — no first-class Rust for the read-only walker/hashing/secret-scanner the spec emphasizes (§23). Tauri gives a Rust trust root for native file + keychain access. |
| **Next.js web app + a small local "indexer agent" daemon** | Reintroduces a native process *and* a hosting tier — strictly more moving parts than Tauri, with a worse private-data story. |

### How it honors the spec
Takes the spec's *own* conditional ("Tauri/React **if** local project indexing is a day-one requirement", p.5) and resolves it via PR-005's MUST. Directly serves PR-005 (read-only indexing), §5 local-project workflow (p.7), §23 local-first indexers, and §15's local-only/opt-in private-data posture. **Spec ambiguity:** §3 explicitly leaves this fork open; we close it. No later spec section assumes a server deployment that conflicts (see ADR-0008 open question for the cross-check). Cross-ref: process realization in [`02-architecture.md`](./02-architecture.md) §3.

---

## ADR-0002 — Polyglot split: TypeScript app/orchestration + Python worker fleet + Rust file-walker

**Status:** Accepted

### Context
The spec's p.5 backend row offers *"FastAPI/Python **or** Node/TypeScript"* and then states the trade explicitly: *"Python is strong for extraction/ML workers; TypeScript is strong for full-stack speed."* The workload is genuinely two-natured. The **orchestration / canonical-write / RBAC / audit** path (§3 "API owns permissions and canonical write paths", p.5) and the React UI want one language for full-stack velocity and shared schemas. The **heavy ingestion/ML** path wants Python: Unstructured for document extraction and OCR (S43), engine-file parsing (Godot `.tscn`/`.gd`/`.tres`; Unity YAML/`.meta`/`asmdef`; Roblox Luau/Rojo — §6 pp.10-11, §23 pp.40-41), embeddings, and analysis agents. Separately, the **native, read-only file walker, content hashing, OS-keychain access, and secret scanner** (§15, §23) want a systems language with a real trust boundary — which is the Rust core Tauri already mandates (ADR-0001).

### Decision
Adopt a **three-language split**: **TypeScript** for the React UI + the core service/orchestration layer + provider-adapter orchestration + zod schemas; a **Python worker fleet** for document extraction (Unstructured), OCR, engine-file parsing, embeddings, and ML-leaning analysis agents; **Rust** (the Tauri core) for the native read-only file walker, content hashing, OS-keychain secret storage, and the secret scanner. Workers are decoupled from the core via the durable queue (ADR-0003), and the cross-language contract is the shared schema package (ADR-0008).

### Consequences
- **Positive:** Each layer uses the language the spec itself credits for that job (p.5). Python gets the mature extraction/ML ecosystem (Unstructured, OCR, embeddings, engine parsers); TS gets full-stack speed and one schema language across UI + API; Rust gives a hard trust boundary for secrets and read-only FS access (§15). The split maps 1:1 onto the process model in `02-architecture.md` §3.
- **Negative / accepted cost:** Three toolchains to build, package, and version (pnpm + uv + cargo); a **cross-language schema-drift risk** that ADR-0008 must neutralize; cross-process serialization overhead at the TS↔Python seam.
- **Forecloses:** A single-language backend (pure FastAPI *or* pure Node). We accept more build complexity to get best-fit-per-layer.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Pure Python (FastAPI) backend** | Loses TS full-stack speed and a single UI+API schema language; Node/TS is the better fit for the orchestration/RBAC/audit web layer the developer is most productive in. |
| **Pure Node/TS backend (TS does extraction/ML too)** | Fights the ecosystem for Unstructured/OCR/embeddings/engine-parsing — exactly the "Python is strong for extraction/ML" half of the p.5 trade. Engine YAML/`.tscn`/Luau parsing is far better served in Python. |
| **Two languages (TS + Python), file-walking in Node/TS instead of Rust** | Tauri already mandates a Rust core (ADR-0001). Doing the read-only walk/hash/keychain/secret-scan in Rust gives a stronger trust root for §15 than a Node process; not using it would waste the mandated runtime. |

### How it honors the spec
Implements the p.5 backend trade-off *as stated*, taking **both** strengths rather than choosing one. Serves PR-005 (Rust read-only walker/hashing), §15 (Rust keychain + secret scanner), the §6/§23 engine parsers (Python), and PR-008 by keeping provider logic in the TS core behind adapters (ADR-0005). **Deviation note:** the spec frames backend as one-or-the-other; splitting it is an **Implementation choice (beyond spec)** that the spec's own strength-attribution sanctions. Cross-ref: worker decomposition in [`02-architecture.md`](./02-architecture.md) §7; engine indexers in the asset/code-library deep-dive.

---

## ADR-0003 — pg-boss (Postgres-backed queue) over BullMQ/Redis or Temporal

**Status:** Accepted

### Context
The spec's p.5 Jobs row is a fork: *"BullMQ for straightforward Redis queues **or** Temporal for durable long-running workflows [S39],[S40]."* §19.2 (pp.31-32) is the binding requirements list, and it is demanding: durable **job identity + idempotency keys + retry policy**; **priority lanes** ("Manual user requests, verifier-blocking fetches, scheduled refreshes, and bulk imports use separate queues … A huge scheduled refresh must not block a user-pasted link"); **budgets** (max sources/tokens/calls/pages/wall-time/cost); **rate limits** with "jittered backoff" on 429; **caching by stable keys**; **idempotency** ("Submitting the same URL should find the existing source"); a **dead-letter queue** ("Terminal failures are retained with payload, adapter, error category, and next action"); **human gates**; **trace retention** (prompt version, schema version, source IDs, model, cost, output hash); and **cancellation tokens** observed between expensive steps. Critically, the product is a **single-user desktop app** (ADR-0001). BullMQ (S40) requires Redis; Temporal (S39) requires a server cluster. Both add an always-on dependency to install, bundle, supervise, and update on the developer's machine — for a workload that already mandates PostgreSQL (ADR-0004).

### Decision
Use **pg-boss** (a PostgreSQL-backed job queue) as the orchestrator. This **eliminates the Redis dependency** while preserving every §19.2 capability. Temporal/BullMQ are recorded only as a **future scale-up path** if the product ever needs cross-machine durable workflows.

### Consequences
- **Positive:** **One datastore for everything** — canonical truth, the queue, FTS, vectors, and audit all live in the same Postgres (ADR-0004), so jobs and the data they mutate share one transactional backend; "submitting the same URL finds the existing source" idempotency can be enforced with DB-level dedup keys. No Redis, no Temporal cluster to bundle into a desktop installer. Trace/DLQ rows are just tables, queryable with the rest of the audit log.
- **Negative / accepted cost:** pg-boss is *not* a workflow engine — it does jobs with retries/scheduling/priority, but it does **not** give Temporal's first-class multi-step, crash-safe, signal-driven *workflow* orchestration. Complex resumable research runs must be modeled as a **chain of idempotent jobs that advance the §5 state machine**, with state persisted in our own tables, rather than as a single durable workflow object. Postgres-as-queue also has a throughput ceiling far below Redis — irrelevant at single-user scale, relevant if we ever fan out.
- **Cross-language hand-off (consequence of ADR-0002's Python fleet).** pg-boss is **TS-only**, but ADR-0002 mandates a **Python** worker fleet as the queue *consumers*; the fleet cannot import pg-boss. pg-boss therefore stays **TS-internal** (the TS core enqueues/schedules/retries through it), and the TS↔Python seam is a single **application-owned `worker_jobs` dispatch table** in the same Postgres: the TS core writes a row, and the Python fleet claims it with `SELECT … FOR UPDATE SKIP LOCKED`. This is the standard safe-concurrent-claim pattern over an *app* table — **not** a re-implementation of pg-boss's durable-queue engine. The durable scheduling, retry/backoff policy, idempotency-key discipline, and DLQ routing remain pg-boss's job on the TS side; Python only flips `worker_jobs.status` and records attempt/result/error on rows it has claimed. The thin `job_links` mirror (doc §11) separately ties a pg-boss job to its source/entity/dossier relation for the §13 trace/queue UIs. (Realized in `packages/db/migrations/0007_ops.sql`, `packages/core/src/queue/dispatch.ts`, `services/workers/src/gios_workers/queue.py`.) **Implementation choice (beyond spec):** the spec assumed one runtime and names no cross-language hand-off table; this seam is the minimum needed to keep ADR-0002's split workable.
- **Forecloses (for v1):** Redis and Temporal as runtime dependencies.

### §19.2 concern → pg-boss mechanism (one row per spec concern)
The §19.2 table (pp.31-32) enumerates **ten** concerns. The rows below reproduce all ten verbatim (in spec order) and map each to its pg-boss mechanism. "Rate limits" carries the spec's *jittered backoff* requirement.

| §19.2 concern | pg-boss mechanism | Note |
|---|---|---|
| Job identity | durable job `id` + persisted source/entity/dossier relation + retry policy | every job is inspectable; failures are traceable to their relation. |
| Priority lanes | separate **named queues** per lane (manual / verifier-blocking / scheduled-refresh / bulk-import) | "a huge scheduled refresh must not block a user-pasted link." |
| Budgets | enforced in worker logic, persisted per-run | max sources/tokens/calls/pages/wall-time/cost; runs bounded and resumable. |
| Rate limits | `retryLimit` + `retryBackoff` + **jitter** on 429 | adapters store per-provider/per-endpoint cooldowns; protects accounts + terms. |
| Caching | cache/stable-key dedup table keyed by stable keys | raw fetches, API payloads, normalized metadata, embeddings, model drafts cached → cost down, research reproducible. |
| Idempotency | job `singletonKey` / dedup key | "submitting the same URL finds the existing source unless a new snapshot is explicitly requested." |
| Dead-letter queue | failed-job retention with payload | payload + adapter + error category + next action retained. |
| Human gates | human-confirmation step gating risky / high-cost / private-upload jobs before they run | "trust beats automation speed" (external private-file uploads, high-cost runs, policy-sensitive actions). |
| Trace retention | `traces` table keyed by job | prompt version, schema version, source IDs, model, cost, output hash. |
| Cancellation | cancellation flag polled between expensive steps | user stops runaway research with no state corruption. |

> **Derived mechanism (not a §19.2 row):** pg-boss **cron** schedules drive the **scheduled-refreshes priority lane** — i.e. scheduling is *how* the "scheduled refreshes" lane (a Priority-lanes item) is triggered for the refreshability mandate (`stale_after`), not a separate §19.2 concern.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **BullMQ + Redis (spec option, S40)** | Adds a second always-on datastore (Redis) to install/bundle/supervise on a single-user desktop — pure overhead when Postgres is already mandatory and pg-boss meets every §19.2 need. |
| **Temporal (spec option, S39)** | A server cluster is wildly disproportionate for one developer's machine; correct only if/when we need cross-machine, multi-step durable workflows. Kept as the documented scale-up trigger. |
| **Hand-rolled durable queue (a full `SELECT … FOR UPDATE SKIP LOCKED` queue that owns retries/backoff/scheduling/DLQ/idempotency)** | Rejected: reinventing what pg-boss already provides and battle-tests; higher bug surface for no benefit. **Scope clarification (not rejected):** using `SKIP LOCKED` merely to *claim rows* from the application-owned `worker_jobs` **hand-off** table across the TS↔Python boundary (see the cross-language consequence above) is **in-scope** — it is not a queue engine, it is how the non-TS consumer pulls work pg-boss has already durably scheduled/retried on the TS side. |

### How it honors the spec
Resolves the p.5 Jobs fork and maps **each** of the ten §19.2 concerns to a pg-boss mechanism (table above) — job identity, priority lanes, budgets, rate limits (with jittered backoff), caching, idempotency, dead-letter queue, human gates, trace retention, and cancellation tokens. **Deviation note:** pg-boss is **not** one of the two p.5 options; substituting it is an **Implementation choice (beyond spec)**, justified by the single-user desktop context and made explicit here. The Temporal/BullMQ scale-up path is preserved so the deviation is reversible. Cross-ref: queue-vs-direct-call rationale in [`02-architecture.md`](./02-architecture.md) §5.3; observability/trace requirements in [`14-testing-eval-observability.md`](./14-testing-eval-observability.md).

---

## ADR-0004 — PostgreSQL + pgvector as the single datastore

**Status:** Accepted

### Context
The spec is unusually decisive here. p.5 names **PostgreSQL** for "sources, entities, claims, dossiers, assets, code, projects, jobs, approvals"; **JSONB** for "raw payloads, model outputs, dossier sections, and source metadata [S36]"; and **pgvector in Postgres initially for semantic retrieval [S38]." §11 (pp.19-20) provides representative DDL for `source_items`, `entities`, `claims`, `claim_sources`, `game_dossiers`, `assets`, and `code_blocks` — all relational Postgres with JSONB columns. §12 (p.21) requires exact, full-text, **and** semantic search plus graph traversal. The correctness model (§2, p.4) demands every claim carry `confidence`, `verifier_status`, `first_seen_at`, `last_verified_at`, `stale_after`, and contradiction links — relational integrity territory. ADR-0003 further wants the **job queue** in the same database.

### Decision
Use **PostgreSQL + the pgvector extension** as the **single datastore** for canonical relational truth, JSONB payloads, full-text indexes, vector embeddings, the pg-boss queue, and the audit log. In dev, run it via docker-compose (`pgvector/pgvector:pg16`); for distribution, ship a **bundled/managed local instance** initialized into the app data dir on first run.

### Consequences
- **Positive:** One backend means **one transactional boundary** across truth + queue + search + audit — patches, the jobs that produce them, and the audit entries that approve them commit together. JSONB (S36) holds adapter raw payloads and dossier sections without a second document store; pgvector (S38) gives semantic retrieval without a separate vector DB; FTS (S37, ADR-0007) gives lexical search in the same engine. Backups are a single `pg_dump`. The §11 DDL drops in directly.
- **Negative / accepted cost:** We must **bundle/manage a local Postgres** on Windows (an **Implementation choice beyond spec** — the spec says "PostgreSQL" but not *how to ship it*; see open question). pgvector's ANN indexes (HNSW/IVFFlat per S38) are good but not a specialized vector engine; acceptable at single-studio corpus size. Postgres-as-queue shares the throughput ceiling noted in ADR-0003.
- **Forecloses (for v1):** A polyglot persistence stack (separate document store / vector DB / queue store). S3/R2 remains the *object* path (ADR-0006), not a structured-data path.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Postgres for relational + a dedicated vector DB (Pinecone/Qdrant/Weaviate)** | Adds a second datastore and network hop; the spec explicitly says "pgvector in Postgres **initially**" (p.5, S38). Premature for one studio's corpus. |
| **SQLite (lighter desktop embed)** | No pgvector, weaker FTS/JSONB, and the spec's §11 DDL + §12 hybrid search target Postgres. Would force a rewrite to scale or to match the spec. |
| **A document DB (Mongo) for JSONB-heavy payloads** | Sacrifices the relational integrity the claim/source/dossier/approval model (§2, §11) depends on; JSONB in Postgres gives the document flexibility without losing joins/constraints. |

### How it honors the spec
Adopts the p.5 Database/JSON/Vector rows **verbatim** (PostgreSQL; JSONB [S36]; pgvector [S38]) and implements the §11 DDL directly; supports §12's exact/full-text/semantic/graph retrieval modes from one engine. Co-locating the pg-boss queue (ADR-0003) and audit log is the **Implementation choice (beyond spec)** that makes the single-datastore stance pay off. Cross-ref: full schema in the data-model & storage deep-dive (spec §11); search modes in the search/RAG deep-dive (spec §12); dev/prod Postgres parity in [`02-architecture.md`](./02-architecture.md) §9-§10.

---

## ADR-0005 — Claude-first behind a mandatory provider adapter (OpenAI second)

**Status:** Accepted

### Context
**PR-008** (priority **MUST**) is unambiguous: "LLM tasks route through provider adapters," acceptance "**No agent directly depends on one SDK**." The p.5 Providers row says "OpenAI Responses/Structured Outputs **and** Claude tool use behind adapters [S1]-[S7]," and §6 (pp.8-9) specifies *both* an OpenAI provider adapter and a Claude provider adapter plus an MCP internal-tools adapter, each returning the same typed internal result and subject to the same verifier focus ("did not convert missing access into false data"). §7 (p.12) reinforces it: "provider-specific features such as OpenAI Structured Outputs or Claude tool-use loops **must be normalized behind internal schemas**." The developer is **Claude/MCP-native** (uses Claude and MCP tooling daily), which makes Claude the natural primary — but the spec forbids letting that preference leak into agent code.

### Decision
Make **Claude the first/primary provider** behind the mandatory provider-adapter interface, with **OpenAI as the second adapter**. **Provider independence is non-negotiable (PR-008):** no agent or worker imports a vendor SDK directly; all LLM calls go through `packages/core` provider adapters that normalize Claude tool-use loops *and* OpenAI Responses/Structured Outputs into one internal contract (`adapter-result`, structured-output schema) defined in the shared package (ADR-0008). MCP internal tools are a sibling adapter for studio DB/code/asset/file-index access (§6 p.8), treated as untrusted and human-gated for risky actions.

### Consequences
- **Positive:** The developer's Claude/MCP-native workflow is the fast path, while PR-008 holds because *agents see only the internal schema*, never a Claude or OpenAI SDK. Swapping or A/B-comparing providers (the §6 "keep provider abstraction so outputs can be compared" note) is a config change, not a code change. The adversarial verifier (§6 verifier focus, PR-004) can compare provider outputs against the same evidence.
- **Negative / accepted cost:** The adapter must abstract genuinely different feature shapes — Claude tool-use + web-search-with-citations (S6, S7) vs OpenAI Responses + Structured Outputs (S1-S5) — into one schema, which costs design effort and may not expose every provider-unique capability. Secrets for both providers live in the OS keychain (ADR-0001/§15), never in prompts/traces/logs.
- **Forecloses:** Any "just call the Claude SDK here" shortcut in an agent — by policy, this is a PR-008 violation and must fail review.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Call the Claude SDK directly (developer is Claude-native)** | Violates PR-008 ("No agent directly depends on one SDK") and §7's normalization mandate; no failover/comparison path. |
| **OpenAI-first** | Equally valid behind the adapter, but the developer is Claude/MCP-native, so Claude-first is the higher-velocity default. The adapter makes this a reversible preference, not a lock-in. |
| **A third-party multi-LLM router/gateway as the only abstraction** | Couples the product to an external dependency's schema and lifecycle; the spec mandates *our* internal-schema normalization (§7) so outputs are comparable on *our* terms. A gateway could sit *behind* our adapter later, but is not the abstraction of record. |

### How it honors the spec
Directly satisfies **PR-008** (adapter-routed LLM tasks; no agent depends on one SDK), the p.5 Providers row (OpenAI **and** Claude behind adapters, S1-S7), §6's three provider adapters with a shared typed result and verifier focus, and §7's "normalize provider-specific features behind internal schemas." **Deviation note:** the spec lists OpenAI first in prose; choosing **Claude-first** is an ordering preference (the developer's stack), not a spec conflict — provider *independence*, which the spec actually mandates, is fully preserved. Cross-ref: adapter placement in [`02-architecture.md`](./02-architecture.md) §3/§5; verifier behavior in [`14-testing-eval-observability.md`](./14-testing-eval-observability.md); shared `adapter-result`/structured-output schemas in ADR-0008.

---

## ADR-0006 — Local-filesystem object store (S3/R2 deferred)

**Status:** Accepted

### Context
The p.5 Object-storage row lists "S3/R2/MinIO/**local filesystem**" for "screenshots, HTML snapshots, raw JSON, thumbnails, transcripts." §11's DDL stores **URIs** (`raw_json_uri`, `snapshot_uri`, `preview_uri`) in Postgres, not blobs — the database holds pointers and structured JSONB metadata (S36) while large payloads live elsewhere. The product is single-user and desktop (ADR-0001), and §15 (p.26) requires private studio media (screenshots of unreleased work, local asset previews) to stay local by default. There is no multi-machine sync requirement in v1.

### Decision
Use the **local filesystem under the app data dir** (`%APPDATA%/PhoenixFeather/GameIntelOS/objects/…` on Windows) as the object store for snapshots, media, raw payloads, thumbnails, and transcripts. Postgres stores `object-store://…`-style URIs; payloads stay on disk to keep rows small. **S3/R2 is an optional later add for backup/sync**, not a v1 component.

### Consequences
- **Positive:** Zero external storage dependency in the installer; private media never leaves the machine by default (§15); backups are a folder copy alongside `pg_dump` (ADR-0004); the §11 URI-pointer pattern works unchanged because a local path *is* a URI.
- **Negative / accepted cost:** No built-in off-machine durability/sync — a disk failure loses raw snapshots unless the user backs up (mitigated by the documented S3/R2 backup path). No content-addressed dedup unless we add it (the Rust core already hashes files per ADR-0002, so dedup keys exist if wanted).
- **Forecloses (for v1):** A cloud object tier as a *required* dependency. The URI indirection keeps a future S3/R2/MinIO backend a drop-in swap behind the same store interface.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **S3 / Cloudflare R2 (cloud object store)** | Adds an external dependency + network + credentials for a single-user desktop app, and pushes private studio media off-machine against §15 defaults. Better as opt-in backup. |
| **MinIO (self-hosted S3) bundled locally** | An S3 API over local disk — extra process to bundle/run for no benefit over plain filesystem at single-user scale. Reasonable only if we later want S3-compat without the cloud. |
| **Store blobs in Postgres (`bytea`/large objects)** | Bloats the DB, slows backups, and contradicts §11's URI-pointer design ("raw_json_uri", "snapshot_uri"). |

### How it honors the spec
Selects "local filesystem" from the p.5 object-storage options and implements §11's URI-pointer storage pattern (pointers in Postgres, payloads on disk); upholds §15's local-by-default posture for private media. The S3/R2 backup/sync path is the spec's other listed options held in reserve — an **Implementation choice (beyond spec)** only in *deferring* them, not in inventing anything. Cross-ref: object-store paths and first-run creation in [`02-architecture.md`](./02-architecture.md) §5.1/§9; security posture in the security/privacy deep-dive (spec §15).

---

## ADR-0007 — Postgres FTS + pgvector hybrid search before a dedicated search engine

**Status:** Accepted

### Context
The p.5 Search row states the staging plainly: "Postgres full text **first**; optional Meilisearch/Typesense/OpenSearch **later** [S37]." §12 (p.21) enumerates the retrieval modes the product needs: **Exact** (IDs, URLs, class names, file paths, titles, aliases, tags), **Full-text** (source text, dossier prose, notes, asset/code summaries — S37), **Semantic** (mechanics, art styles, code patterns via embeddings — S38), and **Graph traversal** (games→claims→sources→projects→assets→code→comparables), feeding **Evidence packs**. §12 also names the RAG failure modes to mitigate (lost provenance, context flooding, stale dominance, embedding-only mismatch, contradiction hiding, private-data leakage), with the mitigation being **hybrid retrieval** + source IDs on every chunk + source-quality/freshness filters + contradiction retrieval + data-boundary enforcement. Postgres already hosts the data, FTS, and pgvector (ADR-0004), so a hybrid lexical+vector search is available *in the database* with no new service.

### Decision
Implement search as **Postgres full-text search + pgvector hybrid retrieval first** (the spec's "start simple" stance). Exact lookups use B-tree/trigram indexes; full-text uses Postgres `tsvector`/`tsquery` (S37); semantic uses pgvector ANN (S38, HNSW/IVFFlat); graph traversal uses recursive SQL over the relational edges; evidence packs are assembled in the TS core query layer with source IDs, freshness, and contradiction inclusion. **Meilisearch/Typesense/OpenSearch are a later upgrade**, gated behind a need the hybrid approach can't meet.

### Consequences
- **Positive:** No new search service to bundle/operate (ADR-0004 single datastore holds); hybrid lexical+vector directly addresses §12's "embedding-only mismatch" failure mode; every retrieved chunk carries source IDs from the same DB (provenance preserved); freshness/quality/contradiction filters are SQL `WHERE` clauses over existing columns (§2 `stale_after`, `verifier_status`).
- **Negative / accepted cost:** Postgres FTS lacks the typo-tolerance, instant-search ergonomics, and faceting of a dedicated engine; large-scale ANN tuning in pgvector is more manual than a purpose-built vector DB. Acceptable at single-studio corpus size; revisited if relevance/latency degrade.
- **Forecloses (for v1):** A standalone search engine as a required dependency. The query layer is written so a Meilisearch/Typesense backend can be slotted behind the same retrieval interface later (dev-compose already reserves a commented profile in `02-architecture.md` §10).

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Meilisearch / Typesense from day one** | The spec defers these ("later", p.5); adds a service to bundle and a second index to keep in sync with Postgres for no v1 benefit at single-studio scale. |
| **OpenSearch / Elasticsearch** | Heavy cluster, operationally disproportionate for a single-user desktop app; the spec lists it only as an optional later engine. |
| **Vector-only (semantic) retrieval** | §12 explicitly calls out "embedding-only mismatch" as a RAG failure mode; lexical+vector **hybrid** is the spec's mitigation, so vector-only is rejected by name. |

### How it honors the spec
Adopts the p.5 Search row's "Postgres full text first … optional [engine] later" exactly, and implements §12's four retrieval modes plus the hybrid-retrieval RAG-failure-mode mitigations from the existing datastore (ADR-0004). Deferring a dedicated engine is the spec's stated plan, not a deviation. Cross-ref: retrieval modes and evidence-pack assembly in the search/RAG deep-dive (spec §12); search/RAG process placement open question in [`02-architecture.md`](./02-architecture.md) §11 / Open questions.

---

## ADR-0008 — pnpm + uv monorepo layout with a shared schema package

**Status:** Accepted

### Context
The polyglot split (ADR-0002) creates a coordination problem: TypeScript (UI, core, adapters), Python (workers), and SQL (migrations) must agree on the **same data contracts** — `source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report` — or PR-003 ("Schema validation passes") and PR-008 ("No agent directly depends on one SDK", which presumes a *shared* internal schema, §7) break across the language boundary. The spec doesn't prescribe a repo layout (this is not a p.5 row), but its insistence on schema-bound outputs (§7, §8 dossier JSON skeleton p.16, §20.1 adapter-result shape p.34, Appendix B verifier-report schema p.44) makes a single source of truth for schemas mandatory. The §11 DDL must version alongside those schemas.

### Decision
Use a **single monorepo**: **pnpm workspaces** for the TypeScript/JS packages **+ a uv-managed Python project** for the worker fleet. Layout:

| Package | Contents | Consumed by |
|---|---|---|
| `apps/desktop` | Tauri app: `src-tauri/` (Rust core) + `src/` (React 19 UI) | end users (installed app) |
| `packages/core` | TS domain logic, API/orchestration, provider adapters (Claude/OpenAI/MCP) | the TS Core Service sidecar |
| `packages/shared` | **zod schemas + generated JSON Schemas** for `source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report` | imported by **TS (zod)** *and* **Python (JSON Schema)** |
| `packages/db` | SQL migrations, schema, seed (Postgres + pgvector + pg-boss + audit) | applied against Postgres |
| `services/workers` | Python worker fleet: queue consumers, adapter implementations, engine parsers, agents | the Python Worker sidecar (uv venv) |

`packages/shared` is the **cross-language contract**: one definition validates adapter results in Python and binds structured outputs / RBAC writes in TypeScript.

### Consequences
- **Positive:** A **single source of truth for schemas** kills the cross-language drift risk ADR-0002 introduced — the same `claim`/`dossier`/`adapter-result`/`verifier-report` shapes hold in TS and Python, so PR-003 and PR-008 survive the language boundary. Atomic cross-cutting changes (touch a schema + its TS use + its Python use + a migration) land in one commit/PR. Conventions stay consistent (kebab-case flat filenames, TS throughout the TS code, Tailwind v4 tokens).
- **Negative / accepted cost:** Two package managers in one repo (pnpm + uv) and a build step that **generates JSON Schemas from zod** (or vice versa) to feed Python — a generation seam that must be kept current (see open question). Monorepo tooling (task running, CI) must understand both ecosystems.
- **Forecloses:** Separate per-language repos (which would make the shared-schema contract a published-package dependency with version skew — strictly worse for a solo developer).

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Separate repos per language (ts-repo, py-repo)** | Turns the shared schema into a versioned published dependency with skew risk; cross-cutting changes span repos. Worse for a single developer and for PR-003/PR-008 consistency. |
| **Monorepo but duplicate schemas in TS and Python by hand** | Guarantees drift — the exact failure ADR-0002 warns about; defeats the purpose of a shared package. |
| **Nx / Turborepo instead of plain pnpm workspaces** | Heavier tooling than a solo desktop project needs; pnpm workspaces + uv cover the workspace + Python needs without extra orchestration. Can adopt later if build graph grows. |

### How it honors the spec
Operationalizes the schema-bound-output mandate that runs through §7, §8 (p.16), §20.1 (p.34), and Appendix B (p.44), and makes PR-003 ("Schema validation passes") and PR-008 (shared internal schema, no per-SDK coupling) enforceable across the TS↔Python boundary; `packages/db` versions the §11 DDL alongside the schemas. **Deviation note:** repo layout is **beyond spec** (the spec prescribes none) — it is the implementation scaffolding that makes the spec's contracts hold. Cross-ref: monorepo-to-process mapping and `packages/shared` as the PR-008/PR-003 linchpin in [`02-architecture.md`](./02-architecture.md) §8; phased delivery in the roadmap deep-dive (spec §17).

---

## ADR-0009 — Playwright + Readability (Python sidecar) for policy-gated web fetch/extraction

**Status:** Accepted

### Context
The p.5 Browser/article-extraction row is the last unresolved p.5 fork: *"Playwright and Readability where allowed by policy [S41],[S42]."* §6 (p.10) attaches these tools to the **Generic web/article adapter**, whose responsibilities are "HTML fetch, safe page snapshot, article extraction, metadata extraction, screenshot capture, outgoing links" with "Research reference base: [S41],[S42]." That same adapter declares its hard limits: **common failure states** "paywall, robots/terms policy, dynamic site failure, invalid HTML," and a **policy/compliance boundary** of *"No paywall bypass. Use Readability/Playwright only when permitted."* §15 (p.26) and the §20 adapter compliance checklists make adapter policy first-class ("treat adapter policy as code"), and the reference architecture (p.5) pairs the worker fleet with a "Secret manager + policy engine." This is purely an ingestion-side fetch/extract capability (PR-001 universal intake; §5/§7 URL workflow: "fetch metadata/snapshot, extract text/media/IDs"), not an LLM-provider concern — so it sits with the workers, not the provider adapters of ADR-0005.

### Decision
Use **Playwright (S41)** for safe page rendering/snapshot/screenshot of dynamic pages and **Mozilla Readability (S42)** for article-style main-text extraction, both owned by the **Python worker fleet** (ADR-0002) as the implementation of the §6 Generic web/article adapter. Every invocation is **gated by the policy engine**: no paywall bypass, and Playwright/Readability run **only "where allowed by policy"** (robots/terms checks pass) per §6/§15. When policy forbids fetching, the job resolves to the §5 `blocked_by_policy` / `permission_required` state — it does **not** convert missing access into fabricated data.

### Consequences
- **Positive:** The one remaining p.5 stack fork is resolved and co-located with the engine/document extraction already mandated for Python (ADR-0002) — one extraction toolchain, one sidecar. Playwright handles the spec's "dynamic site failure" mode; Readability handles "article extraction"; the policy engine handles "paywall / robots/terms policy." Snapshots/screenshots land in the local object store (ADR-0006) as URIs in §11's `snapshot_uri` / `preview_uri` columns.
- **Negative / accepted cost:** Playwright ships a bundled browser engine, enlarging the Python sidecar footprint in the installer; headless rendering is heavier than a plain HTTP fetch and must run inside the per-run **budgets** (max browser pages / wall-time, §19.2, ADR-0003). Readability's main-text heuristic is imperfect on non-article layouts (mitigated: store the raw HTML snapshot + screenshot so re-extraction is possible without re-fetching).
- **Forecloses:** Any consumer-UI automation / scraping against terms / paywall bypass — explicitly out of bounds (§6 policy boundary, product philosophy "official APIs only, no scraping against terms"). Playwright is for **policy-permitted** fetch/snapshot only, never to defeat access controls.

### Alternatives considered
| Alternative | Why rejected |
|---|---|
| **Plain HTTP fetch + an HTML-to-text library (no headless browser)** | Cannot render the spec's "dynamic site" pages; loses safe screenshot/snapshot capture (a required captured field in §6). Playwright is the spec's named tool [S41]. |
| **Run Playwright/Readability in the TS core instead of the Python sidecar** | Splits extraction across two languages; ADR-0002 already concentrates fetch/extract/parse in the Python worker fleet, and Readability/Playwright belong with the rest of the §6/§23 extraction stack. |
| **Headless fetch with no policy gate (fetch first, ask later)** | Violates §6's "only when permitted" / "no paywall bypass" boundary and §15's policy posture; the policy engine must clear a fetch *before* Playwright runs. |

### How it honors the spec
Resolves the p.5 Browser/article-extraction row **verbatim** (Playwright + Readability, S41/S42) and implements the §6 Generic web/article adapter with its declared failure states and **policy/compliance boundary** ("No paywall bypass. Use Readability/Playwright only when permitted."); serves PR-001 (universal intake) and the §5/§7 URL fetch/extract workflow; routes blocked fetches to the §5 `blocked_by_policy`/`permission_required` states rather than fabricating data (verifier focus: "did not convert missing access into false data"). **Implementation choice (beyond spec):** assigning these tools to the **Python** sidecar (rather than TS) follows ADR-0002's extraction-in-Python split; the spec names the tools but not the host language. Cross-ref: adapter decomposition and the policy engine in [`02-architecture.md`](./02-architecture.md) §7; secret/policy posture in the security/privacy deep-dive (spec §15/§20); object-store URIs in ADR-0006.

---

## Decision summary

| ADR | Decision | Spec fork (p.5) / anchor | Beyond-spec? |
|---|---|---|---|
| 0001 | Tauri 2 desktop app (not Next.js web) | Frontend row + PR-005 | No — resolves the spec's own conditional |
| 0002 | TS app/orchestration + Python workers + Rust walker | Backend row ("Python for ML, TS for full-stack") | Splitting the backend is beyond spec (spec-sanctioned strengths) |
| 0003 | pg-boss over BullMQ/Redis or Temporal | Jobs row + §19.2 checklist | **Yes** — pg-boss is not a listed option (justified, reversible) |
| 0004 | PostgreSQL + pgvector single datastore | Database/JSON/Vector rows + §11 | Co-locating queue+audit & bundling local PG is beyond spec |
| 0005 | Claude-first behind mandatory provider adapter | Providers row + PR-008 + §7 | No — provider independence is mandated; Claude-first is ordering |
| 0006 | Local-filesystem object store | Object-storage row + §11 URI pattern | Only in *deferring* S3/R2 (listed options held in reserve) |
| 0007 | Postgres FTS + pgvector hybrid search first | Search row + §12 | No — this is the spec's stated staging |
| 0008 | pnpm + uv monorepo with shared schema package | (no p.5 row) §7/§8/§20.1/App. B + PR-003/PR-008 | **Yes** — repo layout is scaffolding the spec doesn't prescribe |
| 0009 | Playwright + Readability (Python sidecar) for policy-gated web fetch/extraction | Browser/article-extraction row + §6 web/article adapter + PR-001 | Python host is beyond spec (spec names tools, not language) |

---

## Open questions / TODO

- **pg-boss vs Temporal trigger (ADR-0003).** Define the concrete signal that would justify graduating from job-chains to a real workflow engine (e.g., a single research run that must survive a crash mid-multi-step and resume deterministically). Until then, confirm the §5 state machine modeled as idempotent job-chains covers every resumable research scenario without losing state.
- **Bundled Postgres mechanism (ADR-0004).** The spec says "PostgreSQL" but not how to *ship* a local instance on Windows. Decide between an embedded/portable Postgres binary, a first-run installer step, or a managed-service wrapper; verify the pgvector extension loads in the chosen form. (Shared with `02-architecture.md` open questions.)
- **Schema generation seam (ADR-0008).** Decide the direction of truth: author zod in `packages/shared` and **generate** JSON Schema for Python (preferred), or author JSON Schema and derive zod. Wire the generation into CI so a schema change cannot merge with TS and Python out of sync.
- **Provider-capability leakage (ADR-0005).** Some Claude features (web-search-with-citations, prompt caching) and OpenAI features (Structured Outputs strictness) don't map 1:1. Decide whether the adapter exposes a capability-flags surface or flattens to a lowest-common-denominator contract, and how the verifier treats provider-specific citation formats.
- **Object-store dedup (ADR-0006).** The Rust core already content-hashes files; decide whether the object store becomes content-addressed (hash-named) to dedup identical snapshots/media, and how that interacts with the §11 URI pointers.
- **Search engine upgrade gate (ADR-0007).** Define the relevance/latency thresholds (or feature need, e.g. typo-tolerance/faceting) that would trigger adopting Meilisearch/Typesense, so the deferral has an explicit exit condition rather than drifting.
- **Policy-gate enforcement for web fetch (ADR-0009).** Specify *where* the policy engine clears a fetch before Playwright/Readability run (robots/terms check, paywall detection) and how a denial maps to the §5 `blocked_by_policy` vs `permission_required` states; confirm Playwright's bundled-browser footprint and per-run browser-page budget (§19.2) are acceptable in the Windows installer.
- **ADR change process.** Establish how a future reversal is recorded (new ADR that *supersedes*, never edit-in-place), so this log stays an append-only decision history.
- **Spec ambiguity cross-check.** §3 leaves frontend/backend/jobs forks open; ADR-0001/0002/0003 close them. Re-scan §14 (API), §17 (roadmap), and §19 for any assumption of a multi-tier *server* deployment that conflicts with the single-desktop-process model, and reconcile if found.
