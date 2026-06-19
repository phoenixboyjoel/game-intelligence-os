# Market Intelligence & Portfolio Strategy

## Source

This document derives from the Phoenix Feather Studios *Game Intelligence OS Complete Specification v1.1*:

- **Section 10 — Market Intelligence Methodology** (PDF page 18): the humility mandate, the 8 signal classes with examples, the comparable-selection rule (similarity basis + difference basis), and the owned-vs-public data boundary.
- **Section 24 — Market Intelligence and Portfolio Strategy** (PDF pages 42–43): the 10-row market-concern decision-rule table, **24.1** Comparable Scoring Model, **24.2** Decision Frames, and **24.3** Research Pack Export Contents.
- **Section 25, Appendix C — Source Freshness Matrix** (PDF page 44): per-field freshness windows used to derive `stale_after`.
- Supporting context: confidence labels and NA codes (PDF page 4); the claims storage model (`first_seen_at`, `last_verified_at`, `stale_after`, `claim_sources`) (PDF pages 19–20); the **Market Analyst** agent mission/inputs/outputs/algorithm/failure-modes/guardrail (PDF pages 11, 34); the Steam/Steamworks adapter public-vs-private split (PDF pages 8, 31), citations [S17] (current players volatile/incomplete), [S18]/[S19] (own Steamworks requires authorized access, stored separately).

**Spec requirement IDs served (product philosophy clauses this doc implements):** evidence-before-synthesis; NA-with-reason-code over blanks; facts vs interpretations vs predictions vs internal claims separated; agents propose / humans approve canonical truth; refreshability (`last_checked_at` + `stale_after`) on all mutable fields; adversarial verifier; official-APIs-only / no scraping against terms / no paywall bypass; private studio + private Steamworks data read-only and opt-in. These map to the project-wide PR set (notably PR-008 provider independence is honored implicitly — the Market Analyst is provider-agnostic).

---

## 1. Purpose and the humility mandate

> "Market intelligence should be useful but humble. The system tracks signals and hypotheses. It must not invent sales, revenue, or demand certainty." (§10)
>
> "Market intelligence in this application should be humble and useful. It should not pretend to know sales numbers without evidence. It should organize sourced signals, compare games carefully, warn when data is stale, and translate market patterns into prototype decisions. The highest-value output is not prediction; it is clearer prioritization." (§24)

This module exists to convert sourced, dated, tier-ranked **signals** into **hypotheses** and then into **prioritization decisions** — never into invented commercial facts. Three hard invariants flow from the spec and govern every output:

1. **Never invent sales, revenue, or demand certainty.** Public player counts, tags, reviews, social metrics, YouTube stats, release timing, and comparable games are *signals, not prophecy* (§10). When a sales figure is requested and no authorized source exists, the field is `NA_UNKNOWN` (or `NA_PERMISSION_REQUIRED` for owned-app analytics), never an estimate. This is the Market Analyst's explicit guardrail: **"No invented sales or revenue; label hypotheses."**
2. **The comparable score is an internal aid, never a market fact** (§24.1). Weights are visible and adjustable; there is *no black-box market score without explanation* (§24).
3. **Refreshability is mandatory.** Every mutable signal carries freshness; *staleness is visible in UI and exported dossiers* (§24).

The Market Analyst agent is the producer here. Per spec it consumes `evidence pack, market signals, comparables`; emits `market_signal drafts, hypotheses, comparable links`; and runs the canonical 5-step agent algorithm: *(1) validate input schema, (2) load only allowed sources, (3) perform the smallest necessary analysis, (4) emit structured output, (5) attach uncertainty, NA reasons, and source IDs.* Its drafts are not canonical — a human approves dossier truth via the verifier/approval flow.

---

## 2. The 8 signal classes (§10)

The spec defines exactly eight signal classes. Reproduced verbatim with examples, then annotated with the storage tier and default volatility this module assigns.

