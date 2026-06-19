# Appendices: Prompts, Schemas, Freshness & Bibliography

**Source:** Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1 (June 14, 2026).
Primary derivation: §25 "Appendices" — Appendix A "Prompt Templates" (p. 44), Appendix B "Verifier Report Schema" (p. 44), Appendix C "Source Freshness Matrix" (p. 44; the matrix is wholly on p. 44), Appendix D "Bibliography and Research Sources" S1–S45 (pp. 44–46). Grounded against the agent specs in §7 (pp. 12–15, esp. the Intake Classifier p. 12, Dossier Composer p. 14, Verifier p. 14), the confidence-label / NA-code / source-tier tables in §2 (p. 4), the freshness language in §24 "Refresh cadence" (p. 42), the dossier schema in §8 (p. 16), the verifier-report storage column in §11 (p. 19, `game_dossiers.verifier_report JSONB`), and the verifier-queue actions in §13 (p. 23). The "Final Build Philosophy" (p. 47) frames why these three prompts (classifier → composer → verifier) are the load-bearing minimum.

**Serves requirement IDs:** PR-003 (dossier generation with NA-for-unknowns), PR-004 (verifier queue — unsupported/stale/contradicted/policy-risk outputs enter review), PR-007 (market signals show source/freshness/confidence), PR-008 (provider abstraction — prompts are provider-neutral and routed through the adapter), PR-009 (revision history — verifier reports are versioned alongside dossiers).

This is the **reference appendix** for the whole project: the canonical prompt text, the canonical verifier-report JSON contract, the canonical freshness windows that drive `stale_after`, and the annotated bibliography that every adapter and field-map doc cites by `[Sxx]`. Other docs link here rather than re-quoting the source list.

---

## 1. Appendix A — Prompt Templates (Claude-first, behind the adapter)

The spec ships three SYSTEM prompts (Intake Classifier, Dossier Composer, Verifier) verbatim on p. 44. They are deliberately short and provider-neutral; the spec's agent table (§7) gives each its mission, inputs, outputs, guardrail, and failure response. Per **PR-008** these prompts must not bind to any one SDK — they are stored as versioned text and rendered by the provider adapter (`packages/core`), which attaches the JSON-Schema response contract, tool permissions, and citation settings per provider.

### 1.1 Prompt-versioning and storage model

> **Implementation choice (beyond spec):** Prompts are first-class, versioned artifacts. The spec requires "prompt version" as a captured field on both the OpenAI and Claude adapters (§6, pp. 8–9: `prompt version`, `schema version`) and requires "prompt regressions" in the eval harness (§4 Evaluation Harness, p. 6; §16 "prompt regressions", p. 27). We therefore store each prompt as a row keyed by `(prompt_key, version)` with the raw SYSTEM text, the bound JSON Schema version, and the eval-suite id that gates promotion.

```ts
// packages/shared — prompt registry contract (zod)
import { z } from "zod";

export const PromptKey = z.enum([
  "intake_classifier",
  "dossier_composer",
  "verifier",
]);

export const PromptTemplate = z.object({
  prompt_key: PromptKey,
  version: z.number().int().positive(),          // monotonic; promotion gated by evals
  system_text: z.string(),                        // verbatim SYSTEM prompt (below)
  response_schema_version: z.string(),            // JSON Schema bound by the adapter
  // Spec §6 required captured fields: provider_key, model, prompt version, schema version
  notes: z.string().optional(),
  created_at: z.string().datetime(),
});
export type PromptTemplate = z.infer<typeof PromptTemplate>;
```

### 1.2 How the adapter renders a prompt (provider independence — PR-008)

The SYSTEM text is identical across providers. The adapter is responsible for the *mechanics* the spec assigns to each provider:

| Adapter responsibility | OpenAI adapter (§6, p. 8; [S1]–[S5]) | Claude adapter — **default** (§6, p. 8; [S6], [S7]) |
|---|---|---|
| Structured output | Responses API + Structured Outputs (JSON Schema) [S3] | Tool-use loop normalized to internal schema; request schema-shaped tool result [S7] |
| Web research (Source Expansion / Refresh only) | `web_search` tool in Responses `tools` array [S4], [S5] | `web_search` tool, returns citations [S6] |
| Internal data access | remote MCP tool [S5] | MCP tool use [S7], [S8], [S9] |
| Captured fields | `provider_key, model, tool permissions, prompt version, schema version` | `provider_key, model, tool list, max searches, citation settings` |
| Common failure states | schema violation, refusal, rate limit, tool failure, cost ceiling | `tool_result` error, rate limit, unsupported model/tool, missing citation |

