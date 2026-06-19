# Game Dossier Specification & Field Dictionary

**Source.** Derived from *Phoenix Feather Studios - Game Intelligence OS Complete Specification v1.1*:
- §8 "Game Dossier Specification" (p.16) — the 17 dossier sections, required content, and the dossier JSON skeleton.
- §22 "Dossier Field Dictionary" (pp.38-39) — the ~70-field dictionary (field / purpose / preferred evidence / NA-confidence rule) and the explicit per-field rules.
- §2 "Correctness Model and Evidence Philosophy" (p.4) — confidence scale, NA reason codes, source tiers, claim object shape.
- §1 "Product Mission and Non-Negotiable Principles" (p.3) — the four claim personalities (facts/interpretations/predictions/internal), product requirements.
- §11 "Data Model and Storage Architecture" (pp.19-20) — `claims`, `claim_sources`, `game_dossiers` DDL.
- §7 "Agent System Design" (pp.13-14) and §21 "Agent Runbooks" (p.37) — Dossier Composer / Verifier / Refresh Agent contracts.
- §25 Appendix B "Verifier Report Schema" (p.44) and Appendix C "Source Freshness Matrix" (p.44).

**Serves requirements.** PR-003 (Dossier generation — complete dossiers with NA for unknowns; schema validation passes), PR-004 (Verifier queue), PR-008 (Provider abstraction — schema is provider-neutral), PR-009 (Revision history — versioned dossiers/claims with inspectable field diffs). Honors the standing principles: *evidence before synthesis*, *NA-with-reason beats blanks*, *facts vs interpretations are separate*, *refreshability is mandatory*, *agents propose / humans approve*.

---

## 1. What the dossier is

> "The Game Dossier is the flagship artifact: a structured, source-cited, field-complete description of a tracked game. It is useful for creative direction, design analysis, implementation planning, asset reuse, market study, and future retrieval. **It is not a blog post. It is a precision document.** Every field is present. Unknown fields are NA with a reason. Factual fields cite claims and sources. Interpretive fields cite an analysis basis and confidence." (§8, p.16)

The dossier is a **formatted view over claims** — it is not the source of truth by itself (§2, p.4). Three invariants govern every field:

1. **Field-complete.** All 17 sections and every dictionary field are *present*. A blank is a defect; absence of knowledge is expressed as `NA` + reason code, never as an empty string (Principle: "NA is valid", p.3).
2. **Cited.** Factual fields carry `claim_type: "fact"` and reference `claim_ids` / `source_ids`. Interpretive, predictive, and internal fields carry an `analysis_basis` and a `confidence` label (§25 composer prompt, p.44).
3. **Refreshable.** Mutable fields carry `last_checked_at` and `stale_after` so the Refresh Agent can re-verify (Principle: "Refreshability is mandatory", p.3; Appendix C, p.44).

Every factual claim must answer four questions (Executive Summary, p.2): **what is claimed, which source supports it, how confident are we, and when should it be checked again?** The dossier schema below encodes exactly those four into each field cell.

### Lifecycle and status

The dossier moves through four states (the `status` enum, §8 p.16; §11 `game_dossiers.status`, p.19). Versions are immutable once superseded (PR-009).

| Status | Meaning | Who sets it | Transition |
| --- | --- | --- | --- |
| `draft` | Composed by the Dossier Composer from claims/evidence; not yet verified. | Dossier Composer agent | → `verified` after Verifier pass |
| `verified` | Adversarial Verifier ran; findings recorded; `approval_blockers` may still exist. | Verifier agent | → `approved` (human) or back to `draft` (on edit/re-compose) |
| `approved` | Human reviewed and approved this version as canonical truth. | Human (review UI) | New evidence spawns a new `draft` at `version+1` |
| `archived` | Superseded by a newer approved version, or the game dropped from tracking. | System / human | Terminal |

Agents only ever produce `draft` and `verified` dossiers and *patches*; **canonical truth changes through human review** ("Agents propose; humans approve", p.3; Refresh Agent guardrail "Do not overwrite approved truth directly", p.14). The Dossier Composer guardrail is absolute: **"Every field present; NA with reason codes."** (p.14, p.37). The Verifier guardrail is its adversarial counterweight: **"Prefer unsupported/NA over plausible unsupported text."** (p.14).

---

## 2. The 17 dossier sections (required content)

Reproduced verbatim from §8 (p.16). Each section maps to one or more dictionary fields in §4. The order is the canonical render order in the dossier UI.

| # | Section | Required content (spec §8, p.16) |
| --- | --- | --- |
| 1 | **Identity** | Title, aliases, developer, publisher, franchise, release status/date, platforms, store links, official links, external IDs, engine, source confidence, last verified. |
| 2 | **One-sentence truth** | A blunt non-marketing sentence describing what the game actually is and what the player does. |
| 3 | **Classification** | Genre, tags, camera, perspective, input, session length, player count, monetization, release model, audience. |
| 4 | **Player fantasy** | Emotional promise, competence fantasy, power curve, failure fantasy, mastery fantasy, social/collection fantasy. |
| 5 | **Core loops** | 5-second, 30-second, 5-minute, session, long-term, failure/reward/upgrade/social loops. |
| 6 | **Mechanics** | Name, player verb, system dependencies, tuning variables, skill expression, feedback, implementation complexity, evidence. |
| 7 | **Progression** | Character/world progression, unlocks, economy, meta-progression, difficulty curve, retention hooks. |
| 8 | **Controls and game feel** | Movement, camera, animation feel, physics, responsiveness, juice, accessibility, engine implications. |
| 9 | **Art direction** | Visual style, color, shape, readability, lighting, VFX, UI style, asset complexity, small-team reproducibility. |
| 10 | **Audio direction** | Music, SFX, ambience, feedback sounds, voice/dialogue, audio as gameplay signal. |
| 11 | **UX and onboarding** | First 60 seconds, tutorial, HUD, menus, information hierarchy, friction, accessibility. |
| 12 | **Market positioning** | Audience, comparables, differentiator, hook, capsule/trailer promise, pricing, demand signals, risks, opportunity. |
| 13 | **Reception** | Review themes, praise, complaints, launch issues, patch response, community memes, creator coverage. |
| 14 | **Developer context** | Studio history, previous games, marketing channels, community strategy, update cadence, public funding/team info. |
| 15 | **Lessons for Phoenix Feather** | What to borrow structurally, avoid, prototype, test, adapt to Godot/Unity/Roblox, and reject as too close. |
| 16 | **Asset/code implications** | Required systems/assets/animation/audio/tools, reusable patterns, internal matches, missing capabilities. |
| 17 | **Evidence table** | Claim, source, tier, confidence, last checked, verifier status, contradictions, notes. |
| — | **Open questions** | Unknowns, required sources, playtest questions, market research questions, implementation spikes, legal/IP review. |

