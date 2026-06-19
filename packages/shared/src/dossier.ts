/**
 * @gios/shared — dossier.ts
 *
 * The Game Dossier — "a structured, source-cited, field-complete description of
 * a tracked game … not a blog post. A precision document." (§8 p.16).
 * Mirrors the §8 skeleton + §22 field dictionary as expanded in
 * docs/plan/06-dossier-spec.md §5 (the validatable JSON Schema) and §5.6 (the
 * zod surface). Persisted as game_dossiers.dossier_json JSONB (§11).
 *
 * Three invariants govern every field (§8/§22):
 *   1. Field-complete — all 16 section objects + evidence_table + open_questions
 *      present; a blank is a defect, absence is NA + reason code.
 *   2. Cited — fact cells carry source_ids/claim_ids; non-fact cells carry
 *      analysis_basis + confidence.
 *   3. Refreshable — mutable cells carry last_checked_at + stale_after.
 *
 * The §5.5 status-gated rules (evidence_table.minItems, open_questions non-empty,
 * engine-not-from-visuals, contradiction-blocks-approval) are STRUCTURALLY
 * un-expressible in plain JSON Schema; they are enforced by the Composer/Verifier
 * agents in @gios/core + services/workers. The cell-level invariants (NA reason,
 * fact-cites-source, non-fact-cites-basis) ARE encoded here as refinements.
 */

import { z } from 'zod';
import {
  confidenceLabel,
  dossierClaimType,
  dossierNaReasonCode,
  dossierStatus,
  sourceTierKey,
  verifierStatus,
} from './enums.js';

const uuid = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });

/* -------------------------------------------------------------------------- */
/* 5.1 — The universal FieldCell.                                              */
/* -------------------------------------------------------------------------- */

/**
 * The universal field-cell shape (§8 skeleton generalized; §25 composer prompt).
 * Every leaf dossier field is a FieldCell carrying value/claim_type/confidence/
 * source_ids, plus analysis_basis for non-fact cells and na_reason for NA cells.
 */
export const fieldCell = z
  .object({
    /** Field value; null only when confidence === 'NA'. */
    value: z.unknown().nullable(),
    claim_type: dossierClaimType,
    confidence: confidenceLabel,
    confidence_score: z.number().min(0).max(1).nullable().optional(),
    /** Backing source_items / claim_sources (fact cells cite ≥1). */
    source_ids: z.array(uuid).default([]),
    /** Backing claims rows. */
    claim_ids: z.array(uuid).default([]),
    /** Required (non-null) when claim_type !== 'fact' (§5.1 allOf). */
    analysis_basis: z.string().nullable().optional(),
    /** Required when confidence === 'NA'; generic ∪ §22 field-specific codes. */
    na_reason: dossierNaReasonCode.nullable().optional(),
    last_checked_at: isoTimestamp.nullable().optional(),
    /** Required (non-null) for mutable fields per Appendix C (§6). */
    stale_after: isoTimestamp.nullable().optional(),
    verifier_status: verifierStatus.default('unverified'),
  })
  // NA cells must give a reason code (§5.1; DB ck_na_reason analog).
  .refine((c) => c.confidence !== 'NA' || (c.na_reason != null && String(c.na_reason).length > 0), {
    message: 'NA cells require na_reason',
    path: ['na_reason'],
  })
  // Fact cells (non-NA) must cite ≥1 source (§5.1 allOf).
  .refine((c) => c.claim_type !== 'fact' || c.confidence === 'NA' || c.source_ids.length > 0, {
    message: 'fact cells require >=1 source_id',
    path: ['source_ids'],
  })
  // Non-fact cells (non-NA) must carry analysis_basis (§5.1 allOf).
  .refine(
    (c) =>
      c.claim_type === 'fact' ||
      c.confidence === 'NA' ||
      (c.analysis_basis != null && c.analysis_basis.length > 0),
    {
      message: 'interpretation/prediction/internal cells require analysis_basis',
      path: ['analysis_basis'],
    },
  );
export type FieldCell = z.infer<typeof fieldCell>;

/* -------------------------------------------------------------------------- */
/* 5.2 — Mechanic row.                                                         */
/* -------------------------------------------------------------------------- */

