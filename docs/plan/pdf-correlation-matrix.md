# PDF-to-Plan Correlation Matrix

**Source spec:** `_extracted_full.txt` — Phoenix Feather Studios, *Game Intelligence OS Specification*, Version 1.1 Expanded (June 14, 2026), 47 pages.
**Purpose:** Prove that every section (1–25, all enumerated sub-sections, Appendices A–D) and every product requirement (PR-001…PR-009) in the 47-page spec is covered by a plan document and assigned to a build phase. Sections are enumerated from the spec's **Manual Table of Contents (page 2)**, cross-checked against the actual section headings found in pages 3–47.

**Legend — Coverage status:**
- **Full** — section content is fully carried into the named plan doc.
- **Full (split)** — content is intentionally split across the primary doc plus one or more cross-referenced docs.
- **Cross-ref** — primarily owned by another doc; this section's material appears as a supporting reference there.

**Build phases** (from §17 Roadmap, page 28): 0 = Evidence Ledger · 1 = One-Link-to-Dossier MVP · 2 = Multi-Source Research · 3 = Asset/Code Indexing · 4 = Inspiration Bridge · 5 = Market Tracking · 6 = Hardening. "Foundational" = cross-cutting, established Phase 0 and enforced through all phases.

---

## A. Spec Sections (Manual TOC §1–§25)