| # | Signal class | Examples (verbatim, §10) | Default source tier | Default volatility band |
|---|--------------|--------------------------|---------------------|--------------------------|
| 1 | **Identity signals** | Developer, publisher, release date, platforms, engine, store links, genre, tags. | official / platform | low (mostly immutable; tags change) |
| 2 | **Attention signals** | YouTube views, trailer/creator coverage, X engagement, community mentions, search interest if available. | platform → social | high (volatile, access-tier dependent) |
| 3 | **Store signals** | Capsule promise, trailer promise, screenshot order, price, discounts, tags, reviews, review themes. | official store | medium (price/discount fast, capsule slow) |
| 4 | **Player signals** | Steam current players where available, reviews, community complaints/praise; **current players are volatile and incomplete [S17]**. | platform / community | very high (current players) |
| 5 | **Launch signals** | Release timing, demos, festivals, major updates, patch cadence, marketing beats. | official / press | medium (rises near launch) |
| 6 | **Comparable signals** | Mechanic, audience, presentation, platform, price, session length, engine burden, monetization. | derived | low (re-scored on input change) |
| 7 | **Risk signals** | Saturation, weak differentiation, asset burden, multiplayer complexity, live ops expectations, IP closeness. | derived | low–medium |
| 8 | **Opportunity signals** | Unserved fantasy, underserved platform, simpler prototypeable variant, strong internal fit. | derived | low–medium |

**Comparable-selection rule (§10), enforced for class 6:** "Comparable games are selected for explanatory value, not fame. Each comparable must state the **similarity basis** and the **difference basis**. A game can be comparable by camera and loop while not comparable by production scale, monetization, or audience." This is encoded as a non-null `similarity_basis` and `difference_basis` on every comparable edge (see §6).

**Owned-vs-public data boundary (§10, [S18], [S19]):** Own-game Steamworks data (wishlists, UTM campaigns) requires authorized partner access and **must be stored separately with access controls**. Such fields never enter the public signal store and never leave the data boundary into a model prompt unless the data-boundary policy allows it. They are surfaced as `NA_PERMISSION_REQUIRED` to any consumer lacking authorization.

---

## 3. Market-concern decision rules (§24 table)

The §24 table pairs each market concern with a specification and a decision rule. Reproduced exactly, then operationalized into system behavior.

| Market concern | Specification (verbatim) | Decision rule (verbatim) |
|----------------|--------------------------|--------------------------|
| **Comparable selection** | Similarity should combine player fantasy, mechanics, genre tags, camera, session length, price, platform, audience, and production scope. | Comparable is accepted only with a reason statement and evidence. |
| **Signal weighting** | Official/platform data outranks social noise. Repeated player-review themes outrank isolated comments. Own Steamworks analytics outrank public guesses for owned apps. | Weights are visible and adjustable; no black-box market score without explanation. |
| **Release timing** | Track launch date, early access state, demo/festival timing, major updates, and update cadence. | Dates must include source and last checked. |
| **Attention signals** | YouTube views/comments, X engagement, Steam followers/reviews/players where available, press coverage, community size. | Volatile, source-tiered, and not equivalent to sales. |
| **Reception signals** | Praise/complaint themes, review velocity, review score where permitted, patch reaction. | Must distinguish sentiment samples from representative patterns. |
| **Production feasibility** | Small-team art burden, systemic complexity, content volume, networking requirements, platform constraints. | Connect market opportunity to build cost, not just excitement. |
| **Portfolio fit** | Does this align with Phoenix Feather Studios tastes, existing assets/code, engine strengths, and desired audience? | Use explicit studio-fit dimensions. |
| **Opportunity framing** | A market opening is a hypothesis with evidence, not a conclusion. | Each opportunity has open questions and a prototype/test plan. |
| **Avoidance framing** | A crowded or risky space may still be worth prototyping if differentiator and scope are strong. | Do not reject solely from high-level genre saturation. |
| **Refresh cadence** | Market data refresh should depend on volatility: players daily, pricing weekly, release status weekly near launch, genre clusters monthly. | Staleness is visible in UI and exported dossiers. |

