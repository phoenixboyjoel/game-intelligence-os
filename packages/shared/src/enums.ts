/**
 * @gios/shared — enums.ts
 *
 * Closed vocabularies shared across the whole system. These mirror the named
 * PostgreSQL ENUM types in docs/plan/09-data-model.md §2 (lines 56-133) and the
 * §2 correctness-model tables in docs/plan/01-mission-principles-correctness.md.
 *
 * Source of truth ordering (a value MUST trace to one of these):
 *   - Spec §2 (p.4): confidence labels, NA reason codes, source tiers, claim taxonomy.
 *   - Spec §25 Appendix B (p.44): verifier verdict / finding_type / severity / recommended_action.
 *   - Spec §20.1 (p.34): adapter fetch_status.
 *   - Spec §8 (p.16): dossier status.
 *
 * Casing note: the DB uses snake/lowercase ('na', 'tier_0', 'factual'). The
 * dossier JSON skeleton (§8) and shared dossier schema use a DIFFERENT casing
 * for some of the same concepts ('NA', 'tier0', 'fact'). Both are encoded here
 * and the divergence is documented at each enum so the boundary is explicit and
 * downstream code never silently picks the wrong spelling.
 */

import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Confidence ladder (§2 p.4) — the 7-level scale.                             */
/* -------------------------------------------------------------------------- */

/**
 * Confidence label as it appears in the dossier JSON / shared schemas (§8, §22).
 * 'NA' is a label, not a score: it sets confidence_score = null and requires a
 * na_reason. The numeric bands (confirmed 0.90-1.00 ... contradicted 0.00) live
 * in the DB `confidence_bands` lookup; see CONFIDENCE_BANDS below.
 */
export const confidenceLabel = z.enum([
  'confirmed',
  'very_likely',
  'likely',
  'speculative',
  'unsupported',
  'contradicted',
  'NA',
]);
export type ConfidenceLabel = z.infer<typeof confidenceLabel>;

/**
 * The non-NA confidence labels (used where 'NA' is represented out-of-band,
 * e.g. verifier confidence_changes from/to per Appendix B).
 */
export const scoredConfidenceLabel = z.enum([
  'confirmed',
  'very_likely',
  'likely',
  'speculative',
  'unsupported',
  'contradicted',
]);
export type ScoredConfidenceLabel = z.infer<typeof scoredConfidenceLabel>;

/**
 * DB-casing variant of the confidence label (09-data-model.md line 56:
 * confidence_label ENUM uses lowercase 'na'). Kept for code that talks to the
 * database directly. The JSON/dossier surface uses `confidenceLabel` above.
 */
export const dbConfidenceLabel = z.enum([
  'confirmed',
  'very_likely',
  'likely',
  'speculative',
  'unsupported',
  'contradicted',
  'na',
]);
export type DbConfidenceLabel = z.infer<typeof dbConfidenceLabel>;

/**
 * Confidence score bands (§2 p.4; DB `confidence_bands` seed, 09-data-model.md
 * lines 145-152). 'NA' is not scored (null bounds). The Verifier uses these to
 * validate that confidence_score falls inside its label band.
 */
export const CONFIDENCE_BANDS: Record<
  ConfidenceLabel,
  { min: number | null; max: number | null; description: string }
> = {
  confirmed: {
    min: 0.9,
    max: 1.0,
    description: 'Official / first-party / platform API / internal parse; no known contradiction.',
  },
  very_likely: {
    min: 0.75,
    max: 0.89,
    description: 'Multiple strong sources but not direct official, or not freshly verified.',
  },
  likely: {
    min: 0.6,
    max: 0.74,
    description: 'Partially supported; limited by age, ambiguity, or source quality.',
  },
  speculative: {
    min: 0.3,
    max: 0.59,
    description: 'Inference or hypothesis; must be labeled.',
  },
  unsupported: {
    min: 0.01,
    max: 0.29,
    description: 'No sufficient evidence; draft note only, not canonical fact.',
  },
  contradicted: {
    min: 0.0,
    max: 0.0,
    description: 'Reliable sources disagree; requires review.',
  },
  NA: {
    min: null,
    max: null,
    description: 'Unknown, inaccessible, not applicable, blocked, or intentionally not collected.',
  },
};

/* -------------------------------------------------------------------------- */
/* NA reason codes (§2 p.4) — the 7 generic codes.                             */
/* -------------------------------------------------------------------------- */

/**
 * The 7 generic NA reason codes (§2 p.4). Exactly one is stored when
 * confidence = 'NA'. A blank field with no code is a defect (Principle P3).
 * Mirrors the DB `na_reason_code` ENUM (09-data-model.md lines 61-64).
 */
