# Game Intelligence OS — Build Plan Index

This folder holds the **correlative build plan** for the Phoenix Feather Game Intelligence OS.

**Source of truth:** the specification PDF —
`Phoenix_Feather_Game_Intelligence_OS_Complete_Specification.pdf` — and its text
extraction at `_extracted_full.txt` (both at the project root). The documents in
this folder are *not* the spec; they are the plan that correlates each part of the
spec into actionable build units. Where this plan and the PDF disagree, the PDF
wins. The repo scaffold follows from this plan.

Each entry below cites the spec pages it correlates to.

## Index

| File | Title | Spec pages |
| --- | --- | --- |
| `00-master-plan.md` | Master Plan — overview, document map, and reading order | — |
| `pdf-correlation-matrix.md` | PDF Correlation Matrix — maps every spec page to its plan doc(s) | all |
| `01-mission-principles-correctness.md` | Mission, Principles & Correctness Model | 1–4, 47 |
| `02-architecture.md` | Reference Architecture & Process Model | 5–6 |
| `03-ingestion-workflows.md` | Universal Ingestion & System State Machines | 7, 30–32 |
| `04-source-adapters.md` | Source Adapters & Compliance Checklists | 8–11, 33–34 |
| `05-agent-system.md` | Agent System & Runbooks | 12–15, 35–37 |
| `06-dossier-spec.md` | Game Dossier Specification & Field Dictionary | 16, 38–39 |
| `07-internal-library-indexers.md` | Internal Library & Engine Indexers | 17, 40 |
| `08-market-intelligence.md` | Market Intelligence & Portfolio Strategy | 18, 42–43 |
| `09-data-model.md` | Data Model & Storage Architecture | 19–20 |
| `10-search-rag.md` | Search, Retrieval & RAG | 21 |
| `11-ui-spec.md` | User Interface Specification | 22–24 |
| `12-api-spec.md` | API & Backend Specification | 25 |
| `13-security-privacy-terms.md` | Security, Privacy, Compliance & Terms Boundaries | 26, 33–34 |
| `14-testing-eval-observability.md` | Testing, Evaluation & Observability | 27, 37 |
| `15-job-queue-orchestration.md` | Job Queue, Budgets & Orchestration | 31–32 |
| `16-roadmap-phases-tasks.md` | Implementation Roadmap (Phases 0–6) & Task Breakdown | 28, 47 |
| `17-risk-register-acceptance.md` | Risk Register & Acceptance Criteria | 29 |
| `18-appendices-reference.md` | Appendices: Prompts, Schemas, Freshness & Bibliography | 44–46 |
| `19-adr-log.md` | Architecture Decision Records | 5–6 (stack forks) + our locked choices |