/** §8 skeleton mechanics[] row; §22 Mechanic.* rules. */
export const mechanicRow = z.object({
  /** Mechanic.name — NA if no concrete mechanic extracted. */
  name: fieldCell,
  /** Mechanic.player_verb — NA_VERB_UNKNOWN. */
  player_verbs: z.array(z.string()).default([]),
  /** Mechanic.dependencies — mark as inferred. */
  dependencies: fieldCell.optional(),
  /** Mechanic.tuning_variables — hypothesis allowed; label. */
  tuning_variables: fieldCell.optional(),
  skill_expression: fieldCell.optional(),
  feedback: fieldCell.optional(),
  implementation_complexity: fieldCell.optional(),
  evidence_claim_ids: z.array(uuid).default([]),
  confidence: confidenceLabel,
});
export type MechanicRow = z.infer<typeof mechanicRow>;

/* -------------------------------------------------------------------------- */
/* 5.3 — Evidence-table row (§8 section 17; "never optional").                 */
/* -------------------------------------------------------------------------- */

export const evidenceRow = z.object({
  claim_id: uuid,
  source_id: uuid,
  tier: sourceTierKey,
  confidence: confidenceLabel,
  last_checked_at: isoTimestamp,
  verifier_status: verifierStatus,
  /** claim_ids that contradict this row. */
  contradictions: z.array(uuid).default([]),
  notes: z.string().nullable().default(null),
});
export type EvidenceRow = z.infer<typeof evidenceRow>;

/* -------------------------------------------------------------------------- */
/* Open-questions row (§8 trailing block).                                     */
/* -------------------------------------------------------------------------- */

export const openQuestion = z.object({
  question: z.string().min(1),
  category: z.enum([
    'unknown',
    'required_source',
    'playtest',
    'market_research',
    'implementation_spike',
    'legal_ip_review',
  ]),
  /** field_paths this question blocks confidence on. */
  blocks: z.array(z.string()).default([]),
  /** Verifier finding that raised it, if any. */
  source_finding_id: z.string().nullable().default(null),
});
export type OpenQuestion = z.infer<typeof openQuestion>;

/* -------------------------------------------------------------------------- */
/* 5.4 — The 16 section objects.                                               */
/* Required leaf fields = the §22 dictionary leaves; extra §8 sub-bullets are   */
/* OPTIONAL so no §8 content is dropped (06-dossier-spec.md §4 field-count note).*/
/* -------------------------------------------------------------------------- */

/** 1. Identity. engine: NEVER infer from visuals alone (§22 bolded rule). */
const identitySection = z.object({
  title: fieldCell,
  developer: fieldCell,
  publisher: fieldCell,
  release_date: fieldCell,
  platforms: fieldCell,
  engine: fieldCell,
  store_links: fieldCell,
  aliases: fieldCell.optional(),
  franchise: fieldCell.optional(),
  official_links: fieldCell.optional(),
  external_ids: fieldCell.optional(),
  release_status: fieldCell.optional(),
});

/** 2. One-sentence truth. */
const truthSection = z.object({
  one_sentence: fieldCell,
});

/** 3. Classification. (§8 perspective folded into camera per §22.) */
const classificationSection = z.object({
  primary_genre: fieldCell,
  camera: fieldCell,
  input_style: fieldCell,
  player_count: fieldCell,
  monetization: fieldCell,
  secondary_genre: fieldCell.optional(),
  tags: fieldCell.optional(),
  session_length: fieldCell.optional(),
  release_model: fieldCell.optional(),
  audience: fieldCell.optional(),
});

/** 4. Player fantasy. */
const playerFantasySection = z.object({
  fantasy: fieldCell,
  emotional_promise: fieldCell,
  competence_fantasy: fieldCell.optional(),
  power_curve: fieldCell.optional(),
  failure_fantasy: fieldCell.optional(),
  mastery_fantasy: fieldCell.optional(),
  social_collection_fantasy: fieldCell.optional(),
});

/** 5. Core loops. */
const coreLoopsSection = z.object({
  loop_5_second: fieldCell,
  loop_30_second: fieldCell,
  loop_5_minute: fieldCell,
  loop_long_term: fieldCell,
  loop_session: fieldCell.optional(),
  loop_failure_reward_upgrade_social: fieldCell.optional(),
});

/** 7. Progression. (§8 unlocks folded into world per §22.) */
const progressionSection = z.object({
  character: fieldCell,
  world: fieldCell,
  economy: fieldCell,
  retention_hooks: fieldCell,
  meta_progression: fieldCell.optional(),
  difficulty_curve: fieldCell.optional(),
});

/** 8. Controls and game feel. */
const controlsSection = z.object({
  movement: fieldCell,
  camera: fieldCell,
  feedback: fieldCell,
  animation_feel: fieldCell.optional(),
  physics: fieldCell.optional(),
  responsiveness: fieldCell.optional(),
  juice: fieldCell.optional(),
  accessibility: fieldCell.optional(),
  engine_implications: fieldCell.optional(),
});

