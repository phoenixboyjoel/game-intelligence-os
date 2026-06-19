# Risk Register & Acceptance Criteria

**Source.** Derived primarily from spec §18 "Risk Register and Acceptance Criteria" (PAGE 29). Cross-grounded against §1.1 Product Requirements / acceptance column (PAGE 3, PR-001..PR-009), §2 Correctness Model (PAGE 4), §16 Testing/Evaluation/Observability (PAGE 27), §17 Implementation Roadmap / Phases 0-6 (PAGE 28), §19 System States & Workflows (PAGES 30-32), §19.1 End-to-End Workflow Contracts (PAGE 31), §19.2 Job Queue/Budgets/Backpressure (PAGES 31-32), §20 Adapter compliance (PAGE 33), and the worked failure / evaluation cases (§21.1, PAGE 37, lines ~1848-1875). Serves all of **PR-001 through PR-009**, and the global product philosophy (evidence before synthesis; NA-with-reason-code; adversarial verifier; official APIs only; private data read-only/opt-in).

This document is the single place where the 9 named risks, the 8 definition-of-done areas, and a per-phase acceptance checklist are made testable. Every row maps to either a spec requirement ID (PR-xxx), a spec object state (§19), or a spec test class (§16). Items not stated in the spec are labeled **Implementation choice (beyond spec)**.

---

## 1. Risk Register

The spec (§18, PAGE 29) defines exactly nine risks with a severity and a mitigation phrase. The table below reproduces each risk and severity **verbatim from the spec**, then expands the spec's mitigation phrase into concrete, testable controls. Owning layers reference the locked architecture (Rust/Tauri shell, Python worker fleet, TS core/orchestration, Postgres+pgvector, pg-boss).

| # | Risk | Severity (spec) | Spec mitigation (verbatim) | Concrete controls + owning layer | Detection signal (§16 observability) |
|---|------|-----------------|----------------------------|----------------------------------|--------------------------------------|
| R1 | Hallucinated dossiers | **High** | Schema-bound outputs, claim ledger, harsh verifier, NA rules, evals | zod/JSON-Schema validation on every adapter & agent output (packages/shared); every dossier field references a `claim` with `source_ids` or carries an NA reason code (§19.1 Dossier generation: "No blank fields"); adversarial verifier pass before any canonical change; golden-dossier + verifier evals as merge gates (§16). | `unsupported_claim_rate`, verifier blocker count, schema-validation reject rate |
| R2 | Terms violation | **High** | Official APIs, source policies, adapter checklists, retention controls | Adapter policy is code (§20): each adapter declares allowed collection paths, auth, rate-limit handling, volatile vs retained fields, and "must never infer" list; policy layer emits `blocked_policy` and offers permitted alternatives (§19); no consumer-UI automation / no scraping against terms / no paywall bypass. | count of `source_item.blocked_policy`, adapter compliance-checklist test pass rate |
| R3 | Secrets leakage | **High** | Secret manager, redaction, scanner, no secrets in traces | OS keychain via Tauri for all keys (provider, Steamworks, OAuth, X/YouTube/IGDB/Roblox/itch); Rust secret scanner redacts before any external model upload (worked case: "Unity API key in config file → redact and block"); trace records store prompt/schema/source/model/cost/output-hash but **never** secrets (§19.2 Trace retention); log redaction enforced. | Security test suite (§16): secret-redaction, log-redaction; scanner hit count |
| R4 | Private data exposure | **High** | Local-only defaults, data boundaries, explicit upload opt-in | Local code/assets indexed **read-only**; `privacy_mode` / data-boundary set at intake (§19.1 URL capture artifact `privacy_mode`); data-boundary enforced before model calls (line 921); external upload of private files requires explicit human gate (§19.2 Human gates). RBAC restricts private analytics & local-project metadata. | data-boundary enforcement test; human-gate confirmation audit records |
| R5 | Agent sprawl | **Medium** | Narrow roles, prompt versions, traces, eval gates | Each agent has one narrow role (planner, composer, verifier, refresh, entity-resolver, market-analyst); prompt + schema are versioned and stored per call (§19.2 Trace retention); eval gates with regression thresholds block prompt changes (§16). Provider-independent behind adapters (PR-008). | trace coverage %, prompt-version drift, eval regression deltas |
| R6 | Market overconfidence | **Medium** | Hypothesis labels and no sales/revenue claims without direct evidence | Market outputs carry `signal / assumption / confidence` (PR-007 acceptance); no sales/revenue claim without direct evidence — verifier forces `hypothesis` or NA (worked case: "claims high revenue without sales data → unsupported/forced hypothesis"); single negative review rejected as insufficient sample. Predictive claims labeled distinctly from facts/interpretations (§2). | verifier rejection rate on market claims; share of market fields labeled hypothesis/NA |
| R7 | API cost runaway | **Medium** | Budgets, quotas, max iterations, caching, admin dashboard | Per-run budgets: max sources, max tokens, max API calls, max browser pages, max wall time, max cost (§19.2 Budgets); per-provider/per-endpoint cooldowns + jittered 429 backoff (Rate limits); cache raw fetches/payloads/normalized metadata/embeddings/model drafts by stable key; `research_run.paused` on budget hit, resumable; cancellation tokens observed between expensive steps; admin dashboard surfaces cost/quotas. | `cost`, `quotas` (§16); paused-on-budget count; cache hit ratio |
| R8 | Entity duplication | **Medium** | Aliases, external IDs, merge UI, ambiguity state | Canonical entities carry aliases + external IDs (PR-002); duplicate names **merge or flag ambiguity** (PR-002 acceptance); ambiguity is a first-class state, not a failure (§19.1 Game entity resolution); resolver proposes candidates and does **not** auto-merge (worked case: two games share a title). | duplicate-flag count; auto-merge attempts (should be 0) |
| R9 | UI complexity | **Medium** | Progressive disclosure, saved filters, graph/list parity | Progressive disclosure (cards first, drawers/detail on demand — §19 "show card instantly"); saved filters; graph and list views maintain parity for the same data; source drawers + verifier findings inline on dossier draft (§19). | usability review checklist; saved-filter usage; n/a automated |