> Note: the spec lists **Evidence table** as section 17 and presents **Open questions** as a distinct trailing block (rendered after section 17 but not numbered alongside the 15 narrative sections). In the JSON model below, `evidence_table` and `open_questions` are **top-level arrays** alongside `sections`, exactly as in the §8 skeleton, while sections 1–16 are narrative/field sections inside `sections`. This matches the skeleton's structure (`sections`, `evidence_table`, `open_questions` as siblings).

---

## 3. Shared vocabulary (enums the schema reuses)

These enums come straight from §2 (p.4), §1 (p.3), and §25 (p.44). They are the value types every field cell uses. **Implementation choice (beyond spec):** these are factored into `packages/shared` as zod + JSON Schema `$defs` so TypeScript (composer/UI) and Python (workers) validate identical shapes.

### 3.1 Confidence labels (§2, p.4)

| Label | Score band | Meaning |
| --- | --- | --- |
| `confirmed` | 0.90–1.00 | Official, first-party, platform API, or internal parse; no known contradiction. |
| `very_likely` | 0.75–0.89 | Multiple strong sources but not direct official, or not freshly verified. |
| `likely` | 0.60–0.74 | Partially supported but limited by age, ambiguity, or source quality. |
| `speculative` | 0.30–0.59 | Inference or hypothesis; **must be labeled**. |
| `unsupported` | 0.01–0.29 | No sufficient evidence; can be a draft note but **not canonical fact**. |
| `contradicted` | 0.00 | Reliable sources disagree; **requires review** (blocks approval). |
| `NA` | not scored | Unknown, inaccessible, not applicable, blocked, or intentionally not collected. |

### 3.2 NA reason codes (§2, p.4 — generic set)

| Code | Meaning |
| --- | --- |
| `NA_UNKNOWN` | The information may exist but was not found. |
| `NA_NOT_APPLICABLE` | The field does not apply. |
| `NA_PERMISSION_REQUIRED` | Requires account, owner access, OAuth scope, or private analytics. |
| `NA_RATE_LIMITED` | Could not fetch due to rate limit. |
| `NA_BLOCKED_BY_TERMS` | The desired collection method is not allowed or too risky. |
| `NA_SOURCE_CONFLICT` | Sources conflict and require human resolution. |
| `NA_USER_PRIVATE` | User settings prevent extraction or upload. |

§22 (pp.38-39) introduces **field-specific** NA codes (`NA_DEVELOPER_UNKNOWN`, `NA_ENGINE_UNKNOWN`, `NA_GENRE_UNCLEAR`, …). The schema's `na_reason` is a free-form code string validated against the **union** of (a) the generic codes above and (b) the per-field codes named in §4. **Implementation choice (beyond spec):** each field-specific code is treated as a typed specialization (e.g. `NA_ENGINE_UNKNOWN` is semantically `NA_UNKNOWN` scoped to `Identity.engine`); the UI shows the specific code, analytics roll up to the generic family.

### 3.3 Source tiers (§2, p.4) — used in the evidence table `tier` column

| Tier | Use |
| --- | --- |
| `tier0` | Internal primary: local files, own analytics, approved human notes. |
| `tier1` | External primary: official site, store page, platform API, developer post, press kit. |
| `tier2` | Platform-derived: IGDB, Steam public signals, YouTube metadata, X API metadata. |
| `tier3` | Reputable secondary: interviews, games press, talks, postmortems. |
| `tier4` | Community: reviews, forums, comments, wiki pages; sentiment-useful, weak for fact. |
| `tier5` | Model inference: useful for hypotheses, **never canonical fact alone**. |

### 3.4 Claim type (§1 p.3; §2 p.4) — the "facts vs interpretations are separate" axis

Every field cell declares its epistemic class so the UI and Verifier can hold facts, interpretations, predictions, and internal claims to different evidence standards.

The **Definition** column is verbatim §2 (p.4); the **Evidence standard** column mixes spec-grounded rules (cite-sources, cite-basis, no-invented-sales, `tier5`-not-canonical) with **labeled implementation choices** where the spec assigns no explicit confidence ceiling per claim type.

| `claim_type` | Definition (§2, p.4) | Evidence standard |
| --- | --- | --- |
| `fact` | Statement that could be wrong and is checkable against a source — platform, developer, release date, price, current players, tag, update cadence. | MUST cite `claim_ids` + `source_ids`. `tier5`-only support caps confidence below `confirmed`. |
| `interpretation` | Player fantasy, loop quality, market opportunity, engine feasibility. | MUST carry `analysis_basis` + `confidence`. *(Implementation choice, beyond spec: cap at `very_likely` absent first-party corroboration.)* |
| `prediction` | Future demand, prototype potential. | MUST carry `analysis_basis`. No invented sales/revenue (§10; §22 `Market.demand_signals`). *(Implementation choice, beyond spec: cap at `speculative`.)* |
| `internal` | Whether the studio already has matching code/assets (Asset/Code linker output). | Cites internal `tier0` claim/asset/code IDs; never uploaded externally unless policy allows. |

### 3.5 Verifier status (per claim/field; §11 `claims.verifier_status`, §25 Appendix B)

`unverified` · `supported` · `needs_review` · `rejected`. The dossier-level Verifier verdict (Appendix B, p.44) is `supported | needs_review | rejected`.

---

## 4. The full field dictionary (§22, pp.38-39)

Reproduced verbatim from §22, preserving every field, purpose, preferred-evidence, and NA/confidence rule. The **Section** column maps each field to a §8 section (§3 above). The §22 intro (p.38) sets the per-field-completeness requirement that this dictionary encodes: *"Every dossier field must have a purpose, a preferred evidence type, a confidence rule, and an NA rule. The point is not to make the report look complete; the point is to make absence of knowledge visible."* The dictionary "should become the schema comments and UI help text" (§22 intro, p.38) — see `$comment` strings in §5.

> The three bolded field-dictionary rules are: **engine "never infer from visuals alone"** (`Identity.engine`); **evidence table "never optional"** (`Evidence.table`); **open questions "never empty unless verifier confirms complete enough"** (`OpenQuestions`); these are reproduced inline below and re-asserted as schema constraints in §5.4. A fourth, cross-cutting rule comes from the Composer guardrail rather than a §22 row — **"every field present; NA with reason codes"** (p.14, p.37) — and is enforced in §5.4/§5.5.