/** 9. Art direction. */
const artSection = z.object({
  visual_style: fieldCell,
  color_language: fieldCell,
  shape_language: fieldCell,
  asset_complexity: fieldCell,
  readability: fieldCell.optional(),
  lighting: fieldCell.optional(),
  vfx: fieldCell.optional(),
  ui_style: fieldCell.optional(),
  small_team_reproducibility: fieldCell.optional(),
});

/** 10. Audio direction. */
const audioSection = z.object({
  music: fieldCell,
  sound_design: fieldCell,
  ambience: fieldCell.optional(),
  voice_dialogue: fieldCell.optional(),
  audio_as_gameplay_signal: fieldCell.optional(),
});

/** 11. UX and onboarding. */
const uxSection = z.object({
  first_60_seconds: fieldCell,
  tutorial: fieldCell,
  friction: fieldCell,
  hud: fieldCell.optional(),
  menus: fieldCell.optional(),
  information_hierarchy: fieldCell.optional(),
  accessibility: fieldCell.optional(),
});

/** 12. Market positioning. */
const marketPositioningSection = z.object({
  audience: fieldCell,
  comparables: fieldCell,
  differentiator: fieldCell,
  demand_signals: fieldCell,
  saturation_risk: fieldCell,
  opportunity: fieldCell,
  hook: fieldCell.optional(),
  capsule_trailer_promise: fieldCell.optional(),
  pricing_context: fieldCell.optional(),
  risks: fieldCell.optional(),
});

/** 13. Reception. */
const receptionSection = z.object({
  positive_patterns: fieldCell,
  negative_patterns: fieldCell,
  launch_issues: fieldCell.optional(),
  patch_response: fieldCell.optional(),
  community_memes: fieldCell.optional(),
  creator_coverage: fieldCell.optional(),
});

/** 14. Developer context. */
const studioContextSection = z.object({
  history: fieldCell,
  update_cadence: fieldCell,
  previous_games: fieldCell.optional(),
  marketing_channels: fieldCell.optional(),
  community_strategy: fieldCell.optional(),
  public_funding_team: fieldCell.optional(),
});

/** 15. Lessons for Phoenix Feather. */
const lessonsSection = z.object({
  steal_structurally: fieldCell,
  avoid: fieldCell,
  prototype: fieldCell,
  test: fieldCell.optional(),
  reject_too_close: fieldCell.optional(),
});

/** 16. Asset/code implications. internal-class cells per §22. */
const implementationSection = z.object({
  godot_notes: fieldCell,
  unity_notes: fieldCell,
  roblox_notes: fieldCell,
  required_art: fieldCell,
  required_audio: fieldCell,
  required_systems: fieldCell,
  reusable_patterns: fieldCell.optional(),
  internal_matches: fieldCell.optional(),
  missing_capabilities: fieldCell.optional(),
});

/** sections{} — the 16 narrative/field sections (§8 1-16). Section 6 Mechanics
 *  is the top-level `mechanics` array per the §8 skeleton, not a section object. */
export const dossierSections = z.object({
  identity: identitySection,
  truth: truthSection,
  classification: classificationSection,
  player_fantasy: playerFantasySection,
  core_loops: coreLoopsSection,
  mechanics: z.array(mechanicRow).default([]),
  progression: progressionSection,
  controls: controlsSection,
  art: artSection,
  audio: audioSection,
  ux: uxSection,
  market_positioning: marketPositioningSection,
  reception: receptionSection,
  studio_context: studioContextSection,
  lessons: lessonsSection,
  implementation: implementationSection,
});
export type DossierSections = z.infer<typeof dossierSections>;

/* -------------------------------------------------------------------------- */
/* 5.4 — The dossier root (§8 skeleton + §11 game_dossiers).                   */
/* -------------------------------------------------------------------------- */

export const dossier = z.object({
  game_id: uuid,
  /** PR-009 — dossiers are versioned; field diffs inspectable. */
  version: z.number().int().min(1),
  /** §8: draft | verified | approved | archived. */
  status: dossierStatus,
  sections: dossierSections,
  /** §22 "Evidence.table — NEVER OPTIONAL". minItems enforced at verified+ by agents. */
  evidence_table: z.array(evidenceRow).default([]),
  /** §22 "OpenQuestions — NEVER EMPTY unless verifier confirms complete enough". */
  open_questions: z.array(openQuestion).default([]),
});
export type Dossier = z.infer<typeof dossier>;