**System enforcement of the rules** (implementation choice beyond spec where noted):

- *Comparable selection* → DB constraint: a comparable row cannot be persisted with `confidence > unsupported` unless `similarity_basis`, `difference_basis`, and ≥1 supporting `claim_source` are present (§6).
- *Signal weighting* → the weight set is stored as a versioned, editable config row, never hard-coded into a prompt; every comparable score serializes its weight vector so it is reproducible and auditable.
- *Release timing* → `release_date` and related launch signals require non-null `source_item_id` and `last_checked_at`; the dossier composer must cite `claim_ids` and `source_item_ids` for factual date fields.
- *Attention / Reception* → stored with a `source_tier` enum and a `sentiment_sample_vs_pattern` flag; the verifier flags any reception claim that generalizes from an isolated comment to a "representative pattern" without a velocity/volume basis.
- *Avoidance framing* → the **Avoid for now** decision (see §5) requires a written reason that is *not* "genre is saturated" alone; saturation must be combined with a concrete scope or differentiator failure.

---

## 4. Comparable Scoring Model (§24.1) — reproduced exactly

### 4.1 The formula (verbatim, all 10 weighted dimensions)

```text
comparable_score =
  0.18 * mechanic_similarity +
  0.14 * player_fantasy_similarity +
  0.12 * genre_tag_overlap +
  0.10 * camera_and_control_match +
  0.10 * session_structure_match +
  0.10 * platform_audience_match +
  0.09 * progression_model_match +
  0.08 * art_scope_similarity +
  0.06 * monetization_similarity +
  0.03 * studio_scale_similarity
```

Weights sum to **1.00**. Each dimension input is a `[0, 1]` similarity sub-score, so `comparable_score ∈ [0, 1]`.

### 4.2 The rules (verbatim, §24.1)

> - Do not rank a game as comparable unless **at least two high-weight dimensions** have evidence.
> - **Store the reason** for each dimension, not just the score.
> - Comparable score is an **internal aid, never a market fact**.
> - If evidence is missing, **lower confidence** rather than filling with assumptions.

**Operational reading of "high-weight dimensions"** (implementation choice beyond spec — the spec lists weights but does not enumerate which dimensions count as "high-weight"): we define the **high-weight set** as the dimensions whose weight ≥ 0.12, i.e. `mechanic_similarity (0.18)`, `player_fantasy_similarity (0.14)`, and `genre_tag_overlap (0.12)`. A comparable is rankable only if **≥ 2** of these three carry supporting evidence (a non-empty `reason` backed by ≥1 `claim_source`). This threshold is a config constant (`HIGH_WEIGHT_MIN = 0.12`, `MIN_HIGH_WEIGHT_WITH_EVIDENCE = 2`) so it can be tuned without code changes; if Joel disagrees with the 0.12 cutoff it is a one-line config edit. *(See Open questions.)*

### 4.3 Weight set (versioned config)

```ts
// packages/core comparable-weights.ts — single source of truth for the §24.1 weights.
// Editable per the "weights are visible and adjustable" rule; never inlined into a prompt.
export const COMPARABLE_WEIGHTS = {
  mechanic_similarity:       0.18,
  player_fantasy_similarity: 0.14,
  genre_tag_overlap:         0.12,
  camera_and_control_match:  0.10,
  session_structure_match:   0.10,
  platform_audience_match:   0.10,
  progression_model_match:   0.09,
  art_scope_similarity:      0.08,
  monetization_similarity:   0.06,
  studio_scale_similarity:   0.03,
} as const; // Σ = 1.00

export const HIGH_WEIGHT_MIN = 0.12;            // dims with weight ≥ this are "high-weight"
export const MIN_HIGH_WEIGHT_WITH_EVIDENCE = 2; // §24.1 ranking gate
export type ComparableDimension = keyof typeof COMPARABLE_WEIGHTS;
```

### 4.4 Reference scorer (TypeScript, implementation choice beyond spec)

