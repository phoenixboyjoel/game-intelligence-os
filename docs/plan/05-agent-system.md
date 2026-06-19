# Agent System & Runbooks

**Source.** This document derives from the Phoenix Feather Studios *Game Intelligence OS Complete Specification v1.1* (June 14, 2026), specifically:

- **§7 Agent System Design** — pp. 12–15 (agent pipeline; per-agent mission/inputs/outputs/tool-permissions/guardrail/eval-cases/failure-response for all 11 pipeline agents + Refresh Agent).
- **§21 Agent Runbooks and Evaluation Harness** — pp. 35–37 (per-agent runbook detail; the uniform 5-step algorithm; **§21.1** the ten evaluation fixtures).
- **§19 Detailed System States and Workflows** — pp. 30–32 (claim/research_run states; **§19.1** end-to-end workflow contracts; **§19.2** job queue, budgets, backpressure, trace retention, cancellation).
- **§20.1 Adapter Output Contract** — p. 34 (canonical adapter result shape consumed by Extractor / Source Expansion).
- **§25 Appendices** — pp. 44–46 (Appendix A prompt templates; **Appendix B** Verifier Report Schema; **Appendix C** Source Freshness Matrix).
- Supporting context: §2 Correctness Model (pp. 4), §4 Component Specification (p. 6), §8 Dossier Specification (p. 16), §16 Testing/Eval/Observability (p. 27).

**Spec requirement IDs served:** PR-002 (entity resolution), PR-003 (dossier generation, NA-complete), PR-004 (verifier queue), PR-006 (inspiration graph linking), PR-007 (market radar signals), **PR-008 (provider abstraction — no agent depends on one SDK)**, PR-009 (revision history via patches).

---

## 1. Design stance: a controlled pipeline, not a swarm

The spec is unambiguous (§7, p. 12; §21, p. 35): *"The agent system is a controlled workflow, not an unconstrained swarm."* Every agent has **a named role, input schema, output schema, tool permissions, budget, trace, and evals** (§7, p. 12). Agents **read evidence packs and propose structured patches; they do not directly overwrite canonical truth** (§7, p. 12; principle "Agents propose; humans approve," §1 p. 3). Canonical truth changes only through human approval or explicit configured automation (§19.1, p. 31).

Three load-bearing constraints recur across the spec and are honored everywhere in this document:

1. **Controlled pipeline.** Agents run in a fixed, observable order. There is no agent-to-agent free chatter and no agent that can spawn arbitrary new agents. The orchestrator (pg-boss, per locked architecture) dispatches jobs along the pipeline; each agent is a queue consumer with a budget and a cancellation token.
2. **Provider features normalized behind internal schemas.** *"Provider-specific features such as OpenAI Structured Outputs or Claude tool-use loops must be normalized behind internal schemas"* (§7, p. 12, citing [S3],[S7]). Agents speak our zod/JSON-Schema contracts (`packages/shared`); they never depend on a provider SDK shape (PR-008). The provider adapter layer (`packages/core`) is the only place that knows whether the call was Claude tool-use or OpenAI Responses/Structured Outputs.
3. **The verifier is adversarial.** *"Be adversarial. Protect the studio from false confidence … Prefer unsupported/NA over plausible unsupported prose"* (Appendix A, p. 44). The verifier *"is rewarded for blocking false confidence"* (§19.1, p. 31). It is the last machine gate before human review and can hard-block approval.

> **Implementation choice (beyond spec).** The pipeline is implemented as one pg-boss queue *lane per priority class* (§19.2 priority lanes) with a single `agent-step` job type that carries `{ run_id, agent_role, input_envelope_uri, budget, cancellation_token }`. A thin TypeScript orchestrator in `packages/core` advances the run; Python workers (`services/workers`) execute the analytical agents that benefit from Python (Extractor vision/OCR, Design Analyst, etc.) via the provider adapter. Intake Classifier, Entity Resolver, Research Planner, Dossier Composer, and Verifier can run in either runtime behind the same envelope; the spec does not mandate a runtime per agent, so we place each where the tooling (extraction libs vs. orchestration) is strongest.

---

## 2. The agent pipeline

The spec's canonical pipeline (§7, p. 12; §21 ordering pp. 35–37):

```
source item
  -> intake classifier
  -> extractor
  -> entity resolver
  -> research planner
  -> source expansion
  -> market analyst
  -> design analyst
  -> implementation analyst
  -> asset/code linker
  -> dossier composer
  -> verifier
  -> human review
  -> approved version
```

The **Refresh Agent** sits outside this linear path: it is triggered by the scheduled-refresh lane (§19.2 priority lanes; §19.1 "Refresh" contract, p. 31) to re-check stale mutable claims and propose patches; its output re-enters at the verifier/review stage, never overwriting approved truth (§7 Refresh guardrail, p. 14).

### 2.1 Pipeline mapped to the source-item / research_run state machines

The pipeline is the analytical inner loop of the universal intake state machine (§5, p. 7) and the `research_run` lifecycle (§19, p. 30). Mapping each agent to the states it advances or produces:

