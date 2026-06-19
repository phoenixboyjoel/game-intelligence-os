# Mission, Principles & Correctness Model

**Source:** Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1 (June 14, 2026).
Derived from §1 "Product Mission and Non-Negotiable Principles" (pp. 3–4), §1.1 "Product Requirements" (p. 3), §2 "Correctness Model and Evidence Philosophy" (p. 4), the claims DDL in §11 "Data Model and Storage Architecture" (p. 19), the Verifier agent spec in §7 (p. 14) plus the Verifier prompt and report schema in §25 Appendix A/B (p. 44), and the "Final Build Philosophy" / "Final rule" (p. 47). Page 1 (Purpose, Core contract, Implementation stance) and page 2 (Executive Summary) supply the framing.

**Serves requirement IDs:** PR-001, PR-002, PR-003, PR-004, PR-005, PR-006, PR-007, PR-008, PR-009 (full table below). This is the root planning document; every downstream doc inherits the principles and correctness primitives defined here.

---

## 1. Mission

> The Game Intelligence OS exists to transform scattered creative references into durable, auditable studio knowledge. It studies games the studio likes, games the studio might build, mechanics worth prototyping, markets worth watching, and assets/code already available internally. (Spec §1, p. 3)

The system is Phoenix Feather Studios' **research memory, design compass, market radar, and implementation library**. It ingests links, posts, screenshots, videos, game pages, notes, local project files, assets, and code; it researches and verifies games; it builds source-cited dossiers; it studies market spaces; and it connects external inspiration to Phoenix Feather Studios projects in Godot, Unity, and Roblox (Spec p. 1, Purpose).

### 1.1 Core contract (verbatim intent, p. 1)

The system **optimizes for correctness over pleasing prose**. Four clauses are load-bearing and recur in every component:

1. Unknown information is **NA with a reason code** — never a blank, never invented.
2. **Interpretations are labeled** — separated from facts.
3. **Factual claims cite stored evidence** — a claim with no retrievable source is not canonical.
4. **Agents propose patches; humans approve canonical truth.**

### 1.2 Implementation stance (p. 1)

Use **official APIs, local read-only indexers, structured outputs, provider adapters, and platform-aware source policies**. Do **not** build the foundation by automating consumer chat pages or scraping against terms.

> **Implementation choice (beyond spec):** the locked architecture realizes this stance as a Tauri 2 desktop app (Rust shell) hosting a React 19 + TypeScript + Vite + Tailwind v4 frontend; a TypeScript core/orchestration layer with provider adapters; a Python worker fleet for ingestion/extraction/parsing/embeddings/agents; PostgreSQL + pgvector; and pg-boss for the durable job queue. These choices are detailed in the architecture docs and do not alter any requirement on this page.

### 1.3 What the product is — and is not (Executive Summary, p. 2)

> The application must not be a chatbot that summarizes a pile of links. It is a claim ledger, source archive, studio memory, market radar, asset library, code catalog, and design analysis tool.

The Executive Summary (p. 2) gives a more granular canonical input list than the page-1 Purpose: the system "captures the flood of inspiration that arrives through **tweets, videos, screenshots, Steam pages, itch pages, Roblox experiences, articles, code snippets, local assets, Godot scenes, Unity prefabs, and unfinished prototypes.**" This expanded enumeration (itch pages, Roblox experiences, Godot scenes, Unity prefabs, unfinished prototypes) is the authoritative intake surface for PR-001 and the source adapters/engine indexers.

Every factual claim must answer four questions, and the data model exists to make these answerable for any field at any time:

| Question | Answered by |
|---|---|
| What is being claimed? | `claim_text` / `normalized_value` |
| Which source supports it? | `claim_sources` (with quote/pointer + relationship) |
| How confident are we? | `confidence` label + `confidence_score` |
| When should it be checked again? | `stale_after` (relative to `last_verified_at`) |

## 2. The Four Personalities

The spec assigns the system four explicit personalities (§1, p. 3). They are not modules — they are lenses every feature must satisfy simultaneously.