The scorer enforces all four §24.1 rules. Each dimension carries its own `score`, `reason`, `evidence` (claim/source ids), and `confidence`; missing evidence lowers confidence rather than fabricating a value.

```ts
import { COMPARABLE_WEIGHTS, HIGH_WEIGHT_MIN,
         MIN_HIGH_WEIGHT_WITH_EVIDENCE, ComparableDimension } from "./comparable-weights";

interface DimensionInput {
  score: number;            // [0,1] similarity sub-score
  reason: string;           // REQUIRED per §24.1 "store the reason for each dimension"
  evidence: string[];       // claim_id / source_item_id refs; empty => unsupported
  confidence: ConfidenceLabel; // confirmed | very_likely | likely | speculative | unsupported | contradicted | na
}

type ScoreResult =
  | { rankable: true;  comparable_score: number; weights: typeof COMPARABLE_WEIGHTS;
      overall_confidence: ConfidenceLabel; dimensions: Record<ComparableDimension, DimensionInput> }
  | { rankable: false; reason_code: "INSUFFICIENT_HIGH_WEIGHT_EVIDENCE"; high_weight_with_evidence: number };

function scoreComparable(dims: Record<ComparableDimension, DimensionInput>): ScoreResult {
  // Rule: do not rank unless >=2 high-weight dimensions have evidence.
  const highWeightWithEvidence = (Object.keys(COMPARABLE_WEIGHTS) as ComparableDimension[])
    .filter(d => COMPARABLE_WEIGHTS[d] >= HIGH_WEIGHT_MIN)
    .filter(d => dims[d].evidence.length > 0 && dims[d].reason.trim() !== "").length;

  if (highWeightWithEvidence < MIN_HIGH_WEIGHT_WITH_EVIDENCE) {
    return { rankable: false, reason_code: "INSUFFICIENT_HIGH_WEIGHT_EVIDENCE",
             high_weight_with_evidence: highWeightWithEvidence };
  }

  // Weighted sum. The score is an INTERNAL AID, never surfaced as a market fact.
  const comparable_score = (Object.keys(COMPARABLE_WEIGHTS) as ComparableDimension[])
    .reduce((acc, d) => acc + COMPARABLE_WEIGHTS[d] * clamp01(dims[d].score), 0);

  // Rule: missing evidence => lower confidence, not assumptions.
  // Overall confidence is the floor of dimension confidences weighted toward high-weight dims.
  const overall_confidence = deriveConfidenceFloor(dims, COMPARABLE_WEIGHTS);

  return { rankable: true, comparable_score, weights: COMPARABLE_WEIGHTS,
           overall_confidence, dimensions: dims };
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
```

`deriveConfidenceFloor` (impl detail) maps the weakest-evidence high-weight dimension to the overall label using the spec's confidence scale (`confirmed 0.90–1.00 … unsupported 0.01–0.29 … na`), so an unsupported high-weight dimension drags the whole comparable to at most `speculative`. The score is *displayed with its label "advisory — internal aid, not a market fact"* in the UI and in any export (§24.3 comparable-matrix quality rule).

---

## 5. Decision Frames for what to build (§24.2) — all 7 frames

The spec defines seven decision frames across pages 42–43. Reproduced exactly (when-to-use + system action), then given the concrete system mechanics this module implements.