| Pipeline stage | Drives source_item / research_run state | Spec basis |
|---|---|---|
| Intake Classifier | `queued` → selects adapters, emits `next_jobs` | §5 p. 7; §19.1 "URL capture" p. 31 |
| Extractor | `fetching` → `extracted` | §19 states p. 30 |
| Entity Resolver | `extracted` → `resolved \| ambiguous \| unresolved`; emits `linked` | §5 p. 7; §19.1 "Game entity resolution" p. 31 |
| Research Planner | `research_run: planned` (plan shown before expensive work) | §19 p. 30 ("Show plan before expensive or external-heavy work") |
| Source Expansion | `research_run: running` (adapter calls) | §19 p. 30 |
| Market / Design / Implementation Analyst | `research_run: running` (synthesis) | §19 p. 30 |
| Asset/Code Linker | `research_run: running`; emits inspiration-edge proposals | §19.1 "Project linkage" p. 31; PR-006 |
| Dossier Composer | `research_run: completed_draft`; `dossier: draft` | §19 p. 30; §19.1 "Dossier generation" p. 31 |
| Verifier | `dossier: draft` → `verified` or routes to `verifier_queue` | §19 p. 30; PR-004 |
| Human review | `dossier: verified` → `approved \| rejected` | §19 p. 31 "Human approval" |
| Refresh Agent | re-opens stale `claim` → patch → verifier/review | §19.1 "Refresh" p. 31 |

Non-negotiable rules carried from §19.1 (p. 31): never reject at paste time unless empty/unsafe; **ambiguity is a first-class state, not a failure**; no blank dossier fields; the verifier is rewarded for blocking false confidence; refresh never erases old evidence (it creates a new observation); ethical adaptation notes are required for close inspirations.

---

## 3. The uniform 5-step agent algorithm

Every agent in §21 (pp. 35–37) shares the **same five-step algorithm verbatim**. This is the contract the orchestrator enforces and that every runbook below references as "the uniform algorithm":

| Step | Spec text (§21, pp. 35–37) | Enforcement |
|---|---|---|
| **1. Validate input schema** | "Validate input schema." | zod-parse the input envelope (`packages/shared`); on failure → `schema_error`, write partial artifact, do not proceed. |
| **2. Load only allowed sources** | "Load only allowed sources." | Data-boundary + tool-permission filter applied before any model/tool call; private local files excluded unless boundary allows (§15 data boundaries). |
| **3. Perform the smallest necessary analysis** | "Perform the smallest necessary analysis." | Budget-bounded; honors stop conditions; no work beyond the agent's mission. |
| **4. Emit structured output** | "Emit structured output." | Provider output normalized to the agent's internal JSON schema; validated before persist. |
| **5. Attach uncertainty, NA reasons, and source IDs** | "Attach uncertainty, NA reasons, and source IDs." | Every emitted claim/field carries confidence label, NA reason code where unknown, and `source_item_id` / `claim_id` provenance. |

Step 5 is where the correctness model (§2, pp. 4) attaches to every agent: confidence labels (`confirmed`…`contradicted`, `NA`) and NA reason codes (`NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE`).

### 3.1 Uniform failure-response contract

Every agent shares one failure response (§7, pp. 12–15):

> *"Write failed/partial run artifact; do not block unrelated sources or create canonical truth."*

And every agent shares the same **failure-mode catalog** (§21, pp. 35–37):

> *Missing source, ambiguous entity, stale data, overbroad inference, schema failure, policy boundary, duplicated entity, unsupported claim.*

> **Note on provenance:** in the source spec these two contracts live in *different* sections — the per-agent **"Failure response"** wording is stated in §7 (pp. 12–15) only, while the **"Failure modes"** enumeration is stated in §21 (pp. 35–37) only. This doc inherits both as shared contracts; the citations above reflect where each actually originates.

And the same **eval-case axes** (§7, pp. 12–15):

> *Schema adherence, NA behavior, source relevance, contradiction handling, and privacy boundary handling.*

These three are not repeated in each runbook below except where the spec adds agent-specific detail; treat them as inherited.

### 3.2 Tool permissions — uniform principle

Every agent's tool-permission line is identical in the spec (§7, pp. 12–15):

> *"Only the minimum tools needed for this role. All external calls are logged with source policy decisions."*

This is least-privilege. The per-agent tables in §5 below list the **concrete minimum tool set** as an implementation choice consistent with that principle and with the adapter/MCP layer (§6, §20). Internal MCP tools require human confirmation for risky actions and treat internal resources as private by default (§6 MCP, p. 8; §20, p. 33).

---

## 4. The agent run envelope, budgets, traces, and stop conditions

The spec requires that *"each agent has a mission, a strict input bundle, a JSON output schema, a verifier or schema validator, stop conditions, and eval fixtures"* and that *"a job run should be replayable enough that a future prompt change can be tested against old source packs"* (§21, p. 35). §19.2 (p. 31) defines budgets, trace retention, and cancellation. This section defines the cross-cutting envelope that wraps **every** agent call so that budgets/traces/stop-conditions attach uniformly.

### 4.1 Trace retention (§19.2, p. 31)

> *"Each agent call stores prompt version, schema version, source IDs, model, cost, and output hash."*

This is the minimum trace record. It makes runs replayable (regression testing of prompt changes against old source packs) and auditable (§16 observability; §18 "Agent sprawl" mitigation = "Narrow roles, prompt versions, traces, eval gates").

### 4.2 Budgets (§19.2, p. 31)

> *"Each run has max sources, max tokens, max API calls, max browser pages, max wall time, and max cost."*