> **Implementation choice (beyond spec):** The developer is Claude/MCP-native, so the **Claude adapter is the default** for all three prompts; the OpenAI adapter is the second implementation. Neither prompt text nor any agent references a vendor SDK — only the abstract adapter interface (`ProviderAdapter.complete({ promptKey, version, input, responseSchema, tools })`).

### 1.3 Intake Classifier prompt (verbatim, p. 44)

Maps to the **Intake Classifier** agent (§7, p. 12): mission = classify input, source type, likely platform, policy risks, required adapters, next jobs; guardrail = *no external research; never create game conclusions*; failure = write failed/partial run artifact, do not block unrelated sources or create canonical truth.

```text
SYSTEM: You are the Intake Classifier for Phoenix Feather Studios' Game Intelligence OS.
Classify the input and identify the safest next processing steps.
Do not research. Do not invent facts. Return only schema-bound JSON.
REQUIRED OUTPUT:
input_type, likely_platform, likely_entities, requires_auth, recommended_adapters,
policy_risks, user_context_summary, next_jobs, confidence.
```

**Claude-first adaptation:** no web-search or MCP tools are granted (the guardrail forbids research). The adapter requests a schema-bound JSON object only. `confidence` uses the §2 label vocabulary.

> **Implementation choice (beyond spec):** The spec (p. 44) defines the Intake Classifier's REQUIRED OUTPUT as a list of **field names only** — `input_type, likely_platform, likely_entities, requires_auth, recommended_adapters, policy_risks, user_context_summary, next_jobs, confidence`. It does **not** enumerate member values for `input_type`, `next_jobs`, or `likely_entities.entity_type`. The enum members shown for those three fields in the schema block below are therefore **inferred/proposed values, not spec-defined** — they are first-pass canonicalizations pending sign-off (see Open Question 7). What *does* trace to the spec in this block: the `confidence` labels and the `likely_entities[].confidence` labels are the §2 confidence vocabulary (p. 4), and the `policy_risks[].code` values are §2 NA reason codes (p. 4). The `recommended_adapters` key strings (`openai, claude, mcp_internal, youtube, x, steam, igdb, itch, roblox, godot_local, unity_local, web_article, document_file`) name the §6 adapter set faithfully, but the lowercase machine-key **spellings** are this doc's own canonicalization — §6 names these adapters in prose/headings (OpenAI provider, Claude provider, MCP internal tools, YouTube, X, Steam/Steamworks, IGDB, itch.io, Roblox, Godot local, Unity local, Generic web/article, Document/file) but never defines key strings (see Open Question 8).

```jsonc
// Bound response schema (response_schema_version: "intake-classification@1")
// NOTE: input_type, next_jobs, and likely_entities[].entity_type member values below are
//   INFERRED/PROPOSED (implementation choice) — the spec (p.44) lists only field names.
//   confidence labels + policy_risks codes DO trace to §2 (p.4). adapter key STRINGS are
//   this doc's canonicalization of the §6 adapter set (not spec-defined keys).
{
  "input_type": "url | screenshot | youtube | x_post | store_page | local_project | note | document",  // proposed members (beyond spec)
  "likely_platform": "string | null",
  "likely_entities": [{ "name": "string", "entity_type": "game | studio | person | engine | mechanic", "confidence": "confirmed | very_likely | likely | speculative | unsupported" }],  // entity_type members proposed (beyond spec); confidence = §2 labels (p.4)
  "requires_auth": "boolean",
  "recommended_adapters": ["string"],          // values from the §6 adapter set; key SPELLINGS are this doc's canonicalization (not spec-defined)
  "policy_risks": [{ "code": "NA_BLOCKED_BY_TERMS | NA_PERMISSION_REQUIRED | NA_RATE_LIMITED | NA_USER_PRIVATE", "explanation": "string" }],  // codes = §2 NA reason codes (p.4)
  "user_context_summary": "string",
  "next_jobs": ["fetch | extract | resolve_entities | research | index_local"],  // proposed members (beyond spec)
  "confidence": "confirmed | very_likely | likely | speculative | unsupported"  // §2 confidence labels (p.4)
}
```

### 1.4 Dossier Composer prompt (verbatim, p. 44)

Maps to the **Dossier Composer** agent (§7, p. 14): mission = assemble a complete structured dossier from claims, evidence, and analyses; guardrail = *every field present; NA with reason codes*; outputs = dossier draft JSON, evidence table, open questions. The dossier shape it must fill is the §8 schema (p. 16).