| Decision | When to use (verbatim) | System action (verbatim) | Implemented mechanics (beyond spec) |
|----------|------------------------|---------------------------|--------------------------------------|
| **Prototype now** | High studio fit, feasible scope, clear player fantasy, available internal assets/code, and testable differentiator. | Create prototype task and research pack. | Spawns a prototype task (engine-tagged, time-boxed) + triggers a §24.3 research-pack export job; links internal-leverage assets/code. |
| **Research deeper** | Exciting but missing evidence: unknown player loop, unclear market, inaccessible sources, or weak comparables. | Add open questions and targeted research jobs. | Writes explicit `open_questions[]` onto the dossier and enqueues targeted research jobs (per missing field / NA reason). |
| **Watch market** | Good reference but timing/competition/feasibility is uncertain. | Track refresh signals and competitor updates. | Subscribes the game's mutable signals to scheduled refresh (§7 cadence); adds competitor-update watch on launch/attention signals. |
| **Archive reference** | Interesting but not aligned with current projects or studio strengths. | Keep dossier searchable; no active tracking. | Sets dossier `tracking = off`; signals stop refreshing; dossier remains in exact/full-text/semantic search and graph. |
| **Avoid for now** | High legal/creative similarity risk, impossible scope, platform mismatch, weak audience fit, or unsupported premise. | Record reason so the same idea is not repeatedly re-proposed. | Persists an `avoid_reason` record keyed to the idea/entity; intake + analyst suppress re-proposal and surface the prior reason. |
| **Use as asset/code reference** | The game is not a market target, but a system/art/UX element is useful. | Create inspiration edge to asset/code/project. | Creates an approved (human-gated) inspiration edge into the internal asset/code/project library. |
| **Use as negative reference** | The game demonstrates a failure mode to avoid. | Link to lessons and verifier-supported reception evidence. | Links the dossier to a `lessons` record; the linked reception evidence must be verifier-supported (not isolated comments). |

**Cross-frame guardrails:**
- A frame is a *human-approved* decision recorded in the **decision log** (§24.3); the analyst may *propose* a frame but cannot finalize canonical truth.
- **Avoidance framing rule (§24):** the **Avoid for now** reason must not be high-level genre saturation alone — it must cite a concrete scope, legal-similarity, platform, audience, or premise failure. The verifier rejects an `avoid_reason` whose only basis is saturation.
- **Prototype now** and **Use as asset/code reference** both produce edges/tasks into the internal library and so require the same human-approval gate the rest of the system uses for inspiration edges.

---

## 6. Storage model (implementation choice beyond spec, grounded in §11 claims model)

§11 lists `market_signals`, comparables, and inspiration edges among the schema's responsibilities but does not give their DDL blocks (only `source_items`, `entities`, `claims`, `claim_sources`, `game_dossiers`, `assets`, `code_blocks` are spelled out). The following DDL is a proposal that inherits the spec's claim invariants (`first_seen_at`, `last_verified_at`, `stale_after`, confidence labels, NA codes) and the owned-vs-public boundary.