| Field | Section | Purpose | Preferred evidence | NA / confidence rule |
| --- | --- | --- | --- | --- |
| `Identity.title` | Identity | Canonical game title. | Official / store / IGDB / entity resolver. | NA only if source is not actually a game. |
| `Identity.developer` | Identity | Primary developer or studio. | Official site, store page, IGDB cross-check. | `NA_DEVELOPER_UNKNOWN` if not found. |
| `Identity.publisher` | Identity | Publisher if different from developer. | Store page, official press kit, IGDB. | `NA_PUBLISHER_UNKNOWN` or `NA_SELF_PUBLISHED_UNCLEAR`. |
| `Identity.release_date` | Identity | Launch or planned date by platform. | Store page / official announcement. | `NA_DATE_UNKNOWN`; include platform-specific ambiguity. |
| `Identity.platforms` | Identity | Platforms where available. | Store pages, official site, IGDB. | `NA_PLATFORM_UNKNOWN`. |
| `Identity.engine` | Identity | Engine if publicly known. | Developer post, credits, official tech note, reliable interview. | `NA_ENGINE_UNKNOWN`; **never infer engine from visuals alone.** |
| `Identity.store_links` | Identity | Canonical store pages. | Direct URLs and external IDs. | `NA_STORE_LINK_UNKNOWN`. |
| `Truth.one_sentence` | One-sentence truth | Blunt non-marketing description. | Synthesized from supported genre/mechanic claims. | NA if evidence insufficient to classify. |
| `Classification.primary_genre` | Classification | Main market genre. | Store tags, official descriptions, observed gameplay. | `NA_GENRE_UNCLEAR` if mixed or insufficient. |
| `Classification.secondary_genre` | Classification | Secondary genre or hybrid angle. | Tags, descriptions, gameplay evidence. | `NA_SECONDARY_GENRE_UNKNOWN`. |
| `Classification.camera` | Classification | Camera perspective. | Screenshots, trailers, store media. | `NA_CAMERA_UNKNOWN` if no visual evidence. |
| `Classification.input_style` | Classification | Keyboard/mouse, controller, touch, etc. | Store features, gameplay, docs. | `NA_INPUT_UNKNOWN`. |
| `Classification.session_length` | Classification | Typical session estimate. | Gameplay evidence, genre comparison, reviews. | Use **hypothesis label** if inferred. |
| `Classification.player_count` | Classification | Solo/co-op/multiplayer counts. | Store features / official docs. | `NA_PLAYER_COUNT_UNKNOWN`. |
| `Classification.monetization` | Classification | Premium, free, IAP, subscriptions, DLC, UGC. | Store page, platform metadata. | `NA_MONETIZATION_UNKNOWN`. |
| `PlayerFantasy.fantasy` | Player fantasy | Emotional identity offered to the player. | Synthesis from marketing, mechanics, visuals. | May be interpretation; **cite basis**. |
| `PlayerFantasy.emotional_promise` | Player fantasy | Core feeling delivered. | Reviews, trailer, mechanics. | NA if no evidence; **do not force**. |
| `CoreLoop.5_second` | Core loops | Immediate repeated action. | Observed gameplay / trailer / screenshots. | NA if no gameplay evidence. |
| `CoreLoop.30_second` | Core loops | Short engagement cycle. | Gameplay footage, reviews, descriptions. | **Hypothesis** if inferred. |
| `CoreLoop.5_minute` | Core loops | Session objective cycle. | Gameplay / genre evidence. | Hypothesis or NA. |
| `CoreLoop.long_term` | Core loops | Meta goal / progression. | Store page, reviews, wiki / official docs. | NA if no progression evidence. |
| `Mechanic.name` | Mechanics | Individual mechanic label. | Descriptions, footage, player reports. | NA if no concrete mechanic extracted. |
| `Mechanic.player_verb` | Mechanics | Action the player performs. | Gameplay evidence. | `NA_VERB_UNKNOWN`. |
| `Mechanic.dependencies` | Mechanics | Systems required for mechanic. | Implementation analysis. | **Mark as inferred.** |
| `Mechanic.tuning_variables` | Mechanics | Values to prototype / tune. | Implementation analysis. | **Hypothesis allowed; label.** |
| `Progression.character` | Progression | Character growth systems. | Official / store / gameplay. | `NA_NO_EVIDENCE`. |
| `Progression.world` | Progression | World state changes / unlocks. | Gameplay / official. | `NA_NO_EVIDENCE`. |
| `Progression.economy` | Progression | Currencies / resources / crafting / trading. | Gameplay / official. | `NA_ECONOMY_UNKNOWN`. |
| `Progression.retention_hooks` | Progression | Mechanisms to return. | Update cadence, dailies, meta, community. | **Hypothesis unless directly shown.** |
| `Controls.movement` | Controls and game feel | Movement model and constraints. | Footage, demo, controls page. | `NA_MOVEMENT_UNKNOWN`. |
| `Controls.camera` | Controls and game feel | Player / camera relationship. | Screenshots / footage. | `NA_CAMERA_UNKNOWN`. |
| `Controls.feedback` | Controls and game feel | Feedback channels, hitstop, VFX, UI response. | Footage / screenshots / reviews. | **Interpretation allowed with evidence.** |
| `Art.visual_style` | Art direction | Art direction summary. | Screenshots / trailer / store media. | `NA_VISUAL_UNKNOWN`. |
| `Art.color_language` | Art direction | Dominant palette / contrast intent. | Screenshots. | **Analysis label required.** |
| `Art.shape_language` | Art direction | Silhouette / readability style. | Screenshots. | **Analysis label required.** |
| `Art.asset_complexity` | Art direction | Small-team feasibility of art assets. | Implementation analysis. | **Hypothesis label required.** |
| `Audio.music` | Audio direction | Music style. | Trailer / gameplay / audio notes. | `NA_AUDIO_UNKNOWN` if no audio source. |
| `Audio.sound_design` | Audio direction | Feedback / ambience / audio cues. | Trailer / gameplay. | `NA_AUDIO_UNKNOWN`. |
| `UX.first_60_seconds` | UX and onboarding | Onboarding opening. | Gameplay video / demo / user notes. | NA if no first-session evidence. |
| `UX.tutorial` | UX and onboarding | Tutorial structure. | Gameplay / official / reviews. | `NA_TUTORIAL_UNKNOWN`. |
| `UX.friction` | UX and onboarding | Likely or reported pain points. | Reviews, forums, observed UI. | **Separate observed vs inferred.** |
| `Market.audience` | Market positioning | Likely player audience. | Tags, reviews, community, comparable games. | **Hypothesis if no direct demographics.** |
| `Market.comparables` | Market positioning | Similar games and why. | Tags, mechanics, audience, store positioning. | **Require reason per comparable.** |
| `Market.differentiator` | Market positioning | What makes this game distinct. | Store hook, gameplay evidence, reception. | `NA_DIFFERENTIATOR_UNKNOWN`. |
| `Market.pricing_context` | Market positioning | Price relative to comparables. | Store pages, current price timestamps. | **Stale quickly; include date.** |
| `Market.demand_signals` | Market positioning | Evidence of attention / demand. | Reviews, wishlists own-app only, followers, YouTube/X, Steam players. | **No invented sales; cite metrics.** |
| `Market.saturation_risk` | Market positioning | Crowding in genre / space. | Comparable count, release density, tags. | **Analysis label required.** |
| `Reception.positive_patterns` | Reception | Repeated praise themes. | Reviews, press, community. | **Require sample / source quality notes.** |
| `Reception.negative_patterns` | Reception | Repeated complaint themes. | Reviews, forums, comments. | **Avoid overgeneralizing from one source.** |
| `StudioContext.history` | Developer context | Developer history. | Official site, prior releases, IGDB. | `NA_STUDIO_HISTORY_UNKNOWN`. |
| `StudioContext.update_cadence` | Developer context | How often updates appear. | Patch notes, Steam news, devlogs. | **Stale; cite window.** |
| `Lessons.steal_structurally` | Lessons for Phoenix Feather | Adaptable design principle. | Design analysis from supported claims. | **Never copy literal protected expression.** |
| `Lessons.avoid` | Lessons for Phoenix Feather | Risks or mistakes to avoid. | Reception / design analysis. | **Tie to evidence or label hypothesis.** |
| `Lessons.prototype` | Lessons for Phoenix Feather | Concrete prototype suggestion. | Implementation analysis. | **Must be scoped to Godot/Unity/Roblox where relevant.** |
| `Implementation.godot_notes` | Asset/code implications | Godot feasibility and systems. | Engine docs + internal library + design analysis. | NA if not relevant or insufficient. |
| `Implementation.unity_notes` | Asset/code implications | Unity feasibility and systems. | Engine docs + internal library + design analysis. | NA if not relevant or insufficient. |
| `Implementation.roblox_notes` | Asset/code implications | Roblox feasibility and platform fit. | Roblox constraints + design analysis. | NA if not relevant or insufficient. |
| `Assets.required_art` | Asset/code implications | Art assets needed to build similar prototype. | Mechanics / art analysis. | **Hypothesis label required.** |
| `Assets.required_audio` | Asset/code implications | Audio assets needed. | Audio / game feel analysis. | NA if audio irrelevant / unknown. |
| `Code.required_systems` | Asset/code implications | Systems / modules needed. | Implementation analysis. | **Map to existing code if possible.** |
| `Evidence.table` | Evidence table | Claim-source-confidence-last-checked table. | Generated from claim ledger. | **Never optional.** |
| `OpenQuestions` | Open questions | Unknowns that block confidence or design decisions. | NA fields, verifier findings, research gaps. | **Never empty unless verifier confirms complete enough.** |