export const naReasonCode = z.enum([
  'NA_UNKNOWN',
  'NA_NOT_APPLICABLE',
  'NA_PERMISSION_REQUIRED',
  'NA_RATE_LIMITED',
  'NA_BLOCKED_BY_TERMS',
  'NA_SOURCE_CONFLICT',
  'NA_USER_PRIVATE',
]);
export type NaReasonCode = z.infer<typeof naReasonCode>;

/**
 * Human-readable meanings of the generic NA codes (§2 p.4).
 */
export const NA_REASON_MEANINGS: Record<NaReasonCode, string> = {
  NA_UNKNOWN: 'The information may exist but was not found.',
  NA_NOT_APPLICABLE: 'The field does not apply.',
  NA_PERMISSION_REQUIRED: 'Requires account, owner access, OAuth scope, or private analytics.',
  NA_RATE_LIMITED: 'Could not fetch due to rate limit.',
  NA_BLOCKED_BY_TERMS: 'The desired collection method is not allowed or too risky.',
  NA_SOURCE_CONFLICT: 'Sources conflict and require human resolution.',
  NA_USER_PRIVATE: 'User settings prevent extraction or upload.',
};

/**
 * beyond-spec: field-specific NA codes introduced by §22 (e.g. NA_ENGINE_UNKNOWN).
 * 06-dossier-spec.md §3.2 treats each as a typed specialization of a generic
 * family — the UI shows the specific code, analytics roll up to the generic one.
 * The DB stores only the generic enum in collection-failure columns; the
 * field-specific codes live in dossier_json and are validated by THIS union, not
 * the DB enum (09-data-model.md lines 65-67). This list is the §22 set named in
 * the field dictionary; it is open and may grow with the dictionary.
 */
export const fieldSpecificNaReasonCode = z.enum([
  'NA_DEVELOPER_UNKNOWN',
  'NA_PUBLISHER_UNKNOWN',
  'NA_SELF_PUBLISHED_UNCLEAR',
  'NA_DATE_UNKNOWN',
  'NA_PLATFORM_UNKNOWN',
  'NA_ENGINE_UNKNOWN',
  'NA_STORE_LINK_UNKNOWN',
  'NA_GENRE_UNCLEAR',
  'NA_SECONDARY_GENRE_UNKNOWN',
  'NA_CAMERA_UNKNOWN',
  'NA_INPUT_UNKNOWN',
  'NA_PLAYER_COUNT_UNKNOWN',
  'NA_MONETIZATION_UNKNOWN',
  'NA_VERB_UNKNOWN',
  'NA_NO_EVIDENCE',
  'NA_ECONOMY_UNKNOWN',
  'NA_MOVEMENT_UNKNOWN',
  'NA_VISUAL_UNKNOWN',
  'NA_AUDIO_UNKNOWN',
  'NA_TUTORIAL_UNKNOWN',
  'NA_DIFFERENTIATOR_UNKNOWN',
  'NA_STUDIO_HISTORY_UNKNOWN',
]);
export type FieldSpecificNaReasonCode = z.infer<typeof fieldSpecificNaReasonCode>;

/**
 * The full NA-code vocabulary a dossier FieldCell may carry: the 7 generic
 * codes (§2) ∪ the §22 field-specific codes. 06-dossier-spec.md §3.2 mandates
 * validating na_reason against this union.
 */
export const dossierNaReasonCode = z.union([naReasonCode, fieldSpecificNaReasonCode]);
export type DossierNaReasonCode = z.infer<typeof dossierNaReasonCode>;

/* -------------------------------------------------------------------------- */
/* Source tiers (§2 p.4) — 6 tiers, Tier 0 .. Tier 5.                          */
/* -------------------------------------------------------------------------- */

/**
 * Source tier as a small integer (0-5). §2 numbers the tiers; the §20.1 adapter
 * result / verifier `target_tier` use the numeric form (Appendix B
 * recommended_additional_sources.target_tier is `int 0..5`).
 */
export const sourceTierNumber = z.number().int().min(0).max(5);
export type SourceTierNumber = z.infer<typeof sourceTierNumber>;

/**
 * String-key source tier as used in the dossier evidence table (§22; the
 * dossier schema EvidenceRow.tier enum is 'tier0'..'tier5').
 */
export const sourceTierKey = z.enum(['tier0', 'tier1', 'tier2', 'tier3', 'tier4', 'tier5']);
export type SourceTierKey = z.infer<typeof sourceTierKey>;

/**
 * DB-casing source tier (09-data-model.md line 70: source_tier ENUM uses
 * 'tier_0'..'tier_5'). Kept for direct DB interop.
 */