| Spec § | Spec section title | Spec page(s) | Plan doc | Build phase | Coverage status note |
|--------|--------------------|--------------|----------|-------------|----------------------|
| 1 | Product Mission and Non-Negotiable Principles | 3 | `01-mission-principles-correctness.md` | Foundational | Full — mission, four personalities, 8 principles carried verbatim. |
| 1.1 | Product Requirements (PR-001…PR-009 table) | 3 | `01-mission-principles-correctness.md` | Foundational (per-PR phases below) | Full — all 9 PRs with priority/spec/acceptance; per-PR phase mapping in Section B. |
| 2 | Correctness Model and Evidence Philosophy | 4 | `01-mission-principles-correctness.md` | Foundational | Full — claim types, confidence labels/scores, 7 NA codes, 6 source tiers. |
| 3 | Reference Architecture | 5 | `02-architecture.md` | 0 | Full — modular worker-driven diagram + layer recommendation table; stack forks logged in `19-adr-log.md`. |
| 4 | Component Specification | 6 | `02-architecture.md` | 0 | Full — all 15 components (Inbox…Admin) mapped to process model. |
| 5 | Universal Ingestion Workflows | 7 | `03-ingestion-workflows.md` | 0 | Full — universal intake state machine + per-input workflow table. |
| 6 | Source Adapters and Platform Constraints | 8–11 | `04-source-adapters.md` | 1→2→3 (per adapter) | Full — all 13 adapters; per-adapter phase noted within doc (web/doc/OpenAI=1, YouTube/X/IGDB/itch/Steam=2, Godot/Unity/Roblox local=3). |
| 7 | Agent System Design | 12–15 | `05-agent-system.md` | 1 (core), 2/4/5 (later agents) | Full — agent pipeline + all 11 agent role cards (Intake Classifier…Refresh Agent). |
| 8 | Game Dossier Specification | 16 | `06-dossier-spec.md` | 1 | Full — 17 dossier sections + JSON skeleton; field dictionary in §22 below. |
| 9 | Studio Asset and Code Library | 17 | `07-internal-library-indexers.md` | 3 | Full — asset/code metadata + per-engine index areas + linking. |
| 10 | Market Intelligence Methodology | 18 | `08-market-intelligence.md` | 5 | Full — 8 signal classes + comparable-selection rule. |
| 11 | Data Model and Storage Architecture | 19–20 | `09-data-model.md` | 0 | Full — representative SQL DDL (source_items, entities, claims, claim_sources, game_dossiers, assets, code_blocks). |
| 12 | Search, Retrieval, and RAG | 21 | `10-search-rag.md` | 1 (text/exact), 2 (semantic), 4 (graph) | Full — 5 retrieval modes, evidence packs, 6 RAG failure modes + mitigations. |
| 13 | User Interface Specification | 22–24 | `11-ui-spec.md` | 0→6 (per screen) | Full — all 10 screens (Inbox…Admin Settings) with trust-UI + failure-state contract. |
| 14 | API and Backend Specification | 25 | `12-api-spec.md` | 0→5 (per endpoint) | Full — all 12 endpoints; phase tagged per endpoint in doc. |
| 15 | Security, Privacy, Compliance, and Terms Boundaries | 26 | `13-security-privacy-terms.md` | Foundational / 6 (hardening) | Full — 6 security areas (Secrets, RBAC, Data boundaries, Adapter policy, Local files, Audit). |
| 16 | Testing, Evaluation, and Observability | 27 | `14-testing-eval-observability.md` | 6 (continuous from 0) | Full — 7 test/metric classes + observability signals; [S44]/[S45] eval refs. |
| 17 | Implementation Roadmap | 28 | `16-roadmap-phases-tasks.md` | 0–6 | Full — Phases 0–6 deliverable table is the source of the phase column in this matrix; +page 47 Final Build Philosophy. |
| 18 | Risk Register and Acceptance Criteria | 29 | `17-risk-register-acceptance.md` | 6 (criteria gate all phases) | Full — 9 risks w/ mitigation + 8 definition-of-done acceptance areas. |
| 19 | Detailed System States and Workflows | 30–32 | `03-ingestion-workflows.md` | 0 | Full — object/state/UI table for source_item, research_run, claim, dossier, asset/code states. |
| 19.1 | End-to-End Workflow Contracts | 31 | `03-ingestion-workflows.md` | 0→4 (per workflow) | Full — 10 workflow contracts (URL capture…Project linkage) w/ artifacts + non-negotiable rules. |
| 19.2 | Job Queue, Budgets, and Backpressure | 31–32 | `15-job-queue-orchestration.md` | 0 (queue), 5 (scheduled refresh) | Full — 11 concerns (Job identity…Cancellation); BullMQ/Temporal fork in `19-adr-log.md`. |
| 20 | Adapter Field Maps and Compliance Checklists | 33–34 | `04-source-adapters.md` | 1→3 (per adapter) | Full — per-adapter field maps + compliance/guardrail columns; policy boundaries also cross-ref `13-security-privacy-terms.md`. |
| 20.1 | Adapter Output Contract | 34 | `04-source-adapters.md` | 1 | Full — canonical adapter result JSON shape (fetch_status enum, quota_usage, errors). |
| 21 | Agent Runbooks and Evaluation Harness | 35–37 | `05-agent-system.md` | 1 (runbooks), 6 (eval harness) | Full — per-agent runbook (mission/inputs/outputs/algorithm/failure modes/guardrail); eval harness cross-ref `14-testing-eval-observability.md`. |
| 21.1 | Evaluation Cases | 37 | `14-testing-eval-observability.md` | 6 | Full — 10 eval fixtures (Unsupported fact trap…Schema drift) w/ expected pass behavior. |
| 22 | Dossier Field Dictionary | 38–39 | `06-dossier-spec.md` | 1 | Full — every field w/ purpose, preferred evidence, NA/confidence rule (Identity.title…OpenQuestions). |
| 23 | Engine Indexers and Internal Library Design | 40 | `07-internal-library-indexers.md` | 3 | Full — per-engine indexer areas, secret scanning, licensing; [S31] Roblox env note carried. |
| 23.1 | Internal Asset and Code Taxonomy | 40 | `07-internal-library-indexers.md` | 3 | Full — 10 taxonomy items (Gameplay system…Studio decision) w/ storage/linking rules. |
| 24 | Market Intelligence and Portfolio Strategy | 42–43 | `08-market-intelligence.md` | 5 | Full — 10 market concerns w/ decision rules (Comparable selection…Refresh cadence). |
| 24.1 | Comparable Scoring Model | 42 | `08-market-intelligence.md` | 5 | Full — weighted comparable_score formula (10 dimensions) + 4 rules. |
| 24.2 | Decision Frames for What to Build | 42–43 | `08-market-intelligence.md` | 5 | Full — 6 decision frames (Prototype now…Use as negative reference) + system actions. |
| 24.3 | Research Pack Export Contents | 43 | `08-market-intelligence.md` | 5 | Full — 8 export sections + quality rules; export acceptance cross-ref `17-risk-register-acceptance.md`. |
| 25 | Appendices (umbrella) | 44–46 | `18-appendices-reference.md` | Foundational (reference) | Full — umbrella for Appendices A–D below. |

---

## B. Product Requirements (PR-001 … PR-009, spec §1.1, page 3)