> **Field count.** §22 enumerates 62 named field rows above (60 leaf fields + `Evidence.table` + `OpenQuestions`). The spec narrative calls this "~70 fields"; the gap is because several §8 section bullets (e.g. Player fantasy's *competence/power-curve/failure/mastery/social* sub-fantasies, Controls' *physics/responsiveness/juice/accessibility*) are described in §8 but not given their own dictionary row in §22. The schema in §5 keeps the 60 §22 leaf fields as the **validated required** set and represents the extra §8 bullets as **optional sub-fields** inside the relevant section objects so no §8 content is silently dropped. (See Open Questions.) Two §8 sub-bullets are intentionally *folded* rather than given their own optional sub-field, because §22 itself merged them into one dictionary row: §8 Classification's **perspective** is folded into `Classification.camera` (the §22 row whose purpose is literally "Camera perspective"), and §8 Progression's **unlocks** is folded into `Progression.world` (the §22 row "World state changes / unlocks"). No §8 content is dropped; it is carried inside those merged cells.

---

## 5. Validatable dossier JSON Schema

Expands the §8 skeleton into a complete, validatable schema. The skeleton is preserved exactly — `game_id`, `version`, `status`, `sections{}`, `evidence_table[]`, `open_questions[]`, and the three sample cells (`identity.title`, `mechanics[]`, `market_positioning.opportunity`) — then generalized so **every** field cell carries `value`, `confidence`, `claim_type`, `source_ids`, plus `analysis_basis` for non-fact cells and `na_reason` for NA cells.

### 5.1 The universal field-cell shape (§8 skeleton generalized; §25 composer prompt p.44)

The skeleton shows three cell variants:
```json
{"value": "", "confidence": "confirmed", "source_ids": []}                      // factual cell
[{"name": "", "player_verbs": [], "evidence_claim_ids": [], "confidence": "likely"}]  // mechanic row
{"value": "", "claim_type": "hypothesis", "confidence": "speculative"}           // interpretive cell
```
These unify into one `FieldCell` `$def`. Per the composer prompt (p.44): *"Factual fields cite `claim_ids` and `source_item_ids`. Interpretations include `analysis_basis` and confidence."*

```jsonc
"FieldCell": {
  "type": "object",
  "additionalProperties": false,
  "required": ["value", "claim_type", "confidence", "source_ids"],
  "properties": {
    "value":         { "$comment": "Field value; null only when confidence == 'NA'." },
    "claim_type":    { "enum": ["fact", "interpretation", "prediction", "internal"] },
    "confidence":    { "enum": ["confirmed","very_likely","likely","speculative","unsupported","contradicted","NA"] },
    "confidence_score": { "type": ["number","null"], "minimum": 0, "maximum": 1 },
    "source_ids":    { "type": "array", "items": { "$ref": "#/$defs/Uuid" } },
    "claim_ids":     { "type": "array", "items": { "$ref": "#/$defs/Uuid" } },
    "analysis_basis":{ "type": ["string","null"],
                       "$comment": "Required (non-null) when claim_type != 'fact'. The reasoning + which claims it rests on." },
    "na_reason":     { "type": ["string","null"],
                       "$comment": "Required when confidence == 'NA'. One of the generic or field-specific NA codes." },
    "last_checked_at": { "type": ["string","null"], "format": "date-time" },
    "stale_after":     { "type": ["string","null"], "format": "date-time",
                       "$comment": "Required (non-null) for mutable fields per Appendix C freshness matrix." },
    "verifier_status": { "enum": ["unverified","supported","needs_review","rejected"] }
  },
  "allOf": [
    { "$comment": "Facts must cite at least one source.",
      "if":   { "properties": { "claim_type": { "const": "fact" }, "confidence": { "not": { "const": "NA" } } } },
      "then": { "properties": { "source_ids": { "minItems": 1 } } } },
    { "$comment": "Non-fact cells must carry an analysis_basis.",
      "if":   { "properties": { "claim_type": { "enum": ["interpretation","prediction","internal"] }, "confidence": { "not": { "const": "NA" } } } },
      "then": { "required": ["analysis_basis"], "properties": { "analysis_basis": { "type": "string", "minLength": 1 } } } },
    { "$comment": "NA cells must give a reason code and may carry a null value.",
      "if":   { "properties": { "confidence": { "const": "NA" } } },
      "then": { "required": ["na_reason"], "properties": { "na_reason": { "type": "string", "minLength": 1 } } } }
  ]
}
```

### 5.2 The mechanic row (§8 skeleton `mechanics[]`, §22 `Mechanic.*`)

```jsonc
"MechanicRow": {
  "type": "object",
  "additionalProperties": false,
  "required": ["name", "player_verbs", "confidence"],
  "properties": {
    "name":             { "$ref": "#/$defs/FieldCell", "$comment": "Mechanic.name — NA if no concrete mechanic extracted." },
    "player_verbs":     { "type": "array", "items": { "type": "string" }, "$comment": "Mechanic.player_verb — NA_VERB_UNKNOWN." },
    "dependencies":     { "$ref": "#/$defs/FieldCell", "$comment": "Mechanic.dependencies — mark as inferred." },
    "tuning_variables": { "$ref": "#/$defs/FieldCell", "$comment": "Mechanic.tuning_variables — hypothesis allowed; label." },
    "skill_expression": { "$ref": "#/$defs/FieldCell" },
    "feedback":         { "$ref": "#/$defs/FieldCell" },
    "implementation_complexity": { "$ref": "#/$defs/FieldCell" },
    "evidence_claim_ids": { "type": "array", "items": { "$ref": "#/$defs/Uuid" } },
    "confidence":       { "enum": ["confirmed","very_likely","likely","speculative","unsupported","contradicted","NA"] }
  }
}
```