| Personality | Spec definition (p. 3) | Operational consequence for the build |
|---|---|---|
| **Research lab** | "investigates games and markets" | Bounded research agents dispatch against official APIs and tiered sources; produces drafts, never silent canonical writes. |
| **Evidence ledger** | "preserves sources and provenance" | Every `source_item` is stored with raw payload, snapshot, content hash, and access status *before* any synthesis runs. Nothing is lost. |
| **Design library** | "converts observations into reusable lessons" | Interpretive claims (loop quality, player fantasy, design lessons) are first-class, labeled, and reusable — distinct from facts. |
| **Implementation bridge** | "maps those lessons to Godot, Unity, Roblox, internal assets, and reusable code" | The inspiration graph (PR-006) links external mechanics/styles/risks to internal projects/assets/code, with edges carrying evidence and approval state. |

## 3. The Eight Non-Negotiable Principles

These are reproduced verbatim from the principles table (§1, p. 3) with their operational meaning, then expanded into the concrete enforcement point in the system. The "Enforcement" column is the build-ready obligation; where it goes beyond the spec's wording it is labeled.

| # | Principle | Operational meaning (spec, p. 3) | Enforcement point |
|---|---|---|---|
| P1 | **Evidence before synthesis** | Store source items before summaries. Dossiers are composed from claims that point back to sources. | Ingestion persists a `source_item` (PR-001) before any agent runs; dossier composition reads only from `claims` + `claim_sources`. A dossier is a *view*, never the source of truth. |
| P2 | **Agents propose; humans approve** | Agent outputs land as drafts or patches. Canonical truth changes through review. | All agent writes target draft/patch tables; promotion to canonical requires explicit human approval recorded in an approvals/audit trail. **Implementation choice (beyond spec):** approval is a Tauri-UI action gated by the API write path. |
| P3 | **NA is valid** | Blank fields are defects. Unknown values become NA with reason codes. | Schema validation (PR-003) rejects a dossier with empty required fields; a field is either a scored claim or `NA` + one of the seven reason codes (§6). |
| P4 | **Facts and interpretations are separate** | Release dates and platforms are facts. Market opportunities and design lessons are interpretations. | `claims.claim_type` partitions the claim space into factual / interpretive / predictive / internal (§7). The UI renders facts and interpretations in visually distinct lanes. |
| P5 | **Refreshability is mandatory** | Mutable fields such as price, current players, tags, reviews, and engagement require timestamps and stale windows. | Every mutable claim carries `last_verified_at` (the spec's `last_checked_at`) and `stale_after`; the Refresh Agent re-checks stale fields and proposes patches (never overwrites approved truth). |
| P6 | **Slow correctness beats fast breadth** | Build one reliable path before adding many fragile sources. | The phased roadmap (Executive Summary, p. 2) is binding: Phase 0 evidence ledger → Phase 1 one reliable game page → cited dossier → Phase 2 multi-source research → Phase 3 index local studio assets and code → Phase 4 map inspiration to implementation → Phase 5 market radar + stale signals → Phase 6 hardening (security, evals, collaboration, operations). No fragile source is added before the reliable path works (echoes "Final Build Philosophy," p. 47). |
| P7 | **Private studio data is protected** | Local code/assets are read-only indexed and external upload is opt-in. | The Rust file walker is **read-only** (PR-005 acceptance: *no project file changes after scan*); any external upload of private data is explicit opt-in. Secrets never enter prompts, traces, logs, or responses. |
| P8 | **Provider independence** | OpenAI, Claude, local models, and future providers sit behind one adapter interface. | PR-008: all LLM tasks route through provider adapters; **no agent depends directly on one SDK**. local/future providers slot behind the same interface. **Implementation choice (beyond spec):** the build is Claude-first, OpenAI second. The spec text lists OpenAI first in both the p. 3 principle and the p. 5 provider row and states no provider ordering; the Claude-first order is a locked architecture decision, not a spec requirement. |

## 4. Product Requirements (PR-001 .. PR-009)

Verbatim from the §1.1 Product Requirements table (p. 3). Priority uses RFC-2119 force as the spec states it (MUST / SHOULD). The acceptance column is the spec's stated acceptance criterion and is the contract a feature must pass.

| ID | Requirement | Priority | Specification | Acceptance |
|---|---|---|---|---|
| **PR-001** | Universal intake | **MUST** | Paste URL / upload screenshot / drop file / add note / register project path in one inbox. | A `source_item` exists immediately. |
| **PR-002** | Tracked game catalog | **MUST** | Resolve games to canonical entities with aliases and external IDs. | Duplicate names merge or flag ambiguity. |
| **PR-003** | Dossier generation | **MUST** | Create complete dossiers with NA for unknowns. | Schema validation passes. |
| **PR-004** | Verifier queue | **MUST** | Unsupported / stale / contradicted / policy-risk outputs enter review. | User can resolve findings. |
| **PR-005** | Asset/code indexing | **MUST** | Index Godot, Unity, Roblox projects read-only. | No project file changes after scan. |
| **PR-006** | Inspiration graph | **SHOULD** | Map external mechanics / styles / risks to internal projects / assets / code. | Edges show evidence and approval state. |
| **PR-007** | Market radar | **SHOULD** | Track comparable games, tags, releases, reception, attention, and own-game analytics where authorized. | Signals show source / freshness / confidence. |
| **PR-008** | Provider abstraction | **MUST** | LLM tasks route through provider adapters. | No agent directly depends on one SDK. |
| **PR-009** | Revision history | **MUST** | Dossiers and claims are versioned. | Field diffs are inspectable. |

**Reading the priorities:** six MUSTs define the irreducible core (intake, catalog, dossier, verifier, read-only indexing, provider abstraction, versioning); two SHOULDs (inspiration graph, market radar) are high-value but follow the reliable path per P6. PR-008 and PR-005 are also direct expressions of principles P8 and P7 respectively — they are listed both as principles and as testable requirements.

## 5. The Correctness Model

> The most important data object is not a game. It is **evidence**. Games, mechanics, market analyses, inspiration links, and implementation recommendations are built on source items and claims. **A claim is any statement that could be wrong.** (Spec §2, p. 4)

The application **preserves uncertainty as a feature** and must not hide unknowns behind confident language. The dossier is "a formatted view over claims; it is not the source of truth by itself" (p. 4).

### 5.1 The 7-level confidence ladder

Reproduced verbatim from the confidence table (§2, p. 4). Scores are stored in `claims.confidence_score` (NUMERIC) and the label in `claims.confidence` (TEXT). `NA` is a label, not a score — it sets `confidence_score = NULL` and requires an `na_reason`.

| Label | Score range | Meaning (spec) |
|---|---|---|
| `confirmed` | 0.90–1.00 | Official, first-party, platform API, or internal parse; no known contradiction. |
| `very_likely` | 0.75–0.89 | Multiple strong sources but not direct official, or not freshly verified. |
| `likely` | 0.60–0.74 | Partially supported but limited by age, ambiguity, or source quality. |
| `speculative` | 0.30–0.59 | Inference or hypothesis; **must be labeled**. |
| `unsupported` | 0.01–0.29 | No sufficient evidence; can be a draft note but **not canonical fact**. |
| `contradicted` | 0.00 | Reliable sources disagree; **requires review**. |
| `NA` | not scored | Unknown, inaccessible, not applicable, blocked, or intentionally not collected. |

**Canonical-promotion rule (derived from the table's "Meaning" column):** only `confirmed`, `very_likely`, and `likely` claims may become canonical facts; `speculative` must be visibly labeled; `unsupported` may exist only as a draft note; `contradicted` and any `NA_SOURCE_CONFLICT` route to the Verifier queue (PR-004) before anything is promoted.

### 5.2 The 7 NA reason codes

Reproduced verbatim from the NA-code table (§2, p. 4). When `confidence = NA`, exactly one of these is stored in `claims.na_reason`. A blank field with no code is a defect (P3).

| Code | Meaning (spec) |
|---|---|
| `NA_UNKNOWN` | The information may exist but was not found. |
| `NA_NOT_APPLICABLE` | The field does not apply. |
| `NA_PERMISSION_REQUIRED` | Requires account, owner access, OAuth scope, or private analytics. |
| `NA_RATE_LIMITED` | Could not fetch due to rate limit. |
| `NA_BLOCKED_BY_TERMS` | The desired collection method is not allowed or too risky. |
| `NA_SOURCE_CONFLICT` | Sources conflict and require human resolution. |
| `NA_USER_PRIVATE` | User settings prevent extraction or upload. |

### 5.3 The 6 source tiers (Tier 0 .. Tier 5)

Reproduced verbatim from the tier table (§2, p. 4). Tier governs the *maximum* confidence a single source can justify and how a claim may be used. Stored per source (e.g., a `tier` attribute on `source_items` / `claim_sources`).

| Tier | Use (spec) |
|---|---|
| **Tier 0** | Internal primary: local files, own analytics, approved human notes. |
| **Tier 1** | External primary: official site, store page, platform API, developer post, press kit. |
| **Tier 2** | Platform-derived: IGDB, Steam public signals, YouTube metadata, X API metadata. |
| **Tier 3** | Reputable secondary: interviews, games press, talks, postmortems. |
| **Tier 4** | Community: reviews, forums, comments, wiki pages; useful for sentiment, weak for fact. |
| **Tier 5** | Model inference: useful for hypotheses, **never canonical fact alone**. |

**Tier → confidence coupling (derived; not a stated spec rule — see Open Questions, "Tier → max-confidence enforcement"):** the Verifier *should treat* the following as the working coupling — `confirmed` is justified only by Tier 0 or Tier 1 (or an internal parse); Tier 4 supports sentiment/interpretive claims, not standalone facts; Tier 5 (model inference) is never the sole support for a canonical fact and at most seeds a `speculative` claim. The specific tier-number-to-confidence mapping is inferred from the tier table's "Use" wording, not stated by the spec; whether these are hard Verifier constraints or advisory heuristics is flagged in Open Questions.

### 5.4 The claim taxonomy

Verbatim from §2 (p. 4). Stored in `claims.claim_type`. This is the machine-level expression of principle P4 (facts vs interpretations separate).

| `claim_type` | Definition (spec) | Spec examples |
|---|---|---|
| `factual` | Statements that are objectively checkable against evidence. | platform, developer, release date, price, current player count, tag, update cadence |
| `interpretive` | Judgments / readings that depend on analysis. | player fantasy, loop quality, market opportunity, engine feasibility |
| `predictive` | Forward-looking statements about the future. | future demand, prototype potential |
| `internal` | Statements about Phoenix Feather Studios' own holdings. | whether the studio already has matching code or assets |

**Default confidence ceilings (derived; not a stated spec rule — see Open Questions, "Tier → max-confidence enforcement"):** as a working heuristic, `factual` claims should target `confirmed`/`very_likely` from Tier 0–2; `interpretive`/`predictive` claims are typically `speculative`–`likely` and must be labeled; `internal` claims reach `confirmed` only when backed by a Tier 0 read-only index parse. The specific tier-number ranges are inferred from §5.3 and are not asserted by the spec; treat them as advisory until confirmed (see Open Questions).

### 5.5 Per-claim metadata contract

Every claim — regardless of type — stores the full set below. This is taken directly from §2 ("Every claim stores confidence, sources, verifier status, `first_seen_at`, `last_verified_at`, `stale_after`, and contradiction links", p. 4) and reconciled with the representative `claims` DDL in §11 (p. 19).

```sql
-- §11 representative DDL (p. 19), annotated against the §2 metadata contract.
CREATE TABLE claims (
  id                UUID PRIMARY KEY,
  subject_entity_id UUID REFERENCES entities(id),
  claim_type        TEXT NOT NULL,   -- factual | interpretive | predictive | internal  (§2 taxonomy)
  claim_text        TEXT NOT NULL,   -- "what is being claimed"
  normalized_value  JSONB,           -- machine-comparable value (for facts / freshness diffs)
  confidence        TEXT NOT NULL,   -- confirmed|very_likely|likely|speculative|unsupported|contradicted|NA
  confidence_score  NUMERIC,         -- 0.00-1.00 per ladder; NULL when confidence = NA
  na_reason         TEXT,            -- one of the 7 NA codes; required iff confidence = NA
  verifier_status   TEXT,            -- supported | needs_review | rejected  (Verifier verdict, §25 App. B)
  first_seen_at     TIMESTAMPTZ,     -- when this claim first entered the ledger
  last_verified_at  TIMESTAMPTZ,     -- spec's last_checked_at; anchor for staleness (P5)
  stale_after       TIMESTAMPTZ      -- recheck deadline; past this the claim is stale (P5)
);

-- Sources + relationships (§11, p. 19) — answers "which source supports it" and carries contradiction links.
CREATE TABLE claim_sources (
  claim_id         UUID REFERENCES claims(id),
  source_item_id   UUID REFERENCES source_items(id),
  relationship     TEXT CHECK (relationship IN ('supports','contradicts','mentions','context')),
  quote_or_pointer TEXT,
  PRIMARY KEY (claim_id, source_item_id, relationship)
);
```

**Contradiction links** are modeled as `claim_sources` rows with `relationship = 'contradicts'` (a source that disagrees with the claim). A claim with any `contradicts` row, or two `supports` rows whose `normalized_value` disagree, is `contradicted` (score 0.00) and is forced into the Verifier queue (PR-004) with `na_reason = NA_SOURCE_CONFLICT` where resolution requires a human.

> **Implementation choice (beyond spec):** the shared zod / JSON Schema in `packages/shared` (`claim` schema) mirrors this table exactly so the Python workers and the TS core validate the identical contract. The spec presents the SQL as "representative … finalized through migrations" (p. 19); the canonical migration lives in `packages/db` and may add NOT NULL / CHECK constraints (e.g., `na_reason` required when `confidence='NA'`, `confidence_score` range checks) that the prose only implies.

The metadata contract as a TS type used across the orchestration layer:

```ts
// packages/shared — claim contract (mirrors §2 p.4 + §11 p.19)
export type ClaimType = 'factual' | 'interpretive' | 'predictive' | 'internal';

export type Confidence =
  | 'confirmed' | 'very_likely' | 'likely'
  | 'speculative' | 'unsupported' | 'contradicted' | 'NA';

export type NaReason =
  | 'NA_UNKNOWN' | 'NA_NOT_APPLICABLE' | 'NA_PERMISSION_REQUIRED'
  | 'NA_RATE_LIMITED' | 'NA_BLOCKED_BY_TERMS' | 'NA_SOURCE_CONFLICT'
  | 'NA_USER_PRIVATE';

export type VerifierStatus = 'supported' | 'needs_review' | 'rejected';
export type SourceTier = 0 | 1 | 2 | 3 | 4 | 5;
export type ClaimSourceRelationship = 'supports' | 'contradicts' | 'mentions' | 'context';

export interface ClaimSource {
  sourceItemId: string;
  relationship: ClaimSourceRelationship;
  quoteOrPointer: string | null;
}

export interface Claim {
  id: string;
  subjectEntityId: string;
  claimType: ClaimType;
  claimText: string;
  normalizedValue: unknown | null;
  confidence: Confidence;
  confidenceScore: number | null;   // null iff confidence === 'NA'
  naReason: NaReason | null;         // required iff confidence === 'NA'
  verifierStatus: VerifierStatus | null;
  sources: ClaimSource[];            // 'contradicts' rows = contradiction links
  firstSeenAt: string;               // ISO timestamp
  lastVerifiedAt: string | null;     // spec's last_checked_at
  staleAfter: string | null;
}
```

### 5.6 The Verifier and `verifier_status`

The Verifier is the principle of "false-confidence protection" made into an agent. Its mission (§7, p. 14): *"Adversarially check citations, NA, contradictions, stale data, policy risks, and overconfidence."* Its guardrail: *"Prefer unsupported/NA over plausible unsupported text."* The Verifier prompt (§25 App. A, p. 44) instructs it to *"Be adversarial. Protect the studio from false confidence."*

The Verifier emits a report (§25 App. B, p. 44) whose top-level `verdict` is one of `supported | needs_review | rejected` — these are the values stored in `claims.verifier_status`. Findings carry a `finding_type`. The spec (Appendix B, p. 44) lists only the six `finding_type` enum values; the right-hand rationale column below is **derived** authored interpretation, not spec text:

| `finding_type` (spec, p. 44) | Why it routes to the Verifier queue / PR-004 (derived rationale, not spec text) |
|---|---|
| `unsupported_claim` | A factual claim lacks sufficient cited evidence. |
| `contradiction` | Reliable sources disagree (`contradicted`, score 0.00). |
| `policy_risk` | Collection method is blocked-by-terms or risky. |
| `schema_error` | Dossier fails schema validation (PR-003). |
| `stale_data` | A mutable field is past its `stale_after` (P5). |
| `source_mismatch` | A cited source does not actually support the claim. |

Recommended actions per finding: `approve | reject | mark_na | request_source | refresh | edit | merge_duplicate`. The Verifier writes a report and blockers; it **never** creates canonical truth and **never** blocks unrelated sources on failure (§7 failure-response, p. 14) — consistent with P2.

## 6. Final Build Philosophy

Verbatim intent from §"Final Build Philosophy" (p. 47):

> The correct first milestone is **not** a magical all-knowing research agent. The correct first milestone is **a reliable evidence ledger that never loses a source**. The second milestone is **one narrow, excellent dossier pipeline**. The third milestone is **a verifier that protects the studio from unsupported confidence.** Once these foundations work, the system can safely expand into market radar, asset/code intelligence, inspiration graphs, and project planning.

The system should become Phoenix Feather Studios' **memory**: it remembers what inspired an idea, what evidence supported it, what the studio already had, what was missing, what was uncertain, what changed later, and why a decision was made (p. 47).

### Final rule (verbatim, p. 47)

> **When in doubt, store the evidence, mark the uncertainty, and make the verifier harsh.**

This rule resolves every ambiguity in this document and every downstream design decision: prefer storing more evidence over less, prefer `NA`+reason over a guess, and prefer a `needs_review`/`rejected` verdict over a `supported` one when support is thin.

## Open questions / TODO

- **NA vs. confidence-label dual representation.** `NA` appears both as a confidence label (§2 ladder) and as a separate set of reason codes. The contract above treats `confidence='NA'` + required `na_reason` as the canonical encoding (`confidence_score = NULL`). Confirm the migration in `packages/db` enforces "`na_reason` is NOT NULL iff `confidence='NA'`" and "`confidence_score` is NULL iff `confidence='NA'`."
- **`last_checked_at` vs `last_verified_at`.** The principles table (p. 3) and the Source Freshness Matrix use `last_checked_at`; the §2 metadata contract and the §11 DDL use `last_verified_at`. Treated as the same field here, named `last_verified_at`. Confirm a single canonical name across schema, shared types, and UI.
- **Exact `stale_after` defaults per field.** §2 mandates stale windows but the concrete durations live in the Source Freshness Matrix (§25 App. C, p. 44, e.g. current players 1–24h, price 24h–7d, review count 7–30d). Those defaults should be lifted into a freshness-policy table in the data-model doc, not hardcoded here.
- **Tier → max-confidence enforcement.** §5.3 couplings ("Tier 5 never canonical alone," "`confirmed` needs Tier 0/1") are derived from the tier table's "Use" wording, not stated as explicit rules. Confirm with the agent-system and verifier docs whether these ceilings are hard constraints in the Verifier or advisory heuristics.
- **`verifier_status` granularity.** The report `verdict` is per-dossier/per-run, while `verifier_status` lives on each claim. Confirm how a single dossier-level verdict is decomposed onto individual claims (likely via per-finding `claim_id`), and what the default `verifier_status` is for a freshly composed, not-yet-verified claim (`NULL` vs `needs_review`).
- **`confidence_changes` / `fields_forced_to_na`.** The verifier report carries these arrays (§25 App. B, p. 44) but the §11 claims table has no history of confidence transitions beyond PR-009 versioning. Confirm whether confidence changes are captured purely through claim/dossier versioning or need a dedicated audit trail.