```sql
-- One row per sourced, dated, tier-ranked market signal. Public store only.
-- Owned Steamworks analytics live in a SEPARATE access-controlled table (see below).
CREATE TABLE market_signals (
  id              UUID PRIMARY KEY,
  game_id         UUID NOT NULL,                 -- entity (game) this signal describes
  signal_class    TEXT NOT NULL CHECK (signal_class IN (
                    'identity','attention','store','player',
                    'launch','comparable','risk','opportunity')), -- the 8 classes, §10
  metric          TEXT NOT NULL,                 -- e.g. 'current_players','price','review_velocity'
  value_json      JSONB,                         -- typed value or NULL when NA
  na_code         TEXT CHECK (na_code IN (       -- full §p.4 NA reason code set (7); NULL when value present
                    'NA_UNKNOWN','NA_NOT_APPLICABLE','NA_PERMISSION_REQUIRED',
                    'NA_RATE_LIMITED','NA_BLOCKED_BY_TERMS',
                    'NA_SOURCE_CONFLICT','NA_USER_PRIVATE')),
  source_tier     TEXT NOT NULL CHECK (source_tier IN (
                    'official','platform','press','community','social','derived')),
  confidence      TEXT NOT NULL CHECK (confidence IN (
                    'confirmed','very_likely','likely','speculative','unsupported','contradicted','na')),
  is_hypothesis   BOOLEAN NOT NULL DEFAULT FALSE, -- analyst-labeled hypotheses, never facts
  sentiment_basis TEXT CHECK (sentiment_basis IN ('sample','pattern')), -- reception rule, §24
  source_item_id  UUID REFERENCES source_items(id),  -- provenance; required for non-derived facts
  first_seen_at   TIMESTAMPTZ NOT NULL,
  last_checked_at TIMESTAMPTZ NOT NULL,          -- refreshability mandate
  stale_after     TIMESTAMPTZ NOT NULL,          -- computed from §7 cadence / Appendix C
  CHECK (value_json IS NOT NULL OR na_code IS NOT NULL) -- never blank: a value OR an NA reason
);

-- Comparable edges. Enforces §10 similarity/difference basis + §24.1 evidence gate.
CREATE TABLE comparables (
  id                  UUID PRIMARY KEY,
  subject_game_id     UUID NOT NULL,    -- the idea/game under study
  comparable_game_id  UUID NOT NULL,    -- the reference game
  similarity_basis    TEXT NOT NULL,    -- §10: REQUIRED
  difference_basis    TEXT NOT NULL,    -- §10: REQUIRED ("comparable by camera & loop, not by scale")
  comparable_score    NUMERIC(4,3),     -- [0,1] §24.1; advisory only, never a market fact
  weights_json        JSONB NOT NULL,   -- frozen §24.1 weight vector used (auditable/reproducible)
  dimensions_json     JSONB NOT NULL,   -- per-dimension {score, reason, evidence[], confidence}
  rankable            BOOLEAN NOT NULL,  -- false when <2 high-weight dims have evidence
  confidence          TEXT NOT NULL,
  first_seen_at       TIMESTAMPTZ NOT NULL,
  last_checked_at     TIMESTAMPTZ NOT NULL,
  stale_after         TIMESTAMPTZ NOT NULL,
  UNIQUE (subject_game_id, comparable_game_id)
);

-- Recorded "Avoid for now" reasons so the same idea is not re-proposed (§24.2).
CREATE TABLE avoid_reasons (
  id            UUID PRIMARY KEY,
  entity_key    TEXT NOT NULL,   -- normalized idea/entity key
  reason        TEXT NOT NULL,   -- must NOT be saturation alone (§24 avoidance rule)
  basis         TEXT NOT NULL CHECK (basis IN (
                  'legal_similarity','scope','platform_mismatch','audience_fit','unsupported_premise')),
  decided_by    TEXT NOT NULL,   -- human approver
  decided_at    TIMESTAMPTZ NOT NULL
);
```

**Owned Steamworks analytics** (wishlists, UTM, conversions) are *not* stored in `market_signals`. Per [S18]/[S19] they live in a separate, access-controlled table whose rows are read-only, opt-in, and excluded from any model prompt unless the data-boundary policy permits — the public consumer sees `NA_PERMISSION_REQUIRED`.

---

## 7. Signal weighting and refresh cadence

### 7.1 Source-tier weighting precedence (§24 signal-weighting rule)

The spec mandates a strict, *visible and adjustable* precedence with **no black-box score without explanation**:

1. **Official / platform data outranks social noise.**
2. **Repeated player-review themes outrank isolated comments.** (Encoded via `sentiment_basis = 'pattern'` outranking `'sample'`; a "pattern" requires a velocity/volume basis the verifier can check.)
3. **Own Steamworks analytics outrank public guesses — for owned apps only**, and only when authorized.

Tie-break / conflict policy (implementation choice beyond spec): on contradicting signals, the higher source tier wins and the lower-tier signal is retained with a `contradiction` link rather than discarded — preserving uncertainty as a feature. Attention signals are explicitly *"volatile, source-tiered, and not equivalent to sales"* (§24) and are never promoted to a demand/sales claim.

### 7.2 Refresh cadence (§24 refresh-cadence rule, calibrated by Appendix C)

§24 gives the volatility-driven cadence; Appendix C (page 44) gives the per-field freshness windows used to compute `stale_after = last_checked_at + window`.