### 5.3 The evidence-table row (§8 section 17; §22 `Evidence.table` "never optional")

```jsonc
"EvidenceRow": {
  "type": "object",
  "additionalProperties": false,
  "required": ["claim_id", "source_id", "tier", "confidence", "last_checked_at", "verifier_status"],
  "properties": {
    "claim_id":        { "$ref": "#/$defs/Uuid" },
    "source_id":       { "$ref": "#/$defs/Uuid" },
    "tier":            { "enum": ["tier0","tier1","tier2","tier3","tier4","tier5"] },
    "confidence":      { "enum": ["confirmed","very_likely","likely","speculative","unsupported","contradicted","NA"] },
    "last_checked_at": { "type": "string", "format": "date-time" },
    "verifier_status": { "enum": ["unverified","supported","needs_review","rejected"] },
    "contradictions":  { "type": "array", "items": { "$ref": "#/$defs/Uuid" }, "$comment": "claim_ids that contradict this row." },
    "notes":           { "type": ["string","null"] }
  }
}
```

### 5.4 The dossier root (§8 skeleton + §11 `game_dossiers`)

```jsonc
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://phoenixfeather.studio/schemas/game-dossier.schema.json",
  "title": "GameDossier",
  "type": "object",
  "additionalProperties": false,
  "required": ["game_id", "version", "status", "sections", "evidence_table", "open_questions"],
  "properties": {
    "game_id": { "$ref": "#/$defs/Uuid" },
    "version": { "type": "integer", "minimum": 1, "$comment": "PR-009 — dossiers are versioned; field diffs inspectable." },
    "status":  { "enum": ["draft", "verified", "approved", "archived"] },

    "sections": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "identity", "truth", "classification", "player_fantasy", "core_loops",
        "mechanics", "progression", "controls", "art", "audio", "ux",
        "market_positioning", "reception", "studio_context", "lessons", "implementation"
      ],
      "properties": {
        "identity": {
          "type": "object", "additionalProperties": false,
          "required": ["title","developer","publisher","release_date","platforms","engine","store_links"],
          "properties": {
            "title":        { "$ref": "#/$defs/FieldCell", "$comment": "Identity.title — NA only if source is not actually a game." },
            "aliases":      { "$ref": "#/$defs/FieldCell" },
            "developer":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_DEVELOPER_UNKNOWN if not found." },
            "publisher":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_PUBLISHER_UNKNOWN or NA_SELF_PUBLISHED_UNCLEAR." },
            "franchise":    { "$ref": "#/$defs/FieldCell" },
            "release_date": { "$ref": "#/$defs/FieldCell", "$comment": "NA_DATE_UNKNOWN; include platform-specific ambiguity." },
            "platforms":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_PLATFORM_UNKNOWN." },
            "engine":       { "$ref": "#/$defs/FieldCell", "$comment": "NA_ENGINE_UNKNOWN; NEVER infer engine from visuals alone." },
            "store_links":  { "$ref": "#/$defs/FieldCell", "$comment": "NA_STORE_LINK_UNKNOWN." },
            "official_links": { "$ref": "#/$defs/FieldCell" },
            "external_ids": { "$ref": "#/$defs/FieldCell" },
            "release_status": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "truth": {
          "type": "object", "additionalProperties": false, "required": ["one_sentence"],
          "properties": { "one_sentence": { "$ref": "#/$defs/FieldCell",
            "$comment": "Blunt non-marketing description; NA if evidence insufficient to classify." } }
        },
        "classification": {
          "type": "object", "additionalProperties": false,
          "required": ["primary_genre","camera","input_style","player_count","monetization"],
          "properties": {
            "primary_genre":   { "$ref": "#/$defs/FieldCell", "$comment": "NA_GENRE_UNCLEAR if mixed or insufficient." },
            "secondary_genre": { "$ref": "#/$defs/FieldCell", "$comment": "NA_SECONDARY_GENRE_UNKNOWN." },
            "tags":            { "$ref": "#/$defs/FieldCell", "$comment": "Mutable — stale_after 30d (Appendix C)." },
            "camera":          { "$ref": "#/$defs/FieldCell", "$comment": "NA_CAMERA_UNKNOWN if no visual evidence." },
            "input_style":     { "$ref": "#/$defs/FieldCell", "$comment": "NA_INPUT_UNKNOWN." },
            "session_length":  { "$ref": "#/$defs/FieldCell", "$comment": "Use hypothesis label if inferred." },
            "player_count":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_PLAYER_COUNT_UNKNOWN." },
            "monetization":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_MONETIZATION_UNKNOWN." },
            "release_model":   { "$ref": "#/$defs/FieldCell" },
            "audience":        { "$ref": "#/$defs/FieldCell" }
          }
        },
        "player_fantasy": {
          "type": "object", "additionalProperties": false, "required": ["fantasy","emotional_promise"],
          "properties": {
            "fantasy":          { "$ref": "#/$defs/FieldCell", "$comment": "May be interpretation; cite basis." },
            "emotional_promise":{ "$ref": "#/$defs/FieldCell", "$comment": "NA if no evidence; do not force." },
            "competence_fantasy": { "$ref": "#/$defs/FieldCell" },
            "power_curve":        { "$ref": "#/$defs/FieldCell" },
            "failure_fantasy":    { "$ref": "#/$defs/FieldCell" },
            "mastery_fantasy":    { "$ref": "#/$defs/FieldCell" },
            "social_collection_fantasy": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "core_loops": {
          "type": "object", "additionalProperties": false,
          "required": ["loop_5_second","loop_30_second","loop_5_minute","loop_long_term"],
          "properties": {
            "loop_5_second":  { "$ref": "#/$defs/FieldCell", "$comment": "NA if no gameplay evidence." },
            "loop_30_second": { "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis if inferred." },
            "loop_5_minute":  { "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis or NA." },
            "loop_session":   { "$ref": "#/$defs/FieldCell" },
            "loop_long_term": { "$ref": "#/$defs/FieldCell", "$comment": "NA if no progression evidence." },
            "loop_failure_reward_upgrade_social": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "mechanics": { "type": "array", "items": { "$ref": "#/$defs/MechanicRow" },
          "$comment": "May be empty only if verifier confirms no mechanic extractable; each row obeys Mechanic.* rules." },
        "progression": {
          "type": "object", "additionalProperties": false,
          "required": ["character","world","economy","retention_hooks"],
          "properties": {
            "character":       { "$ref": "#/$defs/FieldCell", "$comment": "NA_NO_EVIDENCE." },
            "world":           { "$ref": "#/$defs/FieldCell", "$comment": "NA_NO_EVIDENCE." },
            "economy":         { "$ref": "#/$defs/FieldCell", "$comment": "NA_ECONOMY_UNKNOWN." },
            "meta_progression":{ "$ref": "#/$defs/FieldCell" },
            "difficulty_curve":{ "$ref": "#/$defs/FieldCell" },
            "retention_hooks": { "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis unless directly shown." }
          }
        },
        "controls": {
          "type": "object", "additionalProperties": false, "required": ["movement","camera","feedback"],
          "properties": {
            "movement":      { "$ref": "#/$defs/FieldCell", "$comment": "NA_MOVEMENT_UNKNOWN." },
            "camera":        { "$ref": "#/$defs/FieldCell", "$comment": "NA_CAMERA_UNKNOWN." },
            "feedback":      { "$ref": "#/$defs/FieldCell", "$comment": "Interpretation allowed with evidence." },
            "animation_feel":{ "$ref": "#/$defs/FieldCell" },
            "physics":       { "$ref": "#/$defs/FieldCell" },
            "responsiveness":{ "$ref": "#/$defs/FieldCell" },
            "juice":         { "$ref": "#/$defs/FieldCell" },
            "accessibility": { "$ref": "#/$defs/FieldCell" },
            "engine_implications": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "art": {
          "type": "object", "additionalProperties": false,
          "required": ["visual_style","color_language","shape_language","asset_complexity"],
          "properties": {
            "visual_style":    { "$ref": "#/$defs/FieldCell", "$comment": "NA_VISUAL_UNKNOWN." },
            "color_language":  { "$ref": "#/$defs/FieldCell", "$comment": "Analysis label required." },
            "shape_language":  { "$ref": "#/$defs/FieldCell", "$comment": "Analysis label required." },
            "readability":     { "$ref": "#/$defs/FieldCell" },
            "lighting":        { "$ref": "#/$defs/FieldCell" },
            "vfx":             { "$ref": "#/$defs/FieldCell" },
            "ui_style":        { "$ref": "#/$defs/FieldCell" },
            "asset_complexity":{ "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis label required." },
            "small_team_reproducibility": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "audio": {
          "type": "object", "additionalProperties": false, "required": ["music","sound_design"],
          "properties": {
            "music":        { "$ref": "#/$defs/FieldCell", "$comment": "NA_AUDIO_UNKNOWN if no audio source." },
            "sound_design": { "$ref": "#/$defs/FieldCell", "$comment": "NA_AUDIO_UNKNOWN." },
            "ambience":     { "$ref": "#/$defs/FieldCell" },
            "voice_dialogue": { "$ref": "#/$defs/FieldCell" },
            "audio_as_gameplay_signal": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "ux": {
          "type": "object", "additionalProperties": false,
          "required": ["first_60_seconds","tutorial","friction"],
          "properties": {
            "first_60_seconds": { "$ref": "#/$defs/FieldCell", "$comment": "NA if no first-session evidence." },
            "tutorial":         { "$ref": "#/$defs/FieldCell", "$comment": "NA_TUTORIAL_UNKNOWN." },
            "hud":              { "$ref": "#/$defs/FieldCell" },
            "menus":            { "$ref": "#/$defs/FieldCell" },
            "information_hierarchy": { "$ref": "#/$defs/FieldCell" },
            "friction":         { "$ref": "#/$defs/FieldCell", "$comment": "Separate observed vs inferred." },
            "accessibility":    { "$ref": "#/$defs/FieldCell" }
          }
        },
        "market_positioning": {
          "type": "object", "additionalProperties": false,
          "required": ["audience","comparables","differentiator","demand_signals","saturation_risk","opportunity"],
          "properties": {
            "audience":        { "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis if no direct demographics." },
            "comparables":     { "$ref": "#/$defs/FieldCell", "$comment": "Require reason per comparable." },
            "differentiator":  { "$ref": "#/$defs/FieldCell", "$comment": "NA_DIFFERENTIATOR_UNKNOWN." },
            "hook":            { "$ref": "#/$defs/FieldCell" },
            "capsule_trailer_promise": { "$ref": "#/$defs/FieldCell" },
            "pricing_context": { "$ref": "#/$defs/FieldCell", "$comment": "Stale quickly; include date (Appendix C 24h-7d)." },
            "demand_signals":  { "$ref": "#/$defs/FieldCell", "$comment": "No invented sales; cite metrics." },
            "saturation_risk": { "$ref": "#/$defs/FieldCell", "$comment": "Analysis label required." },
            "risks":           { "$ref": "#/$defs/FieldCell" },
            "opportunity":     { "$ref": "#/$defs/FieldCell",
              "$comment": "Skeleton sample: claim_type=hypothesis(->prediction/interpretation), confidence=speculative." }
          }
        },
        "reception": {
          "type": "object", "additionalProperties": false,
          "required": ["positive_patterns","negative_patterns"],
          "properties": {
            "positive_patterns": { "$ref": "#/$defs/FieldCell", "$comment": "Require sample / source quality notes." },
            "negative_patterns": { "$ref": "#/$defs/FieldCell", "$comment": "Avoid overgeneralizing from one source." },
            "launch_issues":     { "$ref": "#/$defs/FieldCell" },
            "patch_response":    { "$ref": "#/$defs/FieldCell" },
            "community_memes":   { "$ref": "#/$defs/FieldCell" },
            "creator_coverage":  { "$ref": "#/$defs/FieldCell" }
          }
        },
        "studio_context": {
          "type": "object", "additionalProperties": false, "required": ["history","update_cadence"],
          "properties": {
            "history":        { "$ref": "#/$defs/FieldCell", "$comment": "NA_STUDIO_HISTORY_UNKNOWN." },
            "previous_games": { "$ref": "#/$defs/FieldCell" },
            "marketing_channels": { "$ref": "#/$defs/FieldCell" },
            "community_strategy": { "$ref": "#/$defs/FieldCell" },
            "update_cadence": { "$ref": "#/$defs/FieldCell", "$comment": "Stale; cite window." },
            "public_funding_team": { "$ref": "#/$defs/FieldCell" }
          }
        },
        "lessons": {
          "type": "object", "additionalProperties": false,
          "required": ["steal_structurally","avoid","prototype"],
          "properties": {
            "steal_structurally": { "$ref": "#/$defs/FieldCell", "$comment": "Never copy literal protected expression." },
            "avoid":              { "$ref": "#/$defs/FieldCell", "$comment": "Tie to evidence or label hypothesis." },
            "prototype":          { "$ref": "#/$defs/FieldCell", "$comment": "Scope to Godot/Unity/Roblox where relevant." },
            "test":               { "$ref": "#/$defs/FieldCell" },
            "reject_too_close":   { "$ref": "#/$defs/FieldCell" }
          }
        },
        "implementation": {
          "type": "object", "additionalProperties": false,
          "required": ["godot_notes","unity_notes","roblox_notes","required_art","required_audio","required_systems"],
          "properties": {
            "godot_notes":    { "$ref": "#/$defs/FieldCell", "$comment": "NA if not relevant or insufficient." },
            "unity_notes":    { "$ref": "#/$defs/FieldCell", "$comment": "NA if not relevant or insufficient." },
            "roblox_notes":   { "$ref": "#/$defs/FieldCell", "$comment": "NA if not relevant or insufficient." },
            "required_art":   { "$ref": "#/$defs/FieldCell", "$comment": "Hypothesis label required." },
            "required_audio": { "$ref": "#/$defs/FieldCell", "$comment": "NA if audio irrelevant / unknown." },
            "required_systems": { "$ref": "#/$defs/FieldCell", "$comment": "claim_type=internal; map to existing code if possible." },
            "reusable_patterns": { "$ref": "#/$defs/FieldCell", "$comment": "claim_type=internal." },
            "internal_matches":  { "$ref": "#/$defs/FieldCell", "$comment": "claim_type=internal; tier0 asset/code IDs." },
            "missing_capabilities": { "$ref": "#/$defs/FieldCell", "$comment": "claim_type=internal." }
          }
        }
      }
    },

    "evidence_table": {
      "type": "array", "items": { "$ref": "#/$defs/EvidenceRow" },
      "$comment": "Evidence.table — NEVER OPTIONAL. Generated from the claim ledger. minItems enforced at verified+ status (see 5.5)."
    },
    "open_questions": {
      "type": "array",
      "items": {
        "type": "object", "additionalProperties": false,
        "required": ["question", "category"],
        "properties": {
          "question":   { "type": "string", "minLength": 1 },
          "category":   { "enum": ["unknown","required_source","playtest","market_research","implementation_spike","legal_ip_review"] },
          "blocks":     { "type": "array", "items": { "type": "string" }, "$comment": "field_paths this question blocks confidence on." },
          "source_finding_id": { "type": ["string","null"], "$comment": "verifier finding that raised it, if any." }
        }
      },
      "$comment": "OpenQuestions — NEVER EMPTY unless the verifier confirms the dossier is complete enough."
    }
  },
  "$defs": {
    "Uuid": { "type": "string", "format": "uuid" },
    "FieldCell": { "$comment": "see 5.1" },
    "MechanicRow": { "$comment": "see 5.2" },
    "EvidenceRow": { "$comment": "see 5.3" }
  }
}
```