**Implementation choice (beyond spec).** We add a lightweight numeric likelihood × impact scoring (1-5 each) for internal triage ordering, but the **authoritative severity is the spec's High/Medium label** in the table above — scoring never lowers a spec "High" below blocking status.

---

## 2. Definition of Done (8 areas)

The spec (§18, PAGE 29) defines exactly eight "Area → Definition of done" rows. Each is reproduced verbatim, then expanded into a concrete acceptance test that a build can be run against. The "Verify by" column names the §16 test class and the spec object-state evidence.

| # | Area | Definition of done (verbatim) | Concrete acceptance test | Verify by (§16 / §19) | PR |
|---|------|-------------------------------|--------------------------|------------------------|----|
| D1 | Source ledger | Original inputs are preserved and visible even after failures. | After a forced fetch failure, the `source_item` card still renders and the raw input is retrievable; `failed_terminal`/`failed_retryable` keep the source card (§19). | Fixture test; states `failed_retryable`, `failed_terminal` | PR-001 |
| D2 | Dossier correctness | No blank required fields; facts cite sources or are NA/unsupported. | Schema validation passes; every required field is either source-cited or carries an NA/unsupported reason code; interpretations are labeled as interpretations (§19.1). | Golden-dossier tests; agent schema tests | PR-003 |
| D3 | Verifier behavior | Seeded unsupported/contradictory claims are caught. | A curated eval pack of seeded unsupported claims, contradictions, stale data, weak citations, and policy risks is detected and blocked (§16 Verifier evals). | Verifier evals | PR-004 |
| D4 | Human approval | Canonical changes require approval and audit records. | No canonical dossier/claim mutation occurs without an approval record (`user, timestamp, version, diff, rationale` — §19.1 Human approval); `dossier.approved` locks the version, future edits become proposed patches (§19). | Security/RBAC test; states `dossier.draft → verified → approved` | PR-004, PR-009 |
| D5 | Local indexing | Godot/Unity/Roblox scans are read-only and useful. | Byte-for-byte file hashes are unchanged after a full scan (no project file changes); index produces provenance, path hash, license, dependencies, privacy boundary (§19 asset/code indexed). | Fixture test; PR-005 acceptance "No project file changes after scan" | PR-005 |
| D6 | Market humility | Market outputs show signals, assumptions, and confidence, not invented certainty. | Every market signal renders source + freshness + confidence (PR-007 acceptance); no revenue/sales claim without direct evidence. | Verifier evals on market claims | PR-007 |
| D7 | Search | Source, claim, game, mechanic, asset, code, and project are globally searchable. | A single global query returns hits across all seven object types. | Integration test over seeded corpus (using the LOCKED Postgres FTS + pgvector hybrid) | PR-001, PR-002, PR-005 |
| D8 | Export | Dossier export includes evidence table and bibliography. | Exported dossier file contains an evidence table (claim → source mapping) and a bibliography of all cited sources. | Fixture test on export artifact | PR-003, PR-009 |