export const dbSourceTier = z.enum(['tier_0', 'tier_1', 'tier_2', 'tier_3', 'tier_4', 'tier_5']);
export type DbSourceTier = z.infer<typeof dbSourceTier>;

/**
 * Tier "Use" descriptions (§2 p.4), keyed by numeric tier.
 */
export const SOURCE_TIER_USE: Record<number, string> = {
  0: 'Internal primary: local files, own analytics, approved human notes.',
  1: 'External primary: official site, store page, platform API, developer post, press kit.',
  2: 'Platform-derived: IGDB, Steam public signals, YouTube metadata, X API metadata.',
  3: 'Reputable secondary: interviews, games press, talks, postmortems.',
  4: 'Community: reviews, forums, comments, wiki pages; sentiment-useful, weak for fact.',
  5: 'Model inference: useful for hypotheses, never canonical fact alone.',
};

/* -------------------------------------------------------------------------- */
/* Claim taxonomy (§1 p.3 / §2 p.4) — facts vs interpretations separated.      */
/* -------------------------------------------------------------------------- */

/**
 * Claim class as stored in the DB `claims.claim_class` ENUM
 * (09-data-model.md line 73): factual | interpretive | predictive | internal.
 * This is the machine-level expression of Principle P4. The `claims` table /
 * `claim.ts` schema use THIS casing.
 */
export const claimClass = z.enum(['factual', 'interpretive', 'predictive', 'internal']);
export type ClaimClass = z.infer<typeof claimClass>;

/**
 * Dossier-facing claim type (§8 skeleton, §22, 06-dossier-spec.md §3.4 / §5.6).
 * The dossier FieldCell uses 'fact' | 'interpretation' | 'prediction' | 'internal'
 * — a DIFFERENT spelling from the DB `claim_class`. The §8 skeleton also shows a
 * legacy 'hypothesis' literal; per 06-dossier-spec.md Open Question + §3.4 it is
 * treated as the *confidence* concept ('speculative'), NOT a claim_type member,
 * so it is intentionally excluded here.
 */
export const dossierClaimType = z.enum(['fact', 'interpretation', 'prediction', 'internal']);
export type DossierClaimType = z.infer<typeof dossierClaimType>;

/**
 * beyond-spec: explicit bidirectional mapping between the DB `claim_class` and
 * the dossier `claim_type` spellings, so the core and workers translate without
 * guessing. Grounded in the §2 taxonomy (the two enums describe the same four
 * epistemic classes).
 */
export const CLAIM_CLASS_TO_DOSSIER_TYPE: Record<ClaimClass, DossierClaimType> = {
  factual: 'fact',
  interpretive: 'interpretation',
  predictive: 'prediction',
  internal: 'internal',
};
export const DOSSIER_TYPE_TO_CLAIM_CLASS: Record<DossierClaimType, ClaimClass> = {
  fact: 'factual',
  interpretation: 'interpretive',
  prediction: 'predictive',
  internal: 'internal',
};

/* -------------------------------------------------------------------------- */
/* Claim-source relationship (§11 DDL) — supports/contradicts/mentions/context */
/* -------------------------------------------------------------------------- */

/**
 * The `claim_sources.relationship` set, verbatim from the §11 CHECK / DB
 * `claim_source_relationship` ENUM (09-data-model.md line 76). A 'contradicts'
 * row is the spec's "contradiction link" (§2.5).
 */
export const claimSourceRelationship = z.enum(['supports', 'contradicts', 'mentions', 'context']);
export type ClaimSourceRelationship = z.infer<typeof claimSourceRelationship>;

/* -------------------------------------------------------------------------- */
/* Verifier status (§11 claims.verifier_status; §25 App. B).                   */
/* -------------------------------------------------------------------------- */

/**
 * Per-claim / per-field verifier status. 06-dossier-spec.md §3.5 adds the
 * 'unverified' default to the §25 verdict trio for a freshly composed cell.
 */
export const verifierStatus = z.enum(['unverified', 'supported', 'needs_review', 'rejected']);
export type VerifierStatus = z.infer<typeof verifierStatus>;

/**
 * Dossier-level Verifier verdict (§25 Appendix B, p.44; DB `verifier_verdict`
 * ENUM, 09-data-model.md line 111). Note: no 'unverified' — a report always
 * carries a decided verdict.
 */
export const verifierVerdict = z.enum(['supported', 'needs_review', 'rejected']);
export type VerifierVerdict = z.infer<typeof verifierVerdict>;

/* -------------------------------------------------------------------------- */
/* Verifier finding type / severity / recommended action (§25 App. B).        */
/* -------------------------------------------------------------------------- */