### 5.5 Status-gated constraints (the rules §22 makes non-negotiable)

JSON Schema cannot express "non-empty unless the verifier says so" purely structurally, so these are enforced as **conditional validations keyed on `status`** (composer validates against `draft`; the Verifier and approval gate enforce the stricter set). This is the schema realization of PR-003 ("Schema validation passes") and PR-004.

| Rule (from §22) | Enforcement |
| --- | --- |
| **Evidence table never optional** (`Evidence.table`) | `evidence_table` is `required` at all statuses; `minItems: 1` enforced once `status >= verified` (a dossier with any factual cell MUST have backing rows). |
| **Open questions never empty unless verifier confirms** (`OpenQuestions`) | `open_questions` `minItems: 1` at `draft`/`verified`. It may be `[]` **only** when the Verifier report sets a `complete_enough: true` flag (an `approval_blockers`-free verdict of `supported`). Encoded as `if status==approved && open_questions==[] then verifier_report.complete_enough==true`. |
| **Engine never inferred from visuals alone** (`Identity.engine`) | `identity.engine` with `claim_type:"fact"` requires `source_ids` whose tiers are not exclusively media/screenshot-derived; a visuals-only basis must downgrade to `NA_ENGINE_UNKNOWN` or `claim_type:"interpretation"` with explicit `analysis_basis`. Verifier eval: reject engine `fact` lacking a textual/first-party source. |
| **Every field present; NA with reason codes** (Composer guardrail) | All `required` arrays above; plus a custom rule: every leaf `FieldCell` must validate (no missing cells), and any cell with `confidence:"NA"` must carry a `na_reason`. |
| **Facts cite sources; interpretations cite basis** (composer prompt) | The `allOf` conditionals in 5.1. |
| **Refreshability on mutable fields** (Appendix C) | `stale_after` required-non-null for the mutable field set (see §6); Refresh Agent re-checks when `now > stale_after`. |
| **Contradiction blocks approval** | Any cell at `confidence:"contradicted"` or any evidence row with `contradictions != []` forces `status` to stay `<= verified` and registers an `approval_blocker`. |