| Req ID | Requirement | Priority | Plan doc(s) | Build phase | Coverage status note |
|--------|-------------|----------|-------------|-------------|----------------------|
| PR-001 | Universal intake (one inbox for URL/screenshot/file/note/project path) | MUST | `01-…`, `03-ingestion-workflows.md`, `11-ui-spec.md`, `12-api-spec.md` | 0 | Full — acceptance "a source_item exists immediately" = Inbox + `POST /sources` + state machine. |
| PR-002 | Tracked game catalog (resolve to canonical entities w/ aliases + external IDs) | MUST | `01-…`, `05-agent-system.md` (Entity Resolver), `09-data-model.md` (entities) | 1 | Full — duplicate-merge/ambiguity acceptance = Entity Resolver guardrail "prefer ambiguity over wrong merges." |
| PR-003 | Dossier generation (complete dossiers, NA for unknowns) | MUST | `06-dossier-spec.md`, `05-agent-system.md` (Dossier Composer) | 1 | Full — schema-validation acceptance = "every field present; NA with reason codes." |
| PR-004 | Verifier queue (unsupported/stale/contradicted/policy-risk → review) | MUST | `05-agent-system.md` (Verifier), `11-ui-spec.md` (Verifier Queue), `14-testing-eval-observability.md` | 1 | Full — "user can resolve findings" acceptance = Verifier Queue screen + verifier report schema (App. B). |
| PR-005 | Asset/code indexing (Godot/Unity/Roblox read-only) | MUST | `07-internal-library-indexers.md` | 3 | Full — "no project file changes after scan" = read-only/hash-based indexer guardrail. |
| PR-006 | Inspiration graph (external mechanics/styles/risks → internal projects/assets/code) | SHOULD | `05-agent-system.md` (Asset/Code Linker), `11-ui-spec.md` (Inspiration Graph), `10-search-rag.md` (graph traversal) | 4 | Full — "edges show evidence and approval state" = inspiration-edge contract (§19.1 Project linkage). |
| PR-007 | Market radar (comparables, tags, releases, reception, attention, own-game analytics where authorized) | SHOULD | `08-market-intelligence.md`, `11-ui-spec.md` (Market Radar) | 5 | Full — "signals show source/freshness/confidence" = signal store + freshness matrix (App. C). |
| PR-008 | Provider abstraction (LLM tasks route through provider adapters) | MUST | `04-source-adapters.md` (OpenAI/Claude/MCP), `19-adr-log.md` | Foundational (0) | Full — "no agent directly depends on one SDK" = provider-adapter interface; locked in ADR log. |
| PR-009 | Revision history (dossiers and claims versioned) | MUST | `09-data-model.md` (game_dossiers UNIQUE(game_id,version)), `06-dossier-spec.md` | 1 | Full — "field diffs are inspectable" = versioned dossier + Dossier View version-diff (§13). |

---

## C. Appendices (spec §25, pages 44–46)

| Appendix | Title | Spec page(s) | Plan doc | Build phase | Coverage status note |
|----------|-------|--------------|----------|-------------|----------------------|
| A | Prompt Templates (Intake Classifier / Dossier Composer / Verifier) | 44 | `18-appendices-reference.md` | 1 | Full — 3 system prompts carried verbatim; agent linkage cross-ref `05-agent-system.md`. |
| B | Verifier Report Schema | 44 | `18-appendices-reference.md` | 1 | Full — verdict/findings/finding_type enums/recommended_action JSON; cross-ref `05-agent-system.md` Verifier + PR-004. |
| C | Source Freshness Matrix | 44 | `18-appendices-reference.md` | 5 (enforced foundationally) | Full — 10 freshness rows (Current players 1–24h … Legal/API docs 30–90d); feeds refresh cadence in `08-` & `15-`. |
| D | Bibliography and Research Sources ([S1]–[S45]) | 44–46 | `18-appendices-reference.md` | Foundational (reference) | Full — all 45 source citations [S1]–[S45] indexed; per-adapter [S#] refs echoed in `04-` and `07-`. |

---

## D. Coverage Summary

- **Spec sections 1–25:** 25 of 25 mapped (100%), including all enumerated sub-sections **1.1, 19.1, 19.2, 20.1, 21.1, 23.1, 24.1, 24.2, 24.3**.
- **Product requirements PR-001…PR-009:** 9 of 9 mapped (100%).
- **Appendices A–D:** 4 of 4 mapped (100%).
- **Standalone narrative pages** (not numbered TOC sections but present in the 47 pages):
  - **Page 1** — Cover / Purpose / Core contract / Implementation stance → `01-mission-principles-correctness.md` (Foundational).
  - **Page 2** — Executive Summary + Manual Table of Contents → `01-…` + this matrix (the TOC is the spec inventory used here).
  - **Page 41** — intentionally blank in source (page break between §23 and §24); no content to map.
  - **Page 47** — Final Build Philosophy + Final rule ("store the evidence, mark the uncertainty, make the verifier harsh") → `01-mission-principles-correctness.md` and `16-roadmap-phases-tasks.md` (Foundational / roadmap close).
- **Plan doc `19-adr-log.md`** has no single owning spec section by design: it captures the **stack forks** the spec leaves open (pages 5–6: FastAPI vs Node, BullMQ vs Temporal, Meilisearch/Typesense/OpenSearch, pgvector) plus Phoenix Feather's locked choices. It is the decision record *behind* §3, §11, and §19.2 rather than a transcription of any one section.

**Result: every numbered section, sub-section, requirement, appendix, and standalone narrative page of the 47-page spec maps to at least one plan doc and a build phase. No spec content is dropped.**
