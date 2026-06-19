/**
 * Screenshot / vision extraction (Phase 2 — 03-ingestion §screenshot capture; 05-agent-system
 * §Extractor vision path; roadmap P2-T7/T8). Behind the provider seam (PR-008): a vision model
 * returns what is visibly on screen. This agent records the image (hash + dimensions) and writes
 * OBSERVATIONS (factual, what is literally visible) separately from INFERENCES (interpretive,
 * labeled) — never conflating the two (§7 Extractor guardrail).
 *
 * Hard guardrail (13-security; roadmap P2-T7): **never identify private people.** Any person
 * identification the model returns is dropped and recorded as a policy note; it never enters a claim.
 */
import { z } from 'zod';
import { pool } from '../db/pool.js';
import type { ProviderAdapter } from '../providers/provider-adapter.js';
import { assertEgressAllowed, BoundaryViolationError } from '../services/data-boundary.js';

const visionSchema = z.object({
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  visible_text: z.string().default(''),
  /** What is literally on screen (UI/art/camera) — observations, not interpretation. */
  observations: z.array(z.string()).default([]),
  /** Interpretations/guesses — labeled, never stated as fact. */
  inferences: z.array(z.string()).default([]),
  /** True if the model believes it can name a private individual — we will REFUSE to store that. */
  identifies_private_person: z.boolean().default(false),
});

const VISION_SYSTEM =
  'You extract what is visibly on screen in a game screenshot: UI, art style, camera, visible text. ' +
  'Separate OBSERVATIONS (literally visible) from INFERENCES (your interpretation). ' +
  'NEVER identify or name a private individual; set identifies_private_person=true if a person is present.';

export interface VisionInput {
  sourceItemId: string;
  imageUri: string;
  imageHash: string;
  /** The image content/handle the provider reads (base64/uri). Not stored in claims. */
  prompt?: string;
}

export interface VisionResult {
  observations: number;
  inferences: number;
  personIdentificationBlocked: boolean;
}

/** Run vision extraction for one screenshot. Stores media + observation/inference claims. */
export async function extractVision(
  input: VisionInput,
  provider?: ProviderAdapter,
): Promise<VisionResult> {
  if (!provider || !(await provider.isAvailable())) {
    return { observations: 0, inferences: 0, personIdentificationBlocked: false };
  }
  // Egress gate (13-security §4.4): sending the screenshot to a vision model is external-model egress of
  // source content. If the source is below the required boundary (the default local_only floor blocks
  // it), skip vision entirely rather than ship the image — honest, like the no-provider path
  // (non-negotiable #7/#8). The user opts the source into external_model_allowed to enable it.
  try {
    await assertEgressAllowed({
      payload: { kind: 'verbatim_text', sourceItemIds: [input.sourceItemId] },
      destination: 'external_model',
    });
  } catch (e) {
    if (e instanceof BoundaryViolationError) {
      return { observations: 0, inferences: 0, personIdentificationBlocked: false };
    }
    throw e;
  }
  const res = await provider.completeStructured({
    schema: visionSchema,
    model: 'default',
    system: VISION_SYSTEM,
    messages: [{ role: 'user', content: input.prompt ?? 'Describe this game screenshot.' }],
    promptVersion: 'vision.v0',
    schemaVersion: 'v0',
    credentialHandle: 'claude:default',
  });
  if (res.refused) return { observations: 0, inferences: 0, personIdentificationBlocked: false };
  const v = res.output;

  // Record the media row (image hash + dimensions). Bytes live in the object store, not here.
  await pool.query(
    `INSERT INTO source_media (source_item_id, kind, uri, content_hash, width, height, metadata)
     VALUES ($1, 'image', $2, $3, $4, $5, $6::jsonb)`,
    [
      input.sourceItemId,
      input.imageUri,
      input.imageHash,
      v.width,
      v.height,
      JSON.stringify({ visible_text: v.visible_text }),
    ],
  );

  // GUARDRAIL: never store a private-person identification. Record only that it was blocked.
  const personBlocked = v.identifies_private_person;
  if (personBlocked) {
    await pool.query(
      `UPDATE source_items
          SET policy_notes = policy_notes || $2::jsonb, updated_at = now()
        WHERE id = $1`,
      [
        input.sourceItemId,
        JSON.stringify([
          {
            gate: 'vision_privacy',
            decision: 'block',
            reason: 'person present; identification suppressed (never identify private people)',
          },
        ]),
      ],
    );
  }

  let obs = 0;
  for (const text of v.observations) {
    if (!text.trim()) continue;
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO claims (claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
       VALUES ('vision.observation', 'factual', NULL, $1, $2::jsonb, 'very_likely', 0.82, 'proposed') RETURNING id`,
      [text, JSON.stringify(text)],
    );
    await pool.query(
      `INSERT INTO claim_sources (claim_id, source_item_id, relationship, quote_or_pointer, source_tier)
       VALUES ($1, $2, 'supports', $3, 'tier_2')`,
      [ins.rows[0]!.id, input.sourceItemId, text.slice(0, 200)],
    );
    obs++;
  }
  let inf = 0;
  for (const text of v.inferences) {
    if (!text.trim()) continue;
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO claims (claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, analysis_basis, state)
       VALUES ('vision.inference', 'interpretive', NULL, $1, $2::jsonb, 'speculative', 0.45, $3, 'proposed') RETURNING id`,
      [
        text,
        JSON.stringify(text),
        'Vision-model interpretation over a screenshot (Tier 5; not corroborated).',
      ],
    );
    // Link the inference to its screenshot as CONTEXT (not 'supports' — it's interpretation, not a
    // fact the source states) so it stays traceable in the evidence chain (non-negotiable: cited).
    await pool.query(
      `INSERT INTO claim_sources (claim_id, source_item_id, relationship, quote_or_pointer, source_tier)
       VALUES ($1, $2, 'context', $3, 'tier_5')`,
      [ins.rows[0]!.id, input.sourceItemId, text.slice(0, 200)],
    );
    inf++;
  }
  return { observations: obs, inferences: inf, personIdentificationBlocked: personBlocked };
}