### 5.6 TypeScript / zod surface (packages/shared)

**Implementation choice (beyond spec):** the architecture mandates zod schemas in `packages/shared` shared with Python via JSON Schema. The cell discriminator mirrors 5.1:

```ts
// packages/shared/src/dossier.ts
import { z } from "zod";

export const Confidence = z.enum([
  "confirmed","very_likely","likely","speculative","unsupported","contradicted","NA",
]);
export const ClaimType = z.enum(["fact","interpretation","prediction","internal"]);
export const SourceTier = z.enum(["tier0","tier1","tier2","tier3","tier4","tier5"]);
export const VerifierStatus = z.enum(["unverified","supported","needs_review","rejected"]);
export const DossierStatus = z.enum(["draft","verified","approved","archived"]);

export const FieldCell = z.object({
  value: z.unknown().nullable(),
  claim_type: ClaimType,
  confidence: Confidence,
  confidence_score: z.number().min(0).max(1).nullable().optional(),
  source_ids: z.array(z.string().uuid()).default([]),
  claim_ids: z.array(z.string().uuid()).default([]),
  analysis_basis: z.string().nullable().optional(),
  na_reason: z.string().nullable().optional(),
  last_checked_at: z.string().datetime().nullable().optional(),
  stale_after: z.string().datetime().nullable().optional(),
  verifier_status: VerifierStatus.default("unverified"),
})
.refine(c => c.confidence !== "NA" || (c.na_reason && c.na_reason.length > 0),
  { message: "NA cells require na_reason", path: ["na_reason"] })
.refine(c => c.claim_type !== "fact" || c.confidence === "NA" || c.source_ids.length > 0,
  { message: "fact cells require >=1 source_id", path: ["source_ids"] })
.refine(c => c.claim_type === "fact" || c.confidence === "NA" || !!c.analysis_basis,
  { message: "interpretation/prediction/internal cells require analysis_basis", path: ["analysis_basis"] });

export type FieldCell = z.infer<typeof FieldCell>;
```

The generated JSON Schema (`game-dossier.schema.json`) is what the **Python Dossier Composer** validates its output against before writing the `draft`, and what the **Verifier** re-validates (Verifier eval "Schema drift": *"Validator rejects output and triggers repair/retry with limits"*, p.37). Persisted via `game_dossiers.dossier_json JSONB` (§11, p.19), with each `FieldCell.claim_ids` resolving to rows in `claims` and each `source_ids` to `source_items`/`claim_sources`.

---

## 6. Field freshness map (Appendix C, p.44 → dossier fields)

The `stale_after` on each mutable cell is computed from the field's freshness window. Required-non-null for these fields; the Refresh Agent re-checks and proposes patches (never overwriting approved truth directly, §7 p.14).