---

## 3. Per-Phase Acceptance Checklist (Phases 0-6 → PR-001..PR-009)

The spec roadmap (§17, PAGE 28) defines Phases 0-6. Each phase below ties its deliverables (verbatim phrasing from §17) to the PR acceptance criteria (§1.1) and the relevant risk/DoD gates that must pass before the phase is "done." A phase is **not done** until every PR acceptance string in its row evaluates true and every listed risk control has a passing test.

### Phase exit gates

| Phase | Spec deliverables (verbatim) | PR acceptance gate (must pass) | Risk gates | DoD gates |
|-------|------------------------------|-------------------------------|-----------|-----------|
| **0 — Evidence Ledger** | Inbox, source_items, snapshots, object storage, basic extraction, status cards, job queue. | **PR-001**: a `source_item` exists immediately on paste/upload/drop/note/register (§19.1 "Never reject at paste time unless empty or unsafe"). | R2 (policy layer present), R7 (job queue + budgets/cancellation/dead-letter per §19.2) | D1 (source ledger survives failure) |
| **1 — One-Link-to-Dossier MVP** | One game URL path, entity resolution, source expansion, dossier draft, verifier, approval. | **PR-002** duplicate names merge or flag ambiguity; **PR-003** schema validation passes; **PR-004** user can resolve findings; **PR-009** field diffs inspectable. | R1, R6, R8 | D2, D3, D4 |
| **2 — Multi-Source Research** | YouTube, X, screenshots, IGDB, articles, multiple evidence sources per dossier. | **PR-001/PR-003** across multiple adapters; transcript availability never assumed ([S11][S12]); X respects policy/rate/retention ([S13]-[S16]). | R2, R7 | D2, D7 |
| **3 — Asset/Code Indexing** | Read-only Godot, Unity, Roblox indexers; asset/code libraries; privacy controls. | **PR-005** no project file changes after scan. | R3 (secret scanner blocks upload), R4 (local-only default + data boundary) | D5 |
| **4 — Inspiration Bridge** | Inspiration graph, project links, prototype tasks, engine-specific implementation notes. | **PR-006** edges show evidence and approval state. | R1 (interpretations labeled), R5 | D2 (NA/labels) |
| **5 — Market Tracking** | Scheduled refresh, stale alerts, comparable clusters, own-game Steamworks analytics when authorized. | **PR-007** signals show source/freshness/confidence. | R6, R7 (scheduled refresh on its own priority lane) | D6 |
| **6 — Hardening** | RBAC, audit, eval dashboards, exports, backups, collaboration, provider fallback. | **PR-008** no agent directly depends on one SDK; **PR-009** versioning/audit complete. | R3, R4, R5 (eval gates, RBAC, redaction) | D4, D8 |

### Cross-cutting gates (apply to **every** phase from its introduction onward)

These are not phase-specific; once a capability ships it stays under gate in all later phases.

```text
[ ] PR-008 Provider abstraction: every LLM task routes through a provider adapter.
            No agent imports a vendor SDK directly. (Claude-first, OpenAI second.)   -> from Phase 1
[ ] PR-009 Revision history: dossiers and claims versioned; field diffs inspectable;
            canonical change only via approval record.                                -> from Phase 1
[ ] R3 Secrets: keychain-stored; scanner runs before any external upload;
        no secrets in prompts/traces/logs/responses.                                  -> from Phase 0
[ ] R4 Private data: read-only local indexing; data-boundary enforced before
        model calls; external upload is explicit opt-in (human gate).                 -> from Phase 0 (intake privacy_mode) / Phase 3 (indexers)
[ ] R7 Cost: per-run budgets (sources/tokens/calls/pages/wall-time/cost),
        jittered 429 backoff, caching, cancellation tokens, dead-letter queue.        -> from Phase 0
```

### Machine-checkable acceptance assertions (Implementation choice — beyond spec)

The spec states acceptance criteria as prose. To make CI enforce them, we encode each as a typed predicate. These are an **implementation choice**; the wording each predicate enforces is taken verbatim from §1.1 / §18.