| Signal / field | §24 cadence | Appendix C freshness window | Reason (Appendix C) |
|----------------|-------------|------------------------------|----------------------|
| Current players | daily | **1–24 hours** | Volatile activity metric. |
| Review count | (near launch fast) | **7–30 days** | Fast near launch, slower later. |
| Price / discount | weekly | **24 hours – 7 days** | Sales change frequently. |
| Tags | monthly cluster | **30 days** | Discovery metadata can change. |
| Release date (pre-launch) | weekly near launch | **7–30 days** | Dates can slip. |
| Release date (post-launch) | — | **no routine expiry** | Stable once platform-confirmed. |
| YouTube stats | — | **24 hours – 7 days** | Attention metrics update. |
| X engagement | — | **1–24 hours** | Volatile and access-tier dependent. |
| Internal files | — | **on hash change** | Local truth changes when file changes. |
| Legal / API docs | — | **30–90 days** | Platform docs change; verify before shipping. |
| Genre clusters | monthly | (derive 30 days) | Slow-moving structure. |

Refresh jobs are scheduled on the Postgres-backed queue (pg-boss): each mutable signal's `stale_after` drives a priority-laned, idempotent refresh job with jittered backoff; a refresh that fails on rate limit sets `NA_RATE_LIMITED` rather than reusing a stale value silently. **Watch market** dossiers subscribe to these refresh jobs; **Archive reference** dossiers unsubscribe (no active tracking). Staleness is rendered in the UI (stale warning badge, alongside confidence badge, source count, `last_checked_at`, NA reason, policy boundary, verifier status) and is carried into exported dossiers (§24).

---

## 8. Research Pack Export Contents (§24.3) — all 8 sections

The spec defines exactly eight export sections, each with contents and a quality rule. Reproduced verbatim.

| Export section | Contents (verbatim) | Quality rule (verbatim) |
|----------------|---------------------|--------------------------|
| **Executive brief** | One-page blunt summary of the market/design finding. | No unsupported claims; every metric dated. |
| **Game dossier set** | Approved dossiers and draft candidates in the segment. | Each field has evidence/NA state. |
| **Comparable matrix** | Similarity dimensions and reasons. | Scores are advisory, not truth. |
| **Signal table** | Mutable market/reception signals with freshness. | Stale warnings included. |
| **Prototype recommendations** | Small tests that validate the opportunity. | Engine-specific and time-boxed. |
| **Internal leverage** | Assets/code/systems already available. | Links to internal library. |
| **Risks and unknowns** | Policy, scope, market, technical, creative, legal, and evidence gaps. | Open questions are explicit. |
| **Decision log** | What the studio decided and why. | Approval and rationale preserved. |

### 8.1 Export quality gate (verifier-enforced)

Export is **blocked** unless every quality rule passes. The verifier (adversarial; rewarded for blocking false confidence) runs as the export gate and produces a structured verifier report. Mapping of quality rule → verifier finding type:

| §24.3 rule | Verifier check | Blocking finding type |
|------------|----------------|------------------------|
| Executive brief: no unsupported claims, every metric dated | every numeric/factual statement has `claim_id` + date | `unsupported_claim`, `stale_data` |
| Dossier set: each field has evidence/NA state | no blank fields; NA carries a reason code | `unsupported_claim`, `schema_error` |
| Comparable matrix: scores advisory | matrix labels scores "advisory — internal aid"; never "market fact" | `source_mismatch` |
| Signal table: stale warnings included | any `now > stale_after` row carries a visible stale flag | `stale_data` |
| Prototype recs: engine-specific & time-boxed | each rec names an engine (Godot/Unity/Roblox) and a time box | `schema_error` |
| Risks & unknowns: open questions explicit | `open_questions[]` non-empty where evidence gaps exist | (advisory) |
| Decision log: approval + rationale preserved | each decision has approver + rationale | `schema_error` |

The verifier prefers `unsupported`/`NA` over plausible unsupported prose; a `rejected` verdict halts export, `needs_review` surfaces approval blockers for the human, and only `supported` releases the pack. The export carries the verifier report alongside it so the reader sees what was checked.

### 8.2 Export shape (implementation choice beyond spec)

