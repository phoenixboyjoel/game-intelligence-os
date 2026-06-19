/**
 * @gios/shared — verifier-report.ts
 *
 * The §25 Appendix B Verifier Report Schema (docs/plan/18-appendices-reference.md
 * §2, reproduced from spec p.44). Stored as game_dossiers.verifier_report JSONB
 * (§11) and surfaced via GET /dossiers/{id} (§14).
 *
 * SPEC-VERBATIM: the top-level field names (verdict, summary, findings,
 * fields_forced_to_na, confidence_changes, recommended_additional_sources,
 * approval_blockers) and the findings[] element shape are exact — must not change.
 *
 * beyond-spec: the spec leaves fields_forced_to_na / confidence_changes /
 * recommended_additional_sources / approval_blockers as empty arrays `[]` with
 * NO element shapes. The element shapes below are the implementation choice from
 * §2.2 to make the contract buildable; only the element shapes are beyond-spec.
 */

import { z } from 'zod';
import {
  findingSeverity,
  naReasonCode,
  scoredConfidenceLabel,
  verifierAction,
  verifierFindingType,
  verifierVerdict,
} from './enums.js';

const uuid = z.string().uuid();

/** §25 App. B findings[] element — SPEC-VERBATIM shape. */
export const verifierFinding = z.object({
  finding_type: verifierFindingType,
  /** JSON path into the dossier, e.g. 'sections.identity.release_date'. */
  field_path: z.string(),
  /** The claim the finding attaches to, or null for structural findings. */
  claim_id: uuid.nullable(),
  severity: findingSeverity,
  explanation: z.string(),
  cited_source_ids: z.array(uuid).default([]),
  recommended_action: verifierAction,
});
export type VerifierFinding = z.infer<typeof verifierFinding>;

/* --- below: element shapes are beyond-spec; arrays + names are spec-verbatim --- */

/** beyond-spec element: a field the verifier downgraded to NA (§2.2). */
export const fieldForcedToNa = z.object({
  field_path: z.string(),
  na_reason: naReasonCode,
  explanation: z.string(),
});
export type FieldForcedToNa = z.infer<typeof fieldForcedToNa>;

/** beyond-spec element: a proposed confidence transition per field (§2.2). */
export const confidenceChange = z.object({
  field_path: z.string(),
  claim_id: uuid.nullable(),
  from: scoredConfidenceLabel,
  to: scoredConfidenceLabel,
  reason: z.string(),
});
export type ConfidenceChange = z.infer<typeof confidenceChange>;

/** beyond-spec element: a source to fetch to close a gap (§2.2). */
export const recommendedAdditionalSource = z.object({
  /** What gap it closes. */
  purpose: z.string(),
  suggested_query_or_url: z.string(),
  /** §6 adapter key. */
  preferred_adapter: z.string().optional(),
  /** §2 source tier (numeric 0..5). */
  target_tier: z.number().int().min(0).max(5).optional(),
});
export type RecommendedAdditionalSource = z.infer<typeof recommendedAdditionalSource>;

/** beyond-spec element: a finding that MUST be resolved before approval (§2.2). */
export const approvalBlocker = z.object({
  /** Index into findings[]. */
  finding_index: z.number().int().nonnegative(),
  reason: z.string(),
});
export type ApprovalBlocker = z.infer<typeof approvalBlocker>;

/** The §25 Appendix B verifier report. */
export const verifierReport = z.object({
  verdict: verifierVerdict,
  summary: z.string(),
  findings: z.array(verifierFinding).default([]),
  fields_forced_to_na: z.array(fieldForcedToNa).default([]),
  confidence_changes: z.array(confidenceChange).default([]),
  recommended_additional_sources: z.array(recommendedAdditionalSource).default([]),
  approval_blockers: z.array(approvalBlocker).default([]),
});
export type VerifierReport = z.infer<typeof verifierReport>;