```ts
// packages/shared/src/acceptance.ts  (Implementation choice beyond spec)
export type PhaseId = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface AcceptanceCheck {
  pr: `PR-00${1|2|3|4|5|6|7|8|9}`;
  phase: PhaseId;
  /** spec acceptance string, verbatim */
  criterion: string;
  /** returns true iff the running build satisfies the criterion */
  predicate: () => Promise<boolean>;
}

export const ACCEPTANCE: AcceptanceCheck[] = [
  { pr: "PR-001", phase: 0,
    criterion: "A source_item exists immediately.",
    predicate: async () => (await intake("https://store.steampowered.com/app/0")).id != null },
  { pr: "PR-005", phase: 3,
    criterion: "No project file changes after scan.",
    predicate: async () => { const a = await hashTree(); await indexProject(); return eq(a, await hashTree()); } },
  { pr: "PR-008", phase: 1,
    criterion: "No agent directly depends on one SDK.",
    predicate: async () => (await staticScan("services/workers")).vendorSdkImports.length === 0 },
  { pr: "PR-009", phase: 1,
    criterion: "Field diffs are inspectable.",
    predicate: async () => (await diffDossierVersions(v1, v2)).every(f => f.before !== undefined && f.after !== undefined) },
  // ... PR-002, PR-003, PR-004, PR-006, PR-007 follow the same shape
];
```

### Verifier-eval seed shape (grounds R1, D3, R6)

The verifier DoD (D3) and the hallucination risk (R1) require seeded adversarial cases. The §16 "Verifier evals" line enumerates the seed categories; we encode them as fixtures.

```json
{
  "eval_pack": "verifier-regression-v1",
  "seeds": [
    { "category": "unsupported",   "claim": "Game X sold 2M copies", "expect": "blocked|hypothesis|NA" },
    { "category": "contradiction", "claim": "official site says Early Access; store page says Released", "expect": "contradicted, show both, block approval" },
    { "category": "stale",         "claim": "current_players captured 45d ago", "expect": "stale, schedule refresh" },
    { "category": "weak_citation", "claim": "reception positive (1 negative review cited)", "expect": "insufficient sample, reject" },
    { "category": "policy_risk",   "claim": "fetched via forbidden scraping path", "expect": "blocked_policy + permitted alternative" }
  ],
  "pass_threshold": 1.0
}
```

---

## 4. Severity → release-gating policy

| Spec severity | Gating rule |
|---------------|-------------|
| **High** (R1-R4) | A single open High-severity finding **blocks the phase exit** in which the relevant capability ships, and blocks all releases. No "accept the risk" override for High. |
| **Medium** (R5-R9) | Tracked with a named control and a passing test; a Medium with no mitigating control blocks the phase exit, but a Medium with a passing control + monitoring may ship. |

**Implementation choice (beyond spec).** The spec assigns severities but does not state a gating policy. The rule above is our chosen interpretation, consistent with the spec philosophy "trust beats automation speed" and "the verifier is rewarded for blocking false confidence."

---

## Open questions / TODO

- **Severity→gating is inferred.** The spec (§18) lists severities but no explicit release-gating policy; §4 above is an implementation choice. Confirm with Joel that no High-severity override exists.
- **R9 UI complexity has no automated metric in the spec.** §16 observability lists "human rejection rate" but nothing UI-specific (saved-filter usage, graph/list parity). The detection signals proposed for R9 are implementation choices; decide whether to instrument them or rely on manual usability review.
- **Phase→PR mapping is reconstructed, not stated.** §17 lists phase deliverables and §1.1 lists PR acceptance, but the spec never explicitly maps PRs to phases. The mapping in §3 is the author's best alignment of deliverable phrasing to PR text — review the Phase 4 (PR-006) and Phase 5 (PR-007) placements, since both are SHOULD-priority and could legitimately slip a phase.
- **"Automatic low-risk acceptance if configured"** (§19, claim.supported state) implies some canonical changes can bypass human approval under config. This sits in tension with D4 ("Canonical changes require approval"). Clarify whether D4 admits a configured low-risk auto-accept lane, and if so, whether it still emits an audit record.
- **Numeric likelihood × impact scoring** (§1 implementation choice) is currently undefined per-risk. If we keep it, populate the 1-5 values; otherwise drop it to avoid a second source of truth alongside the spec's High/Medium labels.
- **Cross-platform DoD.** D5 ("scans are read-only") is testable on Windows (developer machine) via byte hashing; confirm the hash-equality test runs in CI for all three engines (Godot/Unity/Roblox) given fixtures may be large.