```ts
interface ResearchPack {
  generated_at: string;            // ISO; every metric inside is independently dated
  segment: string;                 // genre/tag/platform segment this pack covers
  executive_brief: { summary: string; cited_metrics: DatedMetric[] };
  dossier_set: GameDossierRef[];   // approved + draft candidates, each field evidence/NA-stated
  comparable_matrix: ComparableRow[]; // advisory scores + per-dimension reasons
  signal_table: SignalRow[];       // mutable signals with last_checked_at + stale flag
  prototype_recommendations: { engine: "godot"|"unity"|"roblox"; test: string; time_box: string }[];
  internal_leverage: { kind: "asset"|"code"|"system"; ref: string; reuse_notes: string }[];
  risks_and_unknowns: { category: "policy"|"scope"|"market"|"technical"|"creative"|"legal"|"evidence"; note: string }[];
  open_questions: string[];        // explicit, per risks-and-unknowns rule
  decision_log: { decision: DecisionFrame; rationale: string; approver: string; decided_at: string }[];
  verifier_report: VerifierReport; // §App.B; gates release
}
type DecisionFrame =
  | "prototype_now" | "research_deeper" | "watch_market" | "archive_reference"
  | "avoid_for_now" | "use_as_asset_code_reference" | "use_as_negative_reference";
```

---

## 9. End-to-end flow (how it fits together)

1. **Signals captured** by adapters (Steam public, YouTube metadata, web Readability where permitted) → normalized into `market_signals` with `source_tier`, confidence, freshness, NA reasons. Owned Steamworks data is routed to the separate access-controlled store.
2. **Market Analyst** (provider-agnostic) loads only allowed sources, performs the smallest necessary analysis, emits `market_signal` drafts, **labeled hypotheses**, and comparable links — attaching uncertainty, NA reasons, and source IDs. It never invents sales/revenue.
3. **Comparables scored** via §24.1 formula; un-rankable when the ≥2-high-weight-evidence gate fails; score is advisory only.
4. **Human reviews** in the approval UI; the **verifier** flags unsupported claims, stale data, weak comparables, missing NA, contradictions, and policy risks.
5. **Decision frame chosen** (§24.2) and written to the **decision log** with approver + rationale; frame drives system action (prototype task, research jobs, refresh subscription, inspiration edge, avoid-reason record, lessons link).
6. **Research pack exported** (§24.3) only after the verifier quality gate passes; staleness and advisory labels travel with the pack.

---

## Open questions / TODO

- **"High-weight dimension" definition (§24.1).** The spec says "at least two high-weight dimensions" but never enumerates them. This doc proposes weight ≥ 0.12 (mechanic, player-fantasy, genre-tag-overlap). **Confirm with Joel** whether the cutoff should instead be the top-N by weight (e.g. top 4 ≥ 0.10) or an explicit named set.
- **`market_signals` / `comparables` DDL is a proposal.** §11 names these tables but gives no DDL. The schema in §6 must be reconciled with the canonical migrations in `packages/db` (the data-model planning doc owns the final DDL); confirm column names and the owned-Steamworks separation table design there.
- **Sub-score derivation per dimension.** The spec mandates each dimension carry a score + reason but does not specify *how* a `[0,1]` similarity sub-score is computed (e.g. tag Jaccard for `genre_tag_overlap`, embedding cosine for `mechanic_similarity`). The retrieval/embeddings doc (§12) should define these; flagged as a dependency.
- **Confidence-floor mapping.** `deriveConfidenceFloor` mapping numeric weighted confidence to the §page-4 label scale is an implementation choice; needs a unit-tested rule table.
- **Genre-cluster monthly refresh vs Appendix C.** §24 says "genre clusters monthly" but Appendix C has no genre-cluster row; the 30-day window here is inferred. Confirm.
- **"Watch market — competitor updates."** Mechanism for detecting *competitor* updates (vs the watched game's own signal refresh) is unspecified; likely a saved search/segment subscription — define in the jobs/scheduling doc (§19.2).
- **Eval coverage.** The Settings screen mentions a "run eval suite"; add Market-Analyst-specific evals that assert no fabricated sales numbers and correct NA-code emission under rate-limit/permission failures.