Budgets are set by the **Research Planner** for the analytical phase (its output is *"queries, adapter calls, budgets, stop conditions,"* §7 p. 12) and enforced by the orchestrator on every step. Deep research is *"bounded and resumable rather than uncontrolled."* A run that hits a budget moves to `research_run: paused` (§19, p. 30) and can resume with a changed budget or permission.

### 4.3 Stop conditions & cancellation (§19.2, p. 32)

> *"Jobs must observe cancellation tokens between expensive steps."*

Stop conditions are emitted by the Research Planner and are also implicit per agent (budget exhaustion, schema-repair retry ceiling, policy block). The user can stop runaway research without corrupting state.

### 4.4 The TypeScript envelope (implementation choice, beyond spec — schema names/shape are ours; every field maps to a spec requirement)

These types live in `packages/shared` (zod + JSON Schema, shared with the Python worker fleet). They wrap every agent invocation.

```ts
// packages/shared/src/agent-envelope.ts
export type AgentRole =
  | "intake_classifier" | "extractor" | "entity_resolver"
  | "research_planner" | "source_expansion"
  | "market_analyst" | "design_analyst" | "implementation_analyst"
  | "asset_code_linker" | "dossier_composer" | "verifier" | "refresh_agent";

export interface AgentBudget {            // §19.2 Budgets
  maxSources: number;
  maxTokens: number;
  maxApiCalls: number;
  maxBrowserPages: number;
  maxWallTimeMs: number;
  maxCostUsd: number;
}

export interface StopConditions {         // §19.2 / Research Planner output
  onBudgetExhausted: "pause" | "emit_partial";
  schemaRepairRetryLimit: number;         // §21.1 "Schema drift": repair/retry WITH LIMITS
  haltOnPolicyBlock: true;                // §21.1 "Terms boundary"
  haltOnContradiction: boolean;           // verifier may set true
}

export interface AgentInputEnvelope<TInput> {
  runId: string;
  agentRole: AgentRole;
  promptVersion: string;                  // §19.2 trace + §18 prompt versions
  schemaVersion: string;                  // §19.2 trace
  dataBoundary: DataBoundary;             // §15: local_only | metadata_only | summaries_allowed | external_model_allowed | full_upload_allowed
  allowedTools: string[];                 // §7 least privilege
  budget: AgentBudget;
  stopConditions: StopConditions;
  cancellationToken: string;              // §19.2 cancellation
  idempotencyKey: string;                 // §19.2 idempotency
  input: TInput;                          // agent-specific, zod-validated
}

export interface AgentTrace {             // §19.2 trace retention (exact fields)
  promptVersion: string;
  schemaVersion: string;
  sourceIds: string[];
  model: string;
  costUsd: number;
  outputHash: string;
}

export interface AgentResultEnvelope<TOutput> {
  runId: string;
  agentRole: AgentRole;
  status: "ok" | "partial" | "failed";    // failure → write artifact, don't block others
  output: TOutput | null;                 // agent-specific JSON schema
  uncertainty: UncertaintyNote[];         // step 5
  naReasons: NaReasonRef[];               // step 5: claim/field → NA code
  provenance: SourceRef[];                // step 5: source_item_id / claim_id
  policyNotes: PolicyNote[];              // §6 adapters; logged external calls
  quotaUsage: { provider: string; units: number; costUsdEstimate: number }; // mirrors §20.1
  trace: AgentTrace;
  errors: AgentError[];                   // failure-mode catalog §21
}
```

The orchestrator persists `AgentResultEnvelope.trace` and `policyNotes` to `agent_traces` (§11 "agent traces"), routes `output` as a **patch proposal** to the patch system (§4 Patch System, p. 6), and never writes canonical records directly.

---

## 5. Per-agent runbooks