/** §25 App. B finding_type (verbatim, p.44). DB `verifier_finding_type`. */
export const verifierFindingType = z.enum([
  'unsupported_claim',
  'contradiction',
  'policy_risk',
  'schema_error',
  'stale_data',
  'source_mismatch',
]);
export type VerifierFindingType = z.infer<typeof verifierFindingType>;

/** §25 App. B severity (verbatim, p.44). DB `finding_severity`. */
export const findingSeverity = z.enum(['critical', 'high', 'medium', 'low']);
export type FindingSeverity = z.infer<typeof findingSeverity>;

/** §25 App. B recommended_action (verbatim, p.44). DB `verifier_action`. */
export const verifierAction = z.enum([
  'approve',
  'reject',
  'mark_na',
  'request_source',
  'refresh',
  'edit',
  'merge_duplicate',
]);
export type VerifierAction = z.infer<typeof verifierAction>;

/* -------------------------------------------------------------------------- */
/* Adapter fetch_status (§20.1 p.34).                                          */
/* -------------------------------------------------------------------------- */

/**
 * The five terminal/transient adapter states (§20.1; DB `fetch_status` ENUM,
 * 09-data-model.md lines 85-87). Also the source_item access_status domain.
 */
export const fetchStatus = z.enum([
  'fetched',
  'blocked_auth',
  'blocked_policy',
  'failed_retryable',
  'failed_terminal',
]);
export type FetchStatus = z.infer<typeof fetchStatus>;

/* -------------------------------------------------------------------------- */
/* Source-item ingestion state machine (§5 + §19).                             */
/* -------------------------------------------------------------------------- */

/**
 * The full source_item ingestion state machine (§5/§19; DB `source_item_state`
 * ENUM, 09-data-model.md lines 90-94). `fetch_status` is a 5-value subset that
 * maps into this larger machine (see 04-source-adapters.md §8).
 */
export const sourceItemState = z.enum([
  'submitted',
  'normalized',
  'queued',
  'fetching',
  'fetched',
  'partial_extraction',
  'extracted',
  'blocked_auth',
  'blocked_policy',
  'rate_limited',
  'failed_retryable',
  'failed_terminal',
  'resolved',
  'ambiguous',
  'unresolved',
  'linked',
  'archived',
]);
export type SourceItemState = z.infer<typeof sourceItemState>;

/* -------------------------------------------------------------------------- */
/* Dossier status (§8 p.16 + §19).                                             */
/* -------------------------------------------------------------------------- */

/**
 * Dossier lifecycle status surfaced in the dossier JSON (§8 p.16):
 * draft | verified | approved | archived. 06-dossier-spec.md §1 uses these four
 * in the FieldCell-bearing schema; the DB `dossier_status` ENUM additionally
 * carries 'superseded'/'rejected' (09-data-model.md lines 100, beyond-spec there).
 * The shared dossier schema validates the four-value §8 set.
 */
export const dossierStatus = z.enum(['draft', 'verified', 'approved', 'archived']);
export type DossierStatus = z.infer<typeof dossierStatus>;

/* -------------------------------------------------------------------------- */
/* Claim lifecycle state (§19 p.30).                                           */
/* -------------------------------------------------------------------------- */

/**
 * Claim lifecycle state (§19; DB `claim_state` ENUM, 09-data-model.md line 82).
 * The 5 spec-enumerated states + beyond-spec 'approved' (applies §19.1 approval
 * at the claim level).
 */
export const claimState = z.enum([
  'proposed',
  'supported',
  'contradicted',
  'stale',
  'rejected',
  'approved',
]);
export type ClaimState = z.infer<typeof claimState>;

/* -------------------------------------------------------------------------- */
/* Adapter key registry (§6 set; canonicalized in 18-appendices §1, OQ 8).     */
/* -------------------------------------------------------------------------- */

/**
 * beyond-spec: canonical machine-key strings for the §6 adapter set. The spec
 * names adapters in prose/headings but never fixes key strings
 * (18-appendices-reference.md Open Question 8). These keys are this project's
 * canonicalization; they back `adapter_name`, `recommended_adapters`, and the
 * verifier's `preferred_adapter`. NOTE: 04-source-adapters.md keeps the Steam
 * public/private wall as two distinct adapters, so both appear here.
 */
export const adapterKey = z.enum([
  'openai_provider',
  'claude_provider',
  'mcp_internal',
  'youtube',
  'x_twitter',
  'steam_store',
  'steamworks_private',
  'igdb',
  'itch_io',
  'roblox',
  'godot_local',
  'unity_local',
  'web_article',
  'document_file',
]);
export type AdapterKey = z.infer<typeof adapterKey>;
