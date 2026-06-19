/**
 * @gios/shared — claim.ts
 *
 * The claim ledger record + its evidence links. "A claim is any statement that
 * could be wrong" (§2 p.4). Mirrors the `claims` (§3.6, lines 303-329) and
 * `claim_sources` (§3.7, lines 336-345) tables in docs/plan/09-data-model.md and
 * the §2.5 per-claim metadata contract in
 * docs/plan/01-mission-principles-correctness.md.
 *
 * The correctness invariants from §2 are encoded as zod refinements so TS and
 * (via the emitted JSON Schema) Python validate the identical contract:
 *   - na_reason required iff confidence === 'NA'         (DB ck_na_reason)
 *   - normalized_value is null when confidence === 'NA'  (DB ck_na_value)
 *   - non-factual claims carry analysis_basis            (DB ck_interp_basis)
 *   - confidence_score is null iff confidence === 'NA'   (§2 ladder)
 */

import { z } from 'zod';
import {
  claimClass,
  claimSourceRelationship,
  claimState,
  confidenceLabel,
  naReasonCode,
  sourceTierKey,
  verifierStatus,
} from './enums.js';

const isoTimestamp = z.string().datetime({ offset: true });

/**
 * Evidence link: which source supports/contradicts/mentions a claim. A
 * 'contradicts' row is the spec's "contradiction link" (§2.5). Composite
 * identity (claim_id, source_item_id, relationship) matches the §11 PK.
 */
export const claimSource = z.object({
  source_item_id: z.string().uuid(),
  relationship: claimSourceRelationship,
  /** Exact quote / locator into the snapshot (§11 quote_or_pointer). */
  quote_or_pointer: z.string().nullable().default(null),
  /** Tier as judged at link time (§8 evidence table). */
  source_tier: sourceTierKey.nullable().default(null),
});
export type ClaimSource = z.infer<typeof claimSource>;

/**
 * The claim record. Mirrors `claims` (§3.6).
 */
export const claim = z
  .object({
    id: z.string().uuid(),

    /** FK to entities(id); the subject this claim is about. */
    subject_entity_id: z.string().uuid().nullable().default(null),

    /**
     * Semantic key, e.g. 'release_date', 'platform', 'core_loop.5_second'
     * (09-data-model.md line 306, distinct from claim_class).
     */
    claim_type: z.string().min(1),

    /** §2 four-class partition: factual|interpretive|predictive|internal. */
    claim_class: claimClass,

    /** §8/§22 dossier field this claim backs, e.g. 'identity.developer'. */
    field_path: z.string().nullable().default(null),

    /** "What is being claimed." */
    claim_text: z.string().min(1),

    /** Machine-comparable value; null when confidence === 'NA'. */
    normalized_value: z.unknown().nullable().default(null),

    /** §2 confidence ladder label. */
    confidence: confidenceLabel,

    /** 0.000-1.000 per the ladder band; null iff confidence === 'NA'. */
    confidence_score: z.number().min(0).max(1).nullable().default(null),

    /** §2; required iff confidence === 'NA'. */
    na_reason: naReasonCode.nullable().default(null),

    /** §8 interpretive/predictive/internal claims must cite an analysis basis. */
    analysis_basis: z.string().nullable().default(null),

    /** §19 lifecycle state. */
    state: claimState.default('proposed'),

    /** Last verifier verdict tag (denormalized for queue speed). */
    verifier_status: verifierStatus.nullable().default(null),

    /** Evidence links; 'contradicts' rows are contradiction links (§2.5). */
    sources: z.array(claimSource).default([]),

    first_seen_at: isoTimestamp,
    /** Spec's last_checked_at; anchor for staleness (P5). */
    last_verified_at: isoTimestamp.nullable().default(null),
    last_checked_at: isoTimestamp.nullable().default(null),
    /** Recheck deadline; past this the claim is stale (P5). */
    stale_after: isoTimestamp.nullable().default(null),

    created_at: isoTimestamp,
    updated_at: isoTimestamp,
  })
  // DB ck_na_reason: na_reason present iff confidence === 'NA'.
  .refine((c) => (c.confidence === 'NA') === (c.na_reason != null), {
    message: "na_reason is required iff confidence === 'NA'",
    path: ['na_reason'],
  })
  // §2 ladder: 'NA' is not scored; everything else is scored.
  .refine((c) => (c.confidence === 'NA') === (c.confidence_score == null), {
    message: "confidence_score is null iff confidence === 'NA'",
    path: ['confidence_score'],
  })
  // DB ck_na_value: normalized_value is null when NA.
  .refine((c) => c.confidence !== 'NA' || c.normalized_value == null, {
    message: "normalized_value must be null when confidence === 'NA'",
    path: ['normalized_value'],
  })
  // DB ck_interp_basis: non-factual, non-NA claims must carry analysis_basis.
  .refine(
    (c) =>
      c.claim_class === 'factual' ||
      c.confidence === 'NA' ||
      (c.analysis_basis != null && c.analysis_basis.length > 0),
    {
      message: 'interpretive/predictive/internal claims require analysis_basis (unless NA)',
      path: ['analysis_basis'],
    },
  )
  // Canonical-promotion guard (§2.5): a 'contradicted' claim scores 0.00.
  .refine((c) => c.confidence !== 'contradicted' || c.confidence_score === 0, {
    message: "a 'contradicted' claim must have confidence_score === 0",
    path: ['confidence_score'],
  });
export type Claim = z.infer<typeof claim>;