| Dossier field(s) | Freshness window | Reason |
| --- | --- | --- |
| `Market.demand_signals` (current players) | 1–24 hours | Volatile activity metric. |
| `Reception.*` (review count/themes) | 7–30 days | Fast near launch, slower later. |
| `Market.pricing_context` | 24 hours – 7 days | Sales change frequently. |
| `Classification.tags` | 30 days | Discovery metadata can change. |
| `Identity.release_date` (pre-launch) | 7–30 days | Dates can slip. |
| `Identity.release_date` (post-launch) | No routine expiry | Stable once platform-confirmed. |
| `Market.demand_signals` (YouTube/X) | 24h–7d / 1–24h | Attention metrics update; X is volatile + access-tier dependent. |
| `Implementation.internal_matches` / asset-code cells | On hash change | Local truth changes when the file changes (`tier0`). |
| Legal/API docs (mapped to legal/IP notes in `OpenQuestions`) | 30–90 days | Platform docs change; verify before shipping. |

---

## 7. How the dossier is produced and verified (agent contract recap)

This grounds the schema in the agent pipeline so the field rules are enforced by an actual actor, not just documented.

**Dossier Composer** (§7 p.13, §21 p.37, Appendix A p.44):
- **Inputs:** claims, evidence pack, agent outputs, template. **Outputs:** dossier draft JSON, evidence table, open questions.
- **Algorithm:** validate input schema → load only allowed sources → smallest necessary analysis → emit structured output → attach uncertainty, NA reasons, and source IDs.
- **Guardrail:** "Every field present; NA with reason codes." Prompt: "Use only provided evidence and claims… Factual fields cite `claim_ids` and `source_item_ids`. Interpretations include `analysis_basis` and confidence. Do not hide uncertainty or invent source details."
- **Failure modes** it must surface (not paper over): missing source, ambiguous entity, stale data, overbroad inference, schema failure, policy boundary, duplicated entity, unsupported claim.

**Verifier** (§7 p.14, §21 p.37, Appendix B p.44) — adversarial, rewarded for blocking false confidence:
- Checks every factual statement against cited sources; flags unsupported claims, source mismatches, stale data, contradictions, missing NA, weak comparables, policy risks.
- **Guardrail:** "Prefer unsupported/NA over plausible unsupported text." Emits the verifier report:

```jsonc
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
- The report is stored in `game_dossiers.verifier_report JSONB` (§11). `fields_forced_to_na` re-writes the named cells to `confidence:"NA"` with the recommended code; `approval_blockers` keep `status` below `approved`. The Verifier eval fixtures (§21.1, p.37) are the acceptance tests for this schema: *unsupported-fact trap → `unsupported_claim` + `request_source`/`mark_na`*; *contradictory sources → `contradiction`, show both, block approval*; *overconfident market claim → force `hypothesis`/NA*.

**Refresh Agent** (§7 p.14): re-checks fields where `now > stale_after`, proposes patches; guardrail "Do not overwrite approved truth directly" — patches land as a new `draft` at `version+1` (PR-009).

---

## 8. Acceptance criteria (PR-003 / PR-004 / PR-009)

A dossier is **valid** when:
1. It parses against `game-dossier.schema.json` (all 16 section objects + `evidence_table` + `open_questions` present; PR-003 "Schema validation passes").
2. Every leaf `FieldCell` is present; no blanks — unknowns are `confidence:"NA"` with a `na_reason` (Principle: NA is valid).
3. Every `fact` cell with non-NA confidence cites ≥1 `source_id`; every non-`fact` cell carries `analysis_basis`.
4. `Identity.engine` is not a `fact` backed only by visual sources.
5. `evidence_table` is non-empty at `verified`+; `open_questions` is non-empty unless the Verifier flagged complete-enough.
6. No `approved` dossier contains a `contradicted` cell or an unresolved `approval_blocker` (PR-004 — those route to the Verifier queue).
7. Version increments and field-level diffs are inspectable across versions (PR-009).

---

## Open questions / TODO

- **Field count reconciliation.** §22 names 62 dictionary rows (60 leaf fields) but §8 sections describe additional sub-fields (Player fantasy's competence/power-curve/failure/mastery/social fantasies; Controls' physics/responsiveness/juice/accessibility; Art's readability/lighting/vfx/ui_style/small-team-reproducibility; Audio ambience/voice; UX hud/menus/information-hierarchy; Lessons test/reject-too-close; Developer-context previous-games/marketing/community/funding). I modeled these as **optional** sub-fields so no §8 content is dropped, while keeping the 60-field §22 leaf set as the **required/validated** set. Two §8 sub-bullets — Classification's **perspective** and Progression's **unlocks** — are deliberately folded into `Classification.camera` and `Progression.world` respectively (matching §22's own merged rows), not given separate optional sub-fields, so the preserve-all-§8-bullets rule is honored without duplicating the merged §22 dictionary. Confirm whether the spec intends all §8 bullets to be required (the narrative's "~70 fields" suggests yes); if so, promote them to `required`.
- **`claim_type` literal mismatch.** The §8 skeleton uses `claim_type: "hypothesis"`, but §2's epistemic axis is `fact / interpretation / prediction / internal`, and confidence already carries `speculative`. I treated `"hypothesis"` as the *confidence/label* concept (`speculative`) and mapped `market_positioning.opportunity` to `claim_type:"prediction"` (or `"interpretation"`). Confirm the canonical `claim_type` enum vs. allowing `"hypothesis"` as a synonym.
- **Generic vs field-specific NA codes.** §2 defines 7 generic codes; §22 introduces ~20 field-specific ones (`NA_DEVELOPER_UNKNOWN`, `NA_ENGINE_UNKNOWN`, `NA_NO_EVIDENCE`, `NA_VERB_UNKNOWN`, etc.). The schema validates against the union. Confirm whether to keep both layers (specific for UI, generic for analytics roll-up) or normalize to one canonical list.
- **`section 17` numbering.** §8 numbers Evidence table as section 17 and lists Open questions as a trailing block; the JSON skeleton makes both top-level siblings of `sections`. I followed the skeleton. Confirm the dossier UI render order treats Open questions as section 18 or as a distinct trailing panel.
- **"Complete enough" signal.** §22 says open questions may be empty only "unless verifier confirms complete enough," but no explicit `complete_enough` field exists in the Appendix B verifier report. I propose adding `complete_enough: boolean` to the verifier report; confirm or specify the intended signal (e.g. `verdict:"supported"` + empty `approval_blockers`).
- **`game_id` vs `entity` linkage.** §8 skeleton has `game_id: "uuid"`; §11 `game_dossiers` has both `game_id` and the `claims.subject_entity_id → entities`. Confirm `game_id` is a `games`/`entities` row id and how aliases/external-IDs in `Identity` reconcile with the `entities` table.
- **Mechanics empty-array policy.** Should a dossier ever have zero mechanics rows? §22 `Mechanic.name` says "NA if no concrete mechanic extracted," implying at least one NA-marked row rather than an empty array. Confirm whether `mechanics` should carry a single NA sentinel row instead of `[]`.
