/**
 * Design Analyst + Market Analyst (draft) agents (Phase 2 — 05-agent-system §Design Analyst /
 * §Market Analyst; roadmap P2-T10/T11). Both run behind the provider seam (PR-008) and write LABELED,
 * non-canonical claims into the ledger (agents propose; humans approve):
 *   - Design Analyst → INTERPRETIVE claims (design lessons over store/video/screenshot evidence),
 *     each carrying analysis_basis + 'speculative' confidence; it states when analysis is inferred.
 *   - Market Analyst (draft) → PREDICTIVE claims (market-signal hypotheses). **No invented
 *     sales/revenue** — hypotheses are labeled, Tier-5, low confidence; the full radar lands in P5.
 *
 * Absent a provider (no key) both no-op cleanly — the dossier is still correct without them.
 */
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { AgentError } from './errors.js';
import type { ProviderAdapter } from '../providers/provider-adapter.js';

const designSchema = z.object({
  lessons: z
    .array(
      z.object({
        field_path: z.string(),
        text: z.string(),
        inferred: z.boolean(),
      }),
    )
    .max(12),
});

const marketSchema = z.object({
  hypotheses: z
    .array(
      z.object({
        signal_class: z.enum(['risk', 'opportunity', 'comparable', 'attention']),
        text: z.string(),
      }),
    )
    .max(12),
});

const DESIGN_SYSTEM =
  'You are the Design Analyst. From the provided facts, produce blunt, structural DESIGN LESSONS for a ' +
  'small studio. Never invent facts; mark each lesson inferred=true when it is your interpretation.';
const MARKET_SYSTEM =
  'You are the Market Analyst (draft mode). Emit market-signal HYPOTHESES only. NEVER invent sales or ' +
  'revenue numbers. Each item is a labeled hypothesis, not a fact.';

async function entityFacts(entityId: string): Promise<string> {
  const rows = (
    await pool.query<{ field_path: string | null; normalized_value: unknown }>(
      `SELECT field_path, normalized_value FROM claims
        WHERE subject_entity_id = $1 AND claim_class = 'factual' AND field_path IS NOT NULL`,
      [entityId],
    )
  ).rows;
  return rows.map((r) => `${r.field_path}: ${JSON.stringify(r.normalized_value)}`).join('\n');
}

/** Design Analyst: write labeled interpretive design-lesson claims. Returns the count written. */
export async function runDesignAnalyst(
  entityId: string,
  provider?: ProviderAdapter,
): Promise<number> {
  if (!provider || !(await provider.isAvailable())) return 0;
  const facts = await entityFacts(entityId);
  let out;
  try {
    out = await provider.completeStructured({
      schema: designSchema,
      model: 'default',
      system: DESIGN_SYSTEM,
      messages: [{ role: 'user', content: `Facts:\n${facts}\n\nReturn design lessons.` }],
      promptVersion: 'design-analyst.v0',
      schemaVersion: 'v0',
      credentialHandle: 'claude:default',
    });
  } catch {
    return 0;
  }
  if (out.refused) return 0;
  let n = 0;
  for (const l of out.output.lessons) {
    if (!l.text.trim()) continue;
    await pool.query(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text,
                           normalized_value, confidence, confidence_score, analysis_basis, state)
       VALUES ($1, $2, 'interpretive', $3, $4, $5::jsonb, 'speculative', 0.45, $6, 'proposed')`,
      [
        entityId,
        `design.${l.field_path}`,
        l.field_path,
        l.text,
        JSON.stringify(l.text),
        l.inferred
          ? 'Design Analyst interpretation (inferred from evidence; Tier 5).'
          : 'Design Analyst reading of stated evidence (Tier 5).',
      ],
    );
    n++;
  }
  return n;
}

/** Market Analyst (draft): write labeled predictive hypotheses. No invented sales. Returns count. */
export async function runMarketAnalystDraft(
  entityId: string,
  provider?: ProviderAdapter,
): Promise<number> {
  if (!provider || !(await provider.isAvailable())) return 0;
  const facts = await entityFacts(entityId);
  let out;
  try {
    out = await provider.completeStructured({
      schema: marketSchema,
      model: 'default',
      system: MARKET_SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Facts:\n${facts}\n\nReturn market hypotheses (no sales numbers).`,
        },
      ],
      promptVersion: 'market-analyst-draft.v0',
      schemaVersion: 'v0',
      credentialHandle: 'claude:default',
    });
  } catch {
    return 0;
  }
  if (out.refused) return 0;
  let n = 0;
  for (const h of out.output.hypotheses) {
    if (!h.text.trim()) continue;
    // Guardrail: reject any hypothesis that asserts a concrete sales/revenue figure.
    if (/\$\s?\d|\b\d[\d,]*\s*(?:sales|units|copies|revenue)\b/i.test(h.text)) {
      throw new AgentError(
        'schema_violation',
        'Market Analyst draft must not assert sales/revenue figures',
      );
    }
    await pool.query(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text,
                           normalized_value, confidence, confidence_score, analysis_basis, state)
       VALUES ($1, $2, 'predictive', NULL, $3, $4::jsonb, 'speculative', 0.4, $5, 'proposed')`,
      [
        entityId,
        `market.${h.signal_class}`,
        h.text,
        JSON.stringify(h.text),
        'Market Analyst draft hypothesis (Tier 5; not corroborated; no sales data).',
      ],
    );
    n++;
  }
  return n;
}