```text
SYSTEM: You are the Dossier Composer.
Use only provided evidence and claims. Every required field must be present.
Use NA with reason code when information is unavailable.
Factual fields cite claim_ids and source_item_ids.
Interpretations include analysis_basis and confidence.
Do not hide uncertainty or invent source details.
```

**Claude-first adaptation:** the adapter passes an *evidence pack* (approved claims + source snapshots + agent outputs, per §12) as input content and forbids web tools — the composer composes only from provided evidence, never fetches. Output is bound to the dossier JSON schema (§8, p. 16). NA reason codes are constrained to the §2 vocabulary (`NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE`). Factual fields carry `source_ids`/`claim_ids`; interpretive fields carry `analysis_basis` + `confidence` + `claim_type` (`fact|interpretation|hypothesis|prediction|internal`).

### 1.5 Verifier prompt (verbatim, p. 44)

Maps to the **Verifier** agent (§7, p. 14): mission = adversarially check citations, NA, contradictions, stale data, policy risks, overconfidence; guardrail = *prefer unsupported/NA over plausible unsupported text*; output = the verifier report of Appendix B. The verifier is the studio's defense against false confidence (Risk Register §18, p. 29; Final Build Philosophy, p. 47).

```text
SYSTEM: You are the Verifier.
Be adversarial. Protect the studio from false confidence.
Check every factual statement against cited sources.
Flag unsupported claims, source mismatches, stale data, contradictions, missing NA, weak comparables, and policy risks.
Prefer unsupported/NA over plausible unsupported prose.
Return only a structured verifier report.
```