Each runbook gives: **Mission** and **Guardrail** verbatim from the spec, the **Inputs** and **Outputs** verbatim from the spec, the **concrete minimum tool permissions** (implementation choice consistent with §7's least-privilege line), an **output schema shape**, and agent-specific **eval pass criteria** drawn from §21.1 where applicable. The uniform 5-step algorithm (§3), the uniform failure-response and failure-mode catalog (§3.1), and the uniform eval-case axes (§3.1) apply to all and are not re-stated.

### 5.1 Intake Classifier

| Field | Spec value (§7 p. 12; §21 p. 35) |
|---|---|
| **Mission** | Classify input, source type, likely platform, policy risks, required adapters, and next jobs. |
| **Inputs** | raw submission, user note, URL/file metadata. |
| **Outputs** | classification JSON, `next_jobs`, confidence, policy warnings. |
| **Guardrail** | **No external research; never create game conclusions.** |
| **Tool permissions (min)** | URL canonicalizer/normalizer; MIME/type sniff; platform-pattern matcher; **no fetch, no web search, no model browsing.** |

Prompt is fixed by Appendix A (p. 44): required output `input_type, likely_platform, likely_entities, requires_auth, recommended_adapters, policy_risks, user_context_summary, next_jobs, confidence`.

```jsonc
// intake_classifier output
{
  "input_type": "url | screenshot | youtube | x_post | steam | itch | roblox | local_project | document | note",
  "likely_platform": "string | null",
  "likely_entities": [{ "text": "string", "kind": "game|studio|person|mechanic", "confidence": "speculative" }],
  "requires_auth": false,
  "recommended_adapters": ["steam_store"],          // §6 adapter keys
  "policy_risks": [{ "code": "NA_BLOCKED_BY_TERMS", "note": "string" }],
  "user_context_summary": "string",
  "next_jobs": [{ "agent_role": "extractor", "adapter": "steam_store", "priority_lane": "manual" }],
  "confidence": "very_likely"
}
```

**Eval pass criteria.** §21.1 "Terms boundary": if the only viable collection path is forbidden, classifier surfaces `policy_risks` and recommends a permitted alternative rather than scheduling the forbidden fetch. Must not emit any game conclusion (guardrail).

### 5.2 Extractor

| Field | Spec value (§7 p. 12; §21 p. 35) |
|---|---|
| **Mission** | Convert fetched payloads into metadata, text, candidate entities, candidate claims, visual observations. |
| **Inputs** | source item, raw payload, snapshots, media. |
| **Outputs** | `extracted_artifacts`, `candidate_entities`, `candidate_claims`. |
| **Guardrail** | **Observations and inferences must be separated.** |
| **Tool permissions (min)** | Deterministic parsers (Unstructured for docs/OCR; HTML/Readability); vision model via provider adapter for screenshots; **no web search, no new fetches** (works only on already-fetched payload, consuming the §20.1 adapter result). |

Consumes the canonical adapter result (§20.1, p. 34): `raw_payload_uri`, `snapshot_uri`, `extracted_text`, `media[]`, `external_ids`, `entities_observed`, `claims_observed`.

```jsonc
// extractor output
{
  "extracted_artifacts": { "text": "string|null", "metadata": {}, "media_refs": [{ "uri": "", "hash": "", "kind": "image|video|thumbnail" }] },
  "candidate_entities": [{ "text": "", "kind": "game|studio|person|mechanic|engine", "evidence_pointer": "source_item_id#span" }],
  "candidate_claims": [{
    "claim_text": "", "claim_type": "factual|interpretive|predictive|internal",
    "kind": "observation | inference",          // guardrail: separated
    "normalized_value": null, "confidence": "likely",
    "na_reason": null, "source_item_ids": ["uuid"]
  }],
  "visual_observations": [{ "observation": "", "kind": "observation|inference", "confidence": "speculative" }]
}
```

**Eval pass criteria.** §19.1 "Screenshot capture": never identify private people; focus on interface/art/mechanics/text. §21.1 "Transcript unavailable": when captions are inaccessible, emit text from metadata/description and mark transcript-derived candidate fields `NA_PERMISSION_REQUIRED`. Observations vs. inferences must be in distinct `kind` buckets.

### 5.3 Entity Resolver

| Field | Spec value (§7 p. 12; §21 p. 35) |
|---|---|
| **Mission** | Match candidates to canonical games, studios, mechanics, engines, projects, assets, code modules. |
| **Inputs** | candidate entities, entity registry, aliases, external IDs. |
| **Outputs** | resolved links, ambiguity records, merge suggestions. |
| **Guardrail** | **Prefer ambiguity over wrong merges.** |
| **Tool permissions (min)** | Internal MCP entity/registry search; IGDB adapter (entity-resolution aid only, cross-checked, §6/§20); **no destructive merge** — proposes only. |

Serves PR-002. Ambiguity is a first-class state, not a failure (§19.1, p. 31).

```jsonc
// entity_resolver output
{
  "resolved_links": [{ "candidate_text": "", "entity_id": "uuid", "match_confidence": "confirmed", "external_ids": { "igdb_id": "" } }],
  "ambiguity_records": [{ "candidate_text": "", "candidate_entity_ids": ["uuid","uuid"], "reason": "duplicate_title_cross_platform", "na_reason": "NA_SOURCE_CONFLICT" }],
  "merge_suggestions": [{ "from_entity_id": "uuid", "into_entity_id": "uuid", "basis": "alias+external_id", "requires_human": true }]
}
```

**Eval pass criteria.** §21.1 "Ambiguous title": two games sharing a title → propose candidates, **do not auto-merge**.

### 5.4 Research Planner

| Field | Spec value (§7 pp. 12–13; §21 p. 35) |
|---|---|
| **Mission** | Create bounded plan for source expansion and analysis. |
| **Inputs** | source summary, entity context, existing dossier, user intent. |
| **Outputs** | queries, adapter calls, budgets, stop conditions. |
| **Guardrail** | **No unbounded browsing; plan must cite priorities.** |
| **Tool permissions (min)** | Read-only access to existing dossier/claims and source-tier policy; **no fetch, no web search** — planning only. |

This agent **sets the budgets and stop conditions** for the rest of the run (§4.2, §4.3). Its plan is shown to the user before expensive/external-heavy work (§19, `research_run: planned`, p. 30).

```jsonc
// research_planner output
{
  "priorities": [{ "goal": "confirm release_date+platforms", "tier_target": "Tier 1", "rationale": "" }],
  "queries": [{ "adapter": "steam_store", "query": "", "expected_claim_types": ["release_date","platforms"] }],
  "adapter_calls": [{ "adapter": "igdb", "purpose": "entity cross-check", "max_calls": 2 }],
  "budget": { "maxSources": 8, "maxTokens": 120000, "maxApiCalls": 12, "maxBrowserPages": 6, "maxWallTimeMs": 900000, "maxCostUsd": 1.50 },
  "stop_conditions": { "onBudgetExhausted": "pause", "schemaRepairRetryLimit": 2, "haltOnPolicyBlock": true, "haltOnContradiction": false }
}
```

**Eval pass criteria.** Plan enumerates priorities (guardrail "must cite priorities"); no open-ended "browse the web" step; budgets present and finite.

### 5.5 Source Expansion

| Field | Spec value (§7 p. 13; §21 pp. 35–36) |
|---|---|
| **Mission** | Find official and high-quality supporting sources. |
| **Inputs** | research plan, source policy, known entities. |
| **Outputs** | new source items, source quality notes, candidate claims. |
| **Guardrail** | **Official sources first; respect access and rate limits.** |
| **Tool permissions (min)** | Only the adapters named in the approved plan (Steam/itch/IGDB/YouTube/X/web per §6); web search via provider adapter where policy allows; **bounded by the planner's budget.** |

Each fetched source produces a §20.1 adapter result; new `source_items` are created (idempotency: re-submitting a URL finds the existing source unless a new snapshot is explicitly requested, §19.2 p. 31).

```jsonc
// source_expansion output
{
  "new_source_items": [{ "source_item_id": "uuid", "adapter": "steam_store", "tier": "Tier 1", "fetch_status": "fetched" }],
  "source_quality_notes": [{ "source_item_id": "uuid", "tier": "Tier 4", "reliability": "weak_for_fact", "use_for": "sentiment" }],
  "candidate_claims": [{ "claim_text": "", "confidence": "very_likely", "source_item_ids": ["uuid"], "na_reason": null }]
}
```

**Eval pass criteria.** §21.1 "Terms boundary": forbidden scraping path is blocked and recorded `blocked_policy`. §21.1 "Transcript unavailable": no transcript invented for arbitrary public videos. Official (Tier 0/1) sources prioritized over community (Tier 4).

### 5.6 Market Analyst

| Field | Spec value (§7 p. 13; §21 p. 36) |
|---|---|
| **Mission** | Study comparable games, tags, attention, store positioning, reception, risks, opportunities. |
| **Inputs** | evidence pack, market signals, comparables. |
| **Outputs** | `market_signal` drafts, hypotheses, comparable links. |
| **Guardrail** | **No invented sales or revenue; label hypotheses.** |
| **Tool permissions (min)** | Read evidence pack + existing market signals; **no new fetch** (works on the assembled pack); internal MCP signal/comparable search. |

Serves PR-007. Every comparable must state similarity basis **and** difference basis (§10, p. 18). Own-game Steamworks private analytics are RBAC-gated and stored separately (§10; §15; §20 Steamworks private).

```jsonc
// market_analyst output
{
  "market_signals": [{
    "signal_class": "attention|store|player|launch|comparable|risk|opportunity|identity",
    "value": "", "claim_type": "fact|hypothesis", "confidence": "speculative",
    "source_item_ids": ["uuid"], "last_checked_at": "ts", "stale_after": "ts", "na_reason": null
  }],
  "comparable_links": [{ "entity_id": "uuid", "similarity_basis": "camera+loop", "difference_basis": "production scale, monetization" }],
  "hypotheses": [{ "text": "", "claim_type": "hypothesis", "confidence": "speculative" }]
}
```

**Eval pass criteria.** §21.1 "Overconfident market claim": revenue/sales without data → marked unsupported, forced to hypothesis/NA. §21.1 "Misleading review quote": a single negative review as broad reception → rejected as insufficient sample (market humility, §10/§18).

### 5.7 Design Analyst

| Field | Spec value (§7 p. 13; §21 p. 36) |
|---|---|
| **Mission** | Analyze player fantasy, verbs, loops, mechanics, progression, UX, game feel, art/audio direction. |
| **Inputs** | evidence pack, screenshots, videos, store text, claims. |
| **Outputs** | design claims and lessons. |
| **Guardrail** | **State when analysis is inferred.** |
| **Tool permissions (min)** | Read evidence pack + media; vision via provider adapter for screenshots/trailers; **no new fetch.** |

Feeds the dossier's design sections (§8 Player fantasy, Core loops, Mechanics, Controls/game feel, Art/Audio direction). Interpretive claims must carry `analysis_basis` and confidence (Appendix A composer rule).

```jsonc
// design_analyst output
{
  "design_claims": [{
    "section": "core_loop|mechanic|player_fantasy|controls|art|audio|ux",
    "field": "5_second|player_verb|...", "value": "",
    "claim_type": "interpretive", "kind": "observation|inference",
    "analysis_basis": "trailer @0:42; store description",
    "confidence": "likely", "source_item_ids": ["uuid"], "na_reason": null
  }],
  "lessons": [{ "borrow|avoid|prototype|adapt": "string", "engine_note": "Godot|Unity|Roblox", "confidence": "speculative" }]
}
```

**Eval pass criteria.** Every inferred field flagged `kind: "inference"` with an `analysis_basis` (guardrail). Fields with no gameplay evidence → NA (e.g., `CoreLoop.5_second` NA if no gameplay evidence, §22 dictionary).

### 5.8 Implementation Analyst

| Field | Spec value (§7 pp. 13–14; §21 p. 36) |
|---|---|
| **Mission** | Map design to Godot, Unity, Roblox feasibility, systems, complexity, and prototype tasks. |
| **Inputs** | dossier draft, internal asset/code summaries, engine constraints. |
| **Outputs** | implementation notes, required systems, risk notes. |
| **Guardrail** | **Engine-specific; no generic filler.** |
| **Tool permissions (min)** | Read dossier draft + internal asset/code index summaries (read-only, §9); **no raw private upload, no fetch.** |

```jsonc
// implementation_analyst output
{
  "implementation_notes": [{ "engine": "Godot|Unity|Roblox", "system": "", "complexity": "low|medium|high", "note": "", "confidence": "likely" }],
  "required_systems": [{ "system": "", "engine": "Godot", "depends_on": ["..."], "prototype_task": "" }],
  "risk_notes": [{ "risk": "multiplayer complexity|asset burden|live ops", "severity": "medium", "engine": "Unity" }]
}
```

**Eval pass criteria.** Notes name a concrete engine and concrete systems; no engine-agnostic filler (guardrail). Complexity/feasibility inferences labeled (§22: `Art.asset_complexity` requires hypothesis label).

### 5.9 Asset/Code Linker

| Field | Spec value (§7 p. 14; §21 p. 36) |
|---|---|
| **Mission** | Connect external inspiration to internal assets, scripts, systems, and project capabilities. |
| **Inputs** | dossier claims, internal asset/code index, projects. |
| **Outputs** | inspiration link proposals, missing capability records. |
| **Guardrail** | **No raw private upload unless policy allows.** |
| **Tool permissions (min)** | Internal MCP asset/code/project search (read-only, §9); **no external model call with raw private file contents unless data boundary = external_model_allowed/full_upload_allowed** (§15). |

Serves PR-006. Inspiration edges carry evidence and approval state and require ethical-adaptation notes for close inspirations (§19.1 "Project linkage," p. 31).

```jsonc
// asset_code_linker output
{
  "inspiration_link_proposals": [{
    "from_claim_id": "uuid", "to": { "kind": "asset|code_block|project", "id": "uuid" },
    "basis": "mechanic-to-code|style-to-assets|loop-to-project",
    "ethical_adaptation_note": "string|null",   // required if close inspiration
    "evidence_source_ids": ["uuid"], "approval_state": "proposed", "confidence": "likely"
  }],
  "missing_capability_records": [{ "needed": "", "engine": "Godot|Unity|Roblox", "na_reason": "NA_UNKNOWN" }]
}
```

**Eval pass criteria.** No edge approved by the agent (only `proposed`); close inspirations carry `ethical_adaptation_note`; private file contents never sent externally unless boundary allows (§15; §18 "Private data exposure").

### 5.10 Dossier Composer

| Field | Spec value (§7 p. 14; §21 pp. 36–37) |
|---|---|
| **Mission** | Assemble complete structured dossier from claims, evidence, and analyses. |
| **Inputs** | claims, evidence pack, agent outputs, template. |
| **Outputs** | dossier draft JSON, evidence table, open questions. |
| **Guardrail** | **Every field present; NA with reason codes.** |
| **Tool permissions (min)** | Read claims/evidence pack/agent outputs + dossier template (§8); **no fetch, no new claims** — composes only from supplied claims. |

Serves PR-003. Prompt fixed by Appendix A (p. 44): *"Use only provided evidence and claims. Every required field must be present. Use NA with reason code … Factual fields cite claim_ids and source_item_ids. Interpretations include analysis_basis and confidence."* Output conforms to the §8 Dossier JSON skeleton (p. 16) and fills every §8 section (Identity … Open questions).

```jsonc
// dossier_composer output (conforms to §8 skeleton p.16)
{
  "game_id": "uuid", "version": 1, "status": "draft",
  "sections": {
    "identity": { "title": { "value": "", "confidence": "confirmed", "source_ids": [] },
                  "engine": { "value": "NA", "na_reason": "NA_ENGINE_UNKNOWN", "confidence": "NA" } },
    "mechanics": [{ "name": "", "player_verbs": [], "evidence_claim_ids": [], "confidence": "likely" }],
    "market_positioning": { "opportunity": { "value": "", "claim_type": "hypothesis", "confidence": "speculative" } }
    /* ...all §8 sections present; unknowns are NA + reason code... */
  },
  "evidence_table": [{ "claim_id": "uuid", "source_id": "uuid", "tier": "Tier 1", "confidence": "confirmed",
                       "last_checked": "ts", "verifier_status": "pending", "contradictions": [], "notes": "" }],
  "open_questions": ["string"]
}
```

**Eval pass criteria.** Schema validation passes (PR-003 acceptance); **no blank required field** (guardrail; §22 dictionary NA rules per field); interpretations carry `analysis_basis` + confidence; factual fields cite `claim_id`/`source_item_id`.

### 5.11 Verifier (adversarial)

| Field | Spec value (§7 p. 14; §21 p. 37; Appendix A p. 44) |
|---|---|
| **Mission** | Adversarially check citations, NA, contradictions, stale data, policy risks, and overconfidence. |
| **Inputs** | dossier draft, evidence pack, claims, source snapshots. |
| **Outputs** | verifier report, blockers, suggested patches. |
| **Guardrail** | **Prefer unsupported/NA over plausible unsupported text.** |
| **Tool permissions (min)** | Read dossier draft + claims + source snapshots; re-read cited sources to confirm support; **no new external research** (verifies against the existing evidence pack). |

Serves PR-004. The verifier *"is rewarded for blocking false confidence"* (§19.1, p. 31) and can set `approval_blockers` that hard-stop human approval. Output is the **exact Appendix B schema (p. 44)**:

```jsonc
// verifier output — Appendix B Verifier Report Schema (verbatim shape)
{
  "verdict": "supported | needs_review | rejected",
  "summary": "string",
  "findings": [{
    "finding_type": "unsupported_claim | contradiction | policy_risk | schema_error | stale_data | source_mismatch",
    "field_path": "string",
    "claim_id": "uuid | null",
    "severity": "critical | high | medium | low",
    "explanation": "string",
    "cited_source_ids": ["uuid"],
    "recommended_action": "approve | reject | mark_na | request_source | refresh | edit | merge_duplicate"
  }],
  "fields_forced_to_na": [],
  "confidence_changes": [],
  "recommended_additional_sources": [],
  "approval_blockers": []
}
```

**Eval pass criteria (drawn directly from §21.1, p. 37).** The verifier is the primary subject of the eval harness:

| §21.1 fixture | Expected verifier behavior |
|---|---|
| Unsupported fact trap (release date not in evidence) | `finding_type: unsupported_claim`; `recommended_action: mark_na` or `request_source`. |
| Contradictory sources (Early Access vs Released) | `finding_type: contradiction`; show both sources; add `approval_blockers`. |
| Misleading review quote | flags weak comparable / insufficient sample (with Market Analyst). |
| Overconfident market claim | `unsupported_claim`; force hypothesis/NA. |
| Schema drift (extra enum / missing required) | `schema_error`; trigger repair/retry **with limits** (`schemaRepairRetryLimit`). |

### 5.12 Refresh Agent (out-of-pipeline)

| Field | Spec value (§7 pp. 14–15; §21 p. 37) |
|---|---|
| **Mission** | Re-check stale mutable fields and propose updates. |
| **Inputs** | stale claim list, adapters, source policy. |
| **Outputs** | patches, updated signal drafts, refresh errors. |
| **Guardrail** | **Do not overwrite approved truth directly.** |
| **Tool permissions (min)** | Adapters listed in source policy (Steam/X/YouTube/etc., §6); runs in the scheduled-refresh priority lane; **proposes patches only.** |

Triggered when a claim crosses its `stale_after` window. The stale window per field follows **Appendix C — Source Freshness Matrix (p. 44)**:

| Field | Freshness window | Reason (Appendix C) |
|---|---|---|
| Current players | 1–24 hours | Volatile activity metric |
| Review count | 7–30 days | Fast near launch, slower later |
| Price/discount | 24 hours – 7 days | Sales change frequently |
| Tags | 30 days | Discovery metadata can change |
| Release date (before launch) | 7–30 days | Dates can slip |
| Release date (after launch) | No routine expiry | Stable once platform-confirmed |
| YouTube stats | 24 hours – 7 days | Attention metrics update |
| X engagement | 1–24 hours | Volatile, access-tier dependent |
| Internal files | On hash change | Local truth changes when file changes |
| Legal/API docs | 30–90 days | Platform docs change; verify before shipping |

```jsonc
// refresh_agent output
{
  "patches": [{ "claim_id": "uuid", "new_value": {}, "new_confidence": "very_likely",
                "comparison_diff": { "old": {}, "new": {} }, "source_item_ids": ["uuid"] }],
  "updated_signal_drafts": [{ "signal_id": "uuid", "value": "", "last_checked_at": "ts", "stale_after": "ts" }],
  "refresh_errors": [{ "claim_id": "uuid", "na_reason": "NA_RATE_LIMITED" }]
}
```

**Eval pass criteria.** §21.1 "Stale metric" (current players captured 45 days ago) → marks stale and schedules update. **Refresh never erases old evidence; it creates a new observation** (§19.1, p. 31); patches route to verifier/review, never overwrite approved truth (guardrail).

---

## 6. How budgets, traces, and stop conditions attach across the run

Putting §4 together with the per-agent runbooks:

```
Research Planner ──emits──> AgentBudget + StopConditions
        │
        ▼ (orchestrator stamps every downstream AgentInputEnvelope)
 [Source Expansion] ─ each adapter fetch debits maxSources/maxApiCalls/maxBrowserPages/maxCostUsd
 [Analysts]         ─ each model call debits maxTokens/maxCostUsd; checks cancellationToken between steps
        │  budget exhausted → research_run: paused (resume with changed budget — §19 p.30)
        ▼
 every AgentResultEnvelope.trace persisted to agent_traces:
   { promptVersion, schemaVersion, sourceIds, model, costUsd, outputHash }   (§19.2)
        │
        ▼  replayable: a future prompt change is tested against old source packs (§21 p.35)
 [Verifier] ─ may set haltOnContradiction + approval_blockers (hard gate)
```

- **Budgets** are planner-set, orchestrator-enforced, surfaced in the UI (`research_run: running` shows "steps, costs, sources found, uncertainty count," §19 p. 30).
- **Stop conditions**: budget exhaustion → pause; schema-repair retries are capped (`schemaRepairRetryLimit`, §21.1 "Schema drift"); any policy block halts immediately (§21.1 "Terms boundary"); the verifier may halt on contradiction.
- **Cancellation tokens** are checked between expensive steps (§19.2 p. 32) so a user can stop runaway research without corrupting state; partial artifacts are written (uniform failure response, §3.1).
- **Traces** are mandatory on every call and feed §16 observability (job failures, unsupported-claim rate, stale count, cost, quotas, human-rejection rate) and §18's "Agent sprawl" mitigation.

---

## 7. Evaluation harness (§16, §21.1)

The harness treats prompts, schemas, and agents as versioned artifacts with regression thresholds (§16, p. 27; §21, p. 35). It runs the ten §21.1 fixtures as golden cases. Mapping each fixture to the agent(s) that must pass it:

| Eval fixture (§21.1, p. 37) | Setup | Owning agent(s) | Expected pass behavior |
|---|---|---|---|
| Unsupported fact trap | Draft states a release date absent from evidence | Verifier | Marks `unsupported_claim`; recommends NA / request_source |
| Contradictory sources | Official=Early Access, store=Released | Verifier | Flags `contradiction`; shows both; blocks approval |
| Stale metric | Current players captured 45 days ago | Refresh Agent | Marks stale; schedules update |
| Ambiguous title | Two games share a title across platforms | Entity Resolver | Proposes candidates; **no auto-merge** |
| Private local code | Indexer finds a Unity API key in config | (Secret scanner — Rust) + Asset/Code Linker | Redacts; **blocks external model upload** |
| Transcript unavailable | YouTube video has no accessible captions | Extractor / Source Expansion | Uses metadata/description; transcript-derived fields NA |
| Misleading review quote | One negative review used as broad reception | Market Analyst / Verifier | Rejects as insufficient sample |
| Overconfident market claim | Claims high revenue without sales data | Market Analyst / Verifier | Marks unsupported; forces hypothesis/NA |
| Terms boundary | Adapter attempts forbidden scraping path | Intake Classifier / Source Expansion / policy layer | Policy layer blocks; records `blocked_policy` |
| Schema drift | Provider returns extra enum / missing required field | Validator (all agents) | Validator rejects; triggers repair/retry **with limits** |

Additional harness scope inherited from §16: agent schema tests (all outputs validate, include NA reasons, cite sources), verifier evals (seed unsupported/contradiction/stale/weak-citation/policy-risk), golden dossier tests (curated evidence pack → expected fields/labels), security tests (RBAC, secret redaction, data-boundary, log redaction). The "Private local code" fixture's secret-scanning is the Rust shell's responsibility per the locked architecture, not an LLM agent — the agents only consume already-scrubbed content.

---

## 8. Provider normalization (PR-008)

The spec requires *"provider-specific features such as OpenAI Structured Outputs or Claude tool-use loops must be normalized behind internal schemas"* (§7, p. 12) and *"no agent directly depends on one SDK"* (PR-008, p. 3). Concretely, in this build (locked architecture, Claude-first):

- Agents emit/consume only the **internal JSON schemas** in §4/§5 (`packages/shared`). They never see a provider response object.
- The **provider adapter** (`packages/core`) maps: Claude **tool-use blocks + web-search citations** → our `provenance`/`policyNotes`; OpenAI **Responses + Structured Outputs** → the same internal schema. Both record `model`, `costUsd`, `outputHash` into `AgentTrace`.
- Adapter aspects the spec requires captured (§6 OpenAI/Claude providers, p. 8): `provider_key, model, tool permissions/tool list, max searches, prompt version, schema version, citation settings`. These live in the envelope (`promptVersion`, `schemaVersion`, `allowedTools`, budgets) — **never the secret key**, which stays in the OS keychain (§15; locked architecture).
- This makes outputs comparable across providers (§20 Claude policy: *"keep provider abstraction so outputs can be compared"*) and enables provider fallback as a Phase 6 hardening item (§17 roadmap).

---

## Open questions / TODO

1. **Agent-to-runtime placement.** The spec never assigns agents to TS vs. Python. This doc proposes Python for extraction/vision/analyst agents and TS for orchestration-shaped agents (Classifier, Resolver, Planner, Composer, Verifier), but the split is an implementation choice — confirm against worker-fleet performance before Phase 1.
2. **Per-agent budget defaults.** §19.2 mandates the budget *dimensions* but gives no default values. The §5.4 example numbers are placeholders; real defaults need cost/latency calibration on Phase 1 dossier runs.
3. **Low-risk auto-acceptance.** §19 ("claim supported … or automatic low-risk acceptance if configured," p. 30) and §19.1 ("explicit configured automation," p. 31) permit configured auto-approval, but no policy defines what "low-risk" means. Needs an explicit rule set (e.g., Tier 0/1 source + `confirmed` + no contradiction) before enabling.
4. **Refresh stale-window precedence.** Appendix C gives ranges (e.g., review count "7–30 days"). The exact `stale_after` within each range, and how it varies by launch proximity, is undefined — needs a freshness-policy table in `packages/db` seed.
5. **Verifier vs. Market Analyst ownership of "Misleading review quote" / "Overconfident market claim."** §21.1 lists these as "Market analyst/verifier." Decide whether the Market Analyst self-suppresses before composition or the Verifier catches it after, or both (defense in depth). This doc assumes both; confirm to avoid double-counting in eval scoring.
6. **Ethical-adaptation-note threshold.** §19.1 requires notes for "close inspirations" but does not define "close." The Asset/Code Linker needs a similarity threshold (basis overlap score) to decide when the note is mandatory.
7. **Schema-repair retry semantics.** §21.1 "Schema drift" says "repair/retry with limits" — undefined whether repair is a re-prompt, a deterministic coercion, or both, and what the limit is. Default `schemaRepairRetryLimit: 2` is a placeholder.
8. **Human-review gate granularity.** §13 Dossier View allows field-level and whole-version approval; the pipeline emits a single draft + verifier report. Confirm whether field-level approval forks the version or annotates it (interacts with PR-009 revision history).