**Claude-first adaptation:** the verifier receives the dossier draft, the evidence pack, the claim rows, and the source snapshots as input (§7 Verifier inputs). It is granted **no write tools** and, by default, **no web tools** — it verifies against *cited* evidence only, so it cannot "fix" a gap by fetching new data (that is the Source Expansion / Refresh agent's job). Output is bound to the Appendix B schema (§2). The verifier is *rewarded for blocking false confidence*: its evals seed unsupported claims, contradictions, stale data, weak citations, and policy risks (§16, p. 27) and it must catch them.

> **Cross-reference:** the verifier's `recommended_action` enum is the exact set of actions the Verifier Queue UI exposes (§13, p. 23: resolve, request source, mark NA, refresh, merge duplicate, override with reason) and the Claim Review API (`POST /claims/{id}/review`, §14, p. 25).

---

## 2. Appendix B — Verifier Report Schema (verbatim, p. 44)

This is the **exact** JSON contract the spec defines on p. 44. It is stored as `game_dossiers.verifier_report JSONB` (§11, p. 19) and surfaced through `GET /dossiers/{id}` (§14, p. 25). The schema is reproduced byte-for-byte from the spec; enums are not altered.

```json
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

### 2.1 Field-by-field reference

| Field | Type | Allowed values / shape | Source |
|---|---|---|---|
| `verdict` | enum | `supported` \| `needs_review` \| `rejected` | p. 44 |
| `summary` | string | One-line adversarial summary | p. 44 |
| `findings[]` | array | One object per issue found | p. 44 |
| `findings[].finding_type` | enum | `unsupported_claim` \| `contradiction` \| `policy_risk` \| `schema_error` \| `stale_data` \| `source_mismatch` | p. 44 |
| `findings[].field_path` | string | JSON path into the dossier (e.g. `sections.identity.release_date`) | p. 44 |
| `findings[].claim_id` | uuid \| null | The claim the finding attaches to, or null for structural/dossier-level findings | p. 44 |
| `findings[].severity` | enum | `critical` \| `high` \| `medium` \| `low` | p. 44 |
| `findings[].explanation` | string | Why the finding fires; what evidence is missing/conflicting | p. 44 |
| `findings[].cited_source_ids` | uuid[] | Source items the finding references | p. 44 |
| `findings[].recommended_action` | enum | `approve` \| `reject` \| `mark_na` \| `request_source` \| `refresh` \| `edit` \| `merge_duplicate` | p. 44 |
| `fields_forced_to_na` | array | Fields the verifier downgraded to NA (with reason code) | p. 44 |
| `confidence_changes` | array | Proposed confidence downgrades/upgrades per field | p. 44 |
| `recommended_additional_sources` | array | Sources to fetch to resolve gaps (handed to Source Expansion) | p. 44 |
| `approval_blockers` | array | Findings that MUST be resolved before human approval is allowed | p. 44 |

> **Spec ambiguity (flagged):** the spec gives `findings[]` fully-typed but leaves `fields_forced_to_na`, `confidence_changes`, `recommended_additional_sources`, and `approval_blockers` as empty arrays `[]` without element shapes. The element shapes below are an **implementation choice** to make the contract buildable; the *top-level field names and the `findings[]` shape are verbatim* and must not change.

### 2.2 Element shapes for the under-specified arrays (Implementation choice — beyond spec)

```ts
// packages/shared — verifier-report.ts (zod). Top-level names + findings shape are verbatim spec.
import { z } from "zod";

export const FindingType = z.enum([
  "unsupported_claim", "contradiction", "policy_risk",
  "schema_error", "stale_data", "source_mismatch",
]);

export const RecommendedAction = z.enum([
  "approve", "reject", "mark_na", "request_source",
  "refresh", "edit", "merge_duplicate",
]);

export const Severity = z.enum(["critical", "high", "medium", "low"]);

export const VerifierFinding = z.object({
  finding_type: FindingType,
  field_path: z.string(),
  claim_id: z.string().uuid().nullable(),
  severity: Severity,
  explanation: z.string(),
  cited_source_ids: z.array(z.string().uuid()),
  recommended_action: RecommendedAction,
});

// --- below: element shapes are an implementation choice; arrays + names are spec-verbatim ---
const NaReason = z.enum([                      // §2 NA-code vocabulary (p. 4)
  "NA_UNKNOWN", "NA_NOT_APPLICABLE", "NA_PERMISSION_REQUIRED",
  "NA_RATE_LIMITED", "NA_BLOCKED_BY_TERMS", "NA_SOURCE_CONFLICT", "NA_USER_PRIVATE",
]);
const ConfidenceLabel = z.enum([               // §2 confidence labels (p. 4)
  "confirmed", "very_likely", "likely", "speculative", "unsupported", "contradicted",
]);

export const VerifierReport = z.object({
  verdict: z.enum(["supported", "needs_review", "rejected"]),
  summary: z.string(),
  findings: z.array(VerifierFinding),
  fields_forced_to_na: z.array(z.object({
    field_path: z.string(),
    na_reason: NaReason,
    explanation: z.string(),
  })),
  confidence_changes: z.array(z.object({
    field_path: z.string(),
    claim_id: z.string().uuid().nullable(),
    from: ConfidenceLabel,
    to: ConfidenceLabel,
    reason: z.string(),
  })),
  recommended_additional_sources: z.array(z.object({
    purpose: z.string(),                       // what gap it closes
    suggested_query_or_url: z.string(),
    preferred_adapter: z.string().optional(),  // §6 adapter key
    target_tier: z.number().int().min(0).max(5).optional(), // §2 source tier
  })),
  approval_blockers: z.array(z.object({
    finding_index: z.number().int().nonnegative(), // index into findings[]
    reason: z.string(),
  })),
});
export type VerifierReport = z.infer<typeof VerifierReport>;
```

### 2.3 Verdict → state-machine and queue-routing rules

The verifier report drives the ingestion state machine (§19, p. 30) and the Verifier Queue (§13, p. 23; PR-004). Mapping (Implementation choice that operationalizes spec states):

| `verdict` | `approval_blockers` | Dossier state (§19) | Routing |
|---|---|---|---|
| `supported` | empty | `ready_for_review` | Eligible for human approval; low-risk auto-accept only if configured (§19 claim `supported`) |
| `needs_review` | any | `needs_review` | Enters Verifier Queue; user resolves each finding via its `recommended_action` |
| `rejected` | non-empty | `needs_review` (blocked) | Approval is hard-blocked until every `approval_blockers` entry is resolved |

> **Design interpretation to confirm (Implementation choice — beyond spec):** §19's claim/dossier state machine (p. 30, spec line 277) lists `ready_for_review | needs_review | rejected` as *three distinct states*. This table deliberately routes a `verdict: rejected` verifier report into a **blocked `needs_review`** rather than a terminal `rejected` dossier state: the verdict blocks human approval, but the *dossier object* stays in the review workflow so the user can resolve `approval_blockers` and re-verify, instead of the record being discarded. Confirm this is the intended semantics; if a terminal `rejected` dossier state is wanted (e.g. spam / out-of-scope intake that should leave the queue entirely), add a routing branch for it. The `proposed/supported/contradicted/stale` *claim* states (§19) are unaffected and handled by the per-finding rules below.

- A `policy_risk` finding of `severity: critical` is always an `approval_blocker` (§15 Adapter policy; §18 "Terms violation: High").
- A `contradiction` finding routes the field to the contradiction view; never silently overwrite (§19 claim `contradicted`, p. 30).
- A `stale_data` finding sets the field's `stale_after` to "now" and schedules a Refresh job (§19 claim `stale`; Refresh Agent §7, p. 14).
- `recommended_additional_sources[]` is handed to the Source Expansion agent (§7, p. 13), not acted on by the verifier itself.

---

## 3. Appendix C — Source Freshness Matrix (verbatim, p. 44)

Reproduced exactly from p. 44 (the freshness matrix is wholly contained on p. 44; Appendix D's bibliography is what runs p. 44→46). These windows are the canonical inputs to every mutable claim's `stale_after` (`claims.stale_after`, §11, p. 19) and to the Refresh Agent's scheduling (§7, p. 14; PR-007 freshness display). They are consistent with the §24 "Refresh cadence" rule: *players daily, pricing weekly, release status weekly near launch, genre clusters monthly* (p. 42).

| Field | Freshness | Reason |
|---|---|---|
| Current players | 1–24 hours | Volatile activity metric. |
| Review count | 7–30 days | Fast near launch, slower later. |
| Price/discount | 24 hours to 7 days | Sales change frequently. |
| Tags | 30 days | Discovery metadata can change. |
| Release date *before* launch | 7–30 days | Dates can slip. |
| Release date *after* launch | No routine expiry | Stable once platform-confirmed. |
| YouTube stats | 24 hours to 7 days | Attention metrics update. |
| X engagement | 1–24 hours | Volatile and access-tier dependent. |
| Internal files | On hash change | Local truth changes when file changes. |
| Legal/API docs | 30–90 days | Platform docs change; verify before shipping. |

### 3.1 `stale_after` computation policy (Implementation choice — beyond spec)

The spec gives ranges, not single values, and "On hash change" / "No routine expiry" are non-temporal. To make this computable, the Refresh Agent uses the table below to set `stale_after = last_verified_at + window`. The range is honored by allowing per-field tuning between `min` and `max`; the **default** is chosen to match §24's stated cadence where it overlaps.

| Field key | `claim_type` / signal class | min | max | default | Trigger model |
|---|---|---|---|---|---|
| `current_players` | Player signal (volatile, [S17]) | 1h | 24h | **24h** (§24 "players daily") | time-based |
| `review_count` | Reception signal | 7d | 30d | 7d near launch, else 30d | time-based, launch-aware |
| `price`, `discount` | Store signal | 24h | 7d | **7d** (§24 "pricing weekly") | time-based |
| `tags` | Store/discovery signal [S20] | 30d | 30d | 30d (§24 "genre clusters monthly") | time-based |
| `release_date` (pre-launch) | Identity/launch signal | 7d | 30d | 7d (§24 "release status weekly near launch") | time-based, launch-aware |
| `release_date` (post-launch) | Identity signal | — | — | **never** (no routine expiry) | no expiry; manual re-verify only |
| `youtube_stats` | Attention signal [S10] | 24h | 7d | 7d | time-based |
| `x_engagement` | Attention signal [S13]–[S16] | 1h | 24h | 24h | time-based, access-tier dependent |
| `internal_file` claims | Internal (Tier 0) | — | — | — | **hash-based**: stale iff `content_hash` changes |
| `legal_api_docs` | Compliance reference | 30d | 90d | 90d | time-based; block ship if stale (§15) |

Notes that the spec makes binding:
- **Internal files** are never time-stale; they go stale only when the read-only indexer detects a changed `content_hash` (§9 hash-based indexing, p. 17; §11 `assets.content_hash`, `code_blocks.content_hash`). This realizes the "Refreshability is mandatory" principle (§1, p. 3) for Tier-0 data without re-reading unchanged files.
- **Post-launch release date** carries `stale_after = NULL` (no expiry) but still keeps `source` + `last_verified_at` (§6 "Immutable fields still keep source and verification timestamp").
- **Legal/API docs** staleness is a *ship blocker*, not just a refresh prompt: the verifier emits a `policy_risk` finding if a relied-upon platform doc claim is past its 30–90d window before a build/export (§15, §18 Terms violation).

### 3.2 Worker scheduling hook (pg-boss)

> **Implementation choice (beyond spec):** the spec specifies durable scheduled refresh (§17 Phase 5 "Scheduled refresh, stale alerts"; Refresh Agent §7). Under the locked architecture this runs as a pg-boss scheduled job that selects `claims WHERE stale_after < now() AND verifier_status <> 'rejected'`, batches by adapter, respects per-adapter rate limits ([S15] X, [S12] YouTube quota), and proposes Refresh patches (never overwriting approved truth — §7 Refresh guardrail). Hash-based internal-file claims are re-evaluated on indexer runs, not on a timer.

---

## 4. Appendix D — Bibliography and Research Sources (S1–S45, pp. 44–46)

The full annotated source list, reproduced verbatim. These are the `[Sxx]` references cited throughout the adapter docs (§6), data/architecture docs (§3, §11, §12), and eval docs (§16). Dossier export must include this bibliography (§18 Export "Definition of done", p. 29).

| ID | Source | URL | Relevance |
|---|---|---|---|
| S1 | OpenAI Responses Overview | https://developers.openai.com/api/reference/responses/overview/ | Responses supports text/image inputs, state, built-in tools, and function calling. |
| S2 | OpenAI Migrate to Responses | https://developers.openai.com/api/docs/guides/migrate-to-responses | Responses is recommended for new projects and includes built-in tools, multimodal input, and agentic loops. |
| S3 | OpenAI Structured Outputs | https://developers.openai.com/api/docs/guides/structured-outputs | Structured Outputs enforce JSON Schema adherence for reliable extraction and patch output. |
| S4 | OpenAI Web Search tool | https://developers.openai.com/api/docs/guides/tools-web-search | Web search is configured through the Responses API tools array. |
| S5 | OpenAI Tools guide | https://developers.openai.com/api/docs/guides/tools | Tools include web search, file search, function calling, tool search, and remote MCP. |
| S6 | Claude Web Search tool | https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool | Claude web search accesses current web content and returns citations. |
| S7 | Claude Tool Use | https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview | Claude emits structured tool requests executed by the client or server. |
| S8 | Model Context Protocol | https://modelcontextprotocol.io/specification/ | MCP standardizes context/tool connections, resources, prompts, tools, and JSON-RPC state. |
| S9 | MCP Tools | https://modelcontextprotocol.io/specification/2025-06-18/server/tools | MCP tools should support clear user control and human-in-the-loop confirmation where needed. |
| S10 | YouTube videos.list | https://developers.google.com/youtube/v3/docs/videos/list | videos.list retrieves video metadata and statistics. |
| S11 | YouTube captions.download | https://developers.google.com/youtube/v3/docs/captions/download | caption download requires authorization and higher quota cost; arbitrary transcripts must not be assumed. |
| S12 | YouTube quota calculator | https://developers.google.com/youtube/v3/determine_quota_cost | YouTube API requests have endpoint-specific quota costs and default allocations. |
| S13 | X Search Posts | https://docs.x.com/x-api/posts/search/introduction | X search endpoints support recent/archival search depending on access. |
| S14 | X Data Dictionary | https://docs.x.com/x-api/fundamentals/data-dictionary | X API fields and expansions expose posts, users, media, polls, and places. |
| S15 | X Rate Limits | https://docs.x.com/x-api/fundamentals/rate-limits | X rate limits are per-window/per-user/per-app/per-endpoint and require 429 handling. |
| S16 | X Developer Policy | https://developer.x.com/en/developer-terms/policy | X API usage must follow developer policy and restricted-use rules. |
| S17 | Steam current players | https://partner.steamgames.com/doc/webapi/isteamuserstats | GetNumberOfCurrentPlayers excludes players offline or not connected to Steam. |
| S18 | Steam Wishlists | https://partner.steamgames.com/doc/marketing/wishlist | Steamworks wishlist reports track additions, purchases, deletions, and related own-app metrics. |
| S19 | Steam UTM Analytics | https://partner.steamgames.com/doc/marketing/utm_analytics | UTM reports track visits and conversions such as wishlist, purchase, activation. |
| S20 | Steam Tags | https://partner.steamgames.com/doc/store/tags | Steam tags classify games and can change over time. |
| S21 | Steam API Auth | https://partner.steamgames.com/doc/webapi_overview/auth | Publisher keys must be protected server-side and never distributed in clients. |
| S22 | IGDB API | https://api-docs.igdb.com/ | IGDB supports structured game metadata and search using Twitch authentication. |
| S23 | Godot project organization | https://docs.godotengine.org/en/stable/tutorials/best_practices/project_organization.html | Godot project folder structure and case sensitivity affect portability. |
| S24 | Godot import process | https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/import_process.html | Godot imports assets into project metadata and resources should be loaded through engine APIs. |
| S25 | Godot TSCN | https://docs.godotengine.org/en/stable/contributing/development/file_formats/tscn.html | TSCN is a human-readable, version-control-friendly scene format. |
| S26 | Godot Resources | https://docs.godotengine.org/en/stable/tutorials/scripting/resources.html | Godot resources can be serialized/deserialized and edited through the Inspector. |
| S27 | Unity Asset Metadata | https://docs.unity3d.com/Manual/AssetMetadata.html | Unity .meta files store GUIDs/import settings and preserve references. |
| S28 | Unity Packages | https://docs.unity3d.com/Manual/cus-layout.html | Unity packages organize reusable code/assets with manifests, asmdefs, samples, tests, licenses, docs. |
| S29 | Unity Asset Database | https://docs.unity3d.com/Manual/AssetDatabase.html | Unity tracks source assets/artifacts and the Library folder should be treated as generated. |
| S30 | Roblox Open Cloud keys | https://create.roblox.com/docs/cloud/open-cloud/api-keys | Open Cloud uses API keys with explicit scopes/permissions. |
| S31 | Roblox ModuleScript | https://create.roblox.com/docs/reference/engine/classes/ModuleScript | ModuleScripts return one value and run once per Luau environment. |
| S32 | Roblox tools | https://create.roblox.com/docs/projects/external-tools | External tools support filesystem/version-control workflows. |
| S33 | Roblox secrets | https://create.roblox.com/docs/cloud-services/secrets-store | Roblox provides a secrets store for tokens, passwords, and API keys. |
| S34 | itch.io API overview | https://itch.io/docs/api/overview | itch.io supports server-side API, OAuth apps, JS API, and RSS feeds. |
| S35 | itch.io server API | https://itch.io/docs/api/serverside | itch.io server APIs use bearer tokens/scopes and return JSON. |
| S36 | Postgres JSON | https://www.postgresql.org/docs/current/functions-json.html | PostgreSQL JSON/JSONB supports structured evidence payloads. |
| S37 | Postgres full-text search | https://www.postgresql.org/docs/current/textsearch.html | PostgreSQL supports lexical search over text content. |
| S38 | pgvector | https://github.com/pgvector/pgvector | pgvector stores embeddings in Postgres and supports HNSW/IVFFlat approximate indexes. |
| S39 | Temporal | https://docs.temporal.io/ | Temporal provides durable workflow execution, retries, timers, signals, and task queues. |
| S40 | BullMQ | https://docs.bullmq.io/ | BullMQ is a Redis queue with workers, retries, backoff, and flows. |
| S41 | Playwright screenshots | https://playwright.dev/docs/screenshots | Playwright can capture page and full-page screenshots. |
| S42 | Mozilla Readability | https://github.com/mozilla/readability | Readability extracts article-style content and metadata from HTML. |
| S43 | Unstructured | https://github.com/Unstructured-IO/unstructured | Unstructured handles ingestion/preprocessing for documents, HTML, images, and more. |
| S44 | OpenAI Evals | https://developers.openai.com/api/docs/guides/evals | Evals can measure whether outputs meet correctness and style criteria. |
| S45 | OpenAI Agent Evals | https://developers.openai.com/api/docs/guides/agent-evals | Agent evals measure workflow traces, tools, outputs, and datasets. |

### 4.1 How the locked architecture reads the bibliography (Implementation choice — beyond spec)

The spec's source list is provider-balanced (S1–S5 OpenAI, S6–S7 Claude) and lists BullMQ/Temporal [S39][S40] as the queue options. The locked architecture diverges on three points, *without dropping any requirement the sources serve*:

| Source group | Spec stance | Locked-architecture realization |
|---|---|---|
| [S1]–[S5] (OpenAI) vs [S6]–[S7] (Claude) | Both behind adapters (PR-008) | **Claude-first** default adapter ([S6], [S7]); OpenAI second adapter ([S1]–[S5]). Both remain mandatory for provider independence. |
| [S39] Temporal / [S40] BullMQ | Pick a durable queue | **pg-boss** (Postgres-backed) instead — preserves durable jobs, retries+backoff, scheduling, idempotency, DLQ, cancellation (§19.2) without a Redis dependency for a single-user desktop app. Temporal/BullMQ noted only as a scale-up path. |
| [S37] FTS / [S38] pgvector | Postgres FTS first, pgvector for vectors | Adopted as-is: Postgres full-text + pgvector hybrid first; Meilisearch/Typesense later. |
| [S41] Playwright / [S42] Readability / [S43] Unstructured | Article/screenshot/doc extraction | Adopted as-is in the Python worker fleet (Playwright + Readability where policy allows; Unstructured for documents/OCR). |
| [S44]/[S45] OpenAI Evals | Versioned eval/regression principle | Principle adopted provider-neutrally: prompt/schema/agent regression suites gate prompt-version promotion (§1.1 above), implemented in `services/workers`, not tied to OpenAI's eval product. |

---

## 5. Consolidated enum & vocabulary cross-reference

Single place that ties every enum used above back to its defining spec section, so downstream docs and `packages/shared` schemas stay consistent.

| Vocabulary | Values | Defined in |
|---|---|---|
| Confidence labels | `confirmed`, `very_likely`, `likely`, `speculative`, `unsupported`, `contradicted` | §2, p. 4 |
| Confidence "NA" | `NA` (not scored) | §2, p. 4 |
| NA reason codes | `NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE` | §2, p. 4 |
| Source tiers | Tier 0 internal primary … Tier 5 model inference | §2, p. 4 |
| `finding_type` | `unsupported_claim`, `contradiction`, `policy_risk`, `schema_error`, `stale_data`, `source_mismatch` | §25 App. B, p. 44 |
| `severity` | `critical`, `high`, `medium`, `low` | §25 App. B, p. 44 |
| `recommended_action` | `approve`, `reject`, `mark_na`, `request_source`, `refresh`, `edit`, `merge_duplicate` | §25 App. B, p. 44 |
| `verdict` | `supported`, `needs_review`, `rejected` | §25 App. B, p. 44 |
| Claim type (composer) | `fact`, `interpretation`, `hypothesis`, `prediction`, `internal` | §2, p. 4 (claim taxonomy) |

---

## Open questions / TODO

1. **Verifier-report array element shapes (spec gap).** The spec leaves `fields_forced_to_na`, `confidence_changes`, `recommended_additional_sources`, and `approval_blockers` as empty `[]`. §2.2 proposes element shapes; these need sign-off and a JSON Schema in `packages/shared` before the verifier prompt is bound. Confirm whether `approval_blockers` should index into `findings[]` (chosen here) or duplicate the finding payload.
2. **Freshness ranges → single defaults.** Appendix C gives ranges (e.g. "1–24 hours") while §24 gives point cadences ("players daily"). §3.1 reconciles them into defaults; confirm the launch-aware switch points for `review_count` and pre-launch `release_date` (what window counts as "near launch"?).
3. **Claim-type vocabulary location.** The composer prompt requires interpretive fields to carry a claim type, and §2 describes factual/interpretive/predictive/internal *claims* in prose, but the spec never enumerates a `claim_type` enum the way it enumerates confidence labels. Values used here (`fact|interpretation|hypothesis|prediction|internal`) are inferred from §2 prose + the §8 dossier examples (`"claim_type": "hypothesis"`); confirm canonical spelling/casing.
4. **Provider-neutral evals.** [S44]/[S45] are OpenAI-specific. The eval-harness doc (§16/§21) should define the provider-neutral regression format that gates prompt-version promotion; this appendix assumes it exists but does not define it.
5. **Bibliography drift.** [S6] uses `platform.claude.com` while [S7] uses `docs.anthropic.com`; both are reproduced verbatim. Flag for a single-pass URL-liveness check before any dossier export ships, since the Legal/API-docs freshness rule (30–90d) applies to these very links.
6. **Prompt length vs. Claude best practice.** The three SYSTEM prompts are intentionally terse (verbatim spec). Before locking prompt v1, evaluate whether the Claude adapter should prepend a shared studio-context/role preamble (kept *out* of the versioned prompt body, injected by the adapter) without violating PR-008 provider neutrality.
7. **Intake-classifier enum members (spec gap — parallel to Open Question 3).** The spec (p. 44) defines the Intake Classifier REQUIRED OUTPUT as **field names only**; it does **not** enumerate members for `input_type` (`url|screenshot|youtube|x_post|store_page|local_project|note|document`), `next_jobs` (`fetch|extract|resolve_entities|research|index_local`), or `likely_entities[].entity_type` (`game|studio|person|engine|mechanic`). The members in the §1.3 schema block are first-pass canonicalizations (implementation choice) and need sign-off before `intake-classification@1` is bound. Confirm canonical member spellings/casing and whether any are missing (e.g. an `image`/`audio` input variant, an `enrich`/`snapshot` job). The `confidence` labels and `policy_risks[].code` values in that same block are **not** in scope here — they trace to the §2 vocabularies (p. 4).
8. **Adapter key strings (canonicalization, not spec-defined).** §6 names the adapter set in prose/headings (OpenAI provider, Claude provider, MCP internal tools, YouTube, X, Steam/Steamworks, IGDB, itch.io, Roblox, Godot local, Unity local, Generic web/article, Document/file) but never defines machine-key strings. The lowercase keys used for `recommended_adapters` and `preferred_adapter` (`openai, claude, mcp_internal, youtube, x, steam, igdb, itch, roblox, godot_local, unity_local, web_article, document_file`) are this doc's canonicalization. Promote a single key registry into `packages/shared` (zod enum) and confirm the spellings before any adapter doc cites them as the contract.
