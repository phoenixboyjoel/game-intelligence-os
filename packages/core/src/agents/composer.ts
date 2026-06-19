/**
 * Dossier Composer agent (05-agent-system §Dossier Composer; 06-dossier-spec). Assembles a
 * field-complete, source-cited dossier from the claim ledger:
 *   - FACT cells are filled from claims (with claim_ids + source_ids + the claim's confidence);
 *   - unknown fields become NA cells WITH a reason code (a blank is a defect — PR-003);
 *   - INTERPRETATION cells (player fantasy, lessons, differentiator…) are optionally enriched by the
 *     provider (Tier-5 model inference → 'speculative', labeled with analysis_basis); absent a
 *     provider they stay NA. So the dossier is correct + complete even with NO LLM.
 *
 * Phase 2 (multi-source): a field may now be backed by claims from SEVERAL sources/tiers. For each
 * field the composer aggregates the claim group — picks the strongest (best tier, then confidence) as
 * the cell value, cites EVERY backing source, carries the most-conservative freshness window, and
 * when two sources disagree on a value it records an open `claim_contradictions` edge and labels the
 * cell 'contradicted' (the Verifier then routes it to the contradiction view and blocks approval).
 * The evidence table lists every sourced claim — including ledger-only attention signals — so the
 * dossier shows its breadth of tiers (EXIT GATE P2 #1/#3).
 */
import { z } from 'zod';
import {
  dossier,
  type ConfidenceLabel,
  type DossierClaimType,
  type DossierNaReasonCode,
  type FieldCell,
} from '@gios/shared';
import { pool } from '../db/pool.js';
import { completeWithFallback, listAdapters } from '../providers/registry.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';
import { AgentError } from './errors.js';
import type { Lane } from '../queue/lanes.js';
import type { ClaimedJob, WorkerOptions } from '../queue/worker.js';

interface RawClaim {
  claimId: string;
  fieldPath: string | null;
  value: unknown;
  confidence: ConfidenceLabel;
  score: number | null;
  sourceId: string | null;
  tierDb: string; // 'tier_1'..
  staleAfter: string | null;
  lastCheckedAt: string | null;
}

/** Aggregated cell across all claims that back one field_path (Phase-2 multi-source). */
interface AggCell {
  value: unknown;
  confidence: ConfidenceLabel;
  score: number | null;
  sourceIds: string[];
  claimIds: string[];
  staleAfter: string | null;
  lastCheckedAt: string | null;
  contradicted: boolean;
}

const TIER_RANK: Record<string, number> = {
  tier_0: 0,
  tier_1: 1,
  tier_2: 2,
  tier_3: 3,
  tier_4: 4,
  tier_5: 5,
};
const CONF_RANK: Record<string, number> = {
  confirmed: 6,
  very_likely: 5,
  likely: 4,
  speculative: 3,
  unsupported: 2,
  contradicted: 1,
  NA: 0,
};
const tierRank = (t: string): number => TIER_RANK[t] ?? 9;
const confRank = (c: string): number => CONF_RANK[c] ?? 0;
const tierKey = (tierDb: string): string => (tierDb || 'tier_1').replace('_', ''); // 'tier_2' → 'tier2'

/** Normalize a claim value for contradiction comparison (order-insensitive for arrays). */
function normValue(v: unknown): string {
  if (Array.isArray(v))
    return JSON.stringify([...v.map((x) => String(x).trim().toLowerCase())].sort());
  if (v == null) return '';
  return String(v).trim().toLowerCase();
}

/** Interpretation bundle the provider (mock/Claude) returns. Tier-5 inference, labeled downstream. */
const enrichmentSchema = z.object({
  player_fantasy: z.string(),
  emotional_promise: z.string(),
  steal_structurally: z.string(),
  avoid: z.string(),
  prototype: z.string(),
  differentiator: z.string(),
  opportunity: z.string(),
});
type Enrichment = z.infer<typeof enrichmentSchema>;

const COMPOSER_SYSTEM =
  'You are the Dossier Composer. Use only the provided facts. Produce LABELED interpretations only; ' +
  'never invent facts. Each field is a short, blunt, non-marketing interpretation.';

export async function processCompose(job: ClaimedJob, opts: WorkerOptions): Promise<unknown> {
  const gameId = (job.payload.dossier_id as string | undefined) ?? null;
  if (!gameId) throw new AgentError('schema_violation', 'synthesize: missing dossier_id (game id)');

  // FACT cells are backed by FACTUAL claims ONLY (non-negotiable #3: facts and interpretations live in
  // distinct lanes). The interpretation lane is filled by the provider enrichment below — NOT by
  // reading interpretive claims into the fact aggregation, which would let a Tier-5 interpretation
  // (e.g. a Design-Analyst lesson with a colliding field_path) poison or spuriously contradict a
  // verified store fact. So the read is scoped to claim_class='factual'.
  const rows = (
    await pool.query<{
      id: string;
      field_path: string | null;
      normalized_value: unknown;
      confidence: string;
      score: string | null;
      source_id: string | null;
      source_tier: string | null;
      stale_after: string | null;
      last_checked_at: string | null;
    }>(
      `SELECT c.id, c.field_path, c.normalized_value, c.confidence,
              c.confidence_score::text AS score,
              c.stale_after::text  AS stale_after,
              c.last_checked_at::text AS last_checked_at,
              (array_agg(cs.source_item_id))[1]      AS source_id,
              (array_agg(cs.source_tier::text))[1]   AS source_tier
         FROM claims c
         LEFT JOIN claim_sources cs ON cs.claim_id = c.id
        WHERE c.subject_entity_id = $1 AND c.claim_class = 'factual'
          AND c.state <> 'rejected'
        GROUP BY c.id`,
      [gameId],
    )
  ).rows;

  const claims: RawClaim[] = rows.map((r) => ({
    claimId: r.id,
    fieldPath: r.field_path,
    value: r.normalized_value,
    confidence: r.confidence as ConfidenceLabel,
    score: r.score != null ? Number(r.score) : null,
    sourceId: r.source_id,
    tierDb: r.source_tier ?? 'tier_1',
    staleAfter: r.stale_after,
    lastCheckedAt: r.last_checked_at,
  }));

  // ---- aggregate claims per field_path (multi-source) -------------------------
  const groups = new Map<string, RawClaim[]>();
  for (const c of claims) {
    if (!c.fieldPath) continue;
    const g = groups.get(c.fieldPath);
    if (g) g.push(c);
    else groups.set(c.fieldPath, [c]);
  }

  const byPath = new Map<string, AggCell>();
  for (const [path, group] of groups) {
    // Strongest first: best (lowest) tier, then highest confidence.
    const sorted = [...group].sort(
      (a, b) =>
        tierRank(a.tierDb) - tierRank(b.tierDb) || confRank(b.confidence) - confRank(a.confidence),
    );
    const best = sorted[0]!;
    // Contradiction: two sources assert DIFFERENT scalar values for the same single-valued fact
    // (e.g. release_date "Sep 2, 2024" vs "2023"). Array/list fields (tags, platforms, developers)
    // are unioned, not contradicted — a source listing fewer tags isn't a conflict. (Fuzzy value
    // matching — date formats, name variants — is a later refinement; see decisions-log.)
    const scalars = group.filter((c) => c.value != null && !Array.isArray(c.value));
    const distinct = new Map<string, RawClaim>();
    for (const c of scalars)
      if (!distinct.has(normValue(c.value))) distinct.set(normValue(c.value), c);
    const contradicted = distinct.size > 1;
    if (contradicted) await recordContradictions([...distinct.values()]);

    const sourceIds = [...new Set(group.map((c) => c.sourceId).filter(Boolean) as string[])];
    // Order claim_ids strongest-first (same sort as `best`) so claim_ids[0] is the claim whose VALUE
    // the cell shows — the UI's per-claim review action targets [0], so they must be the same claim.
    const claimIds = sorted.map((c) => c.claimId);
    // Most conservative (soonest) freshness window across the group.
    const staleAfters = group.map((c) => c.staleAfter).filter(Boolean) as string[];
    const staleAfter = staleAfters.length ? staleAfters.sort()[0]! : null;
    const lastCheckeds = group.map((c) => c.lastCheckedAt).filter(Boolean) as string[];
    const lastCheckedAt = lastCheckeds.length ? lastCheckeds.sort().reverse()[0]! : null;

    byPath.set(path, {
      value: best.value,
      confidence: contradicted ? 'contradicted' : best.confidence,
      score: best.score,
      sourceIds,
      claimIds,
      staleAfter,
      lastCheckedAt,
      contradicted,
    });
  }

  // Optional interpretation enrichment (provider). Failure/absence/egress-block ⇒ interpretive cells
  // stay NA. The enrichment sends the extracted fact VALUES to an external model, so it MUST pass the
  // data-boundary gate first: collect every source whose content backs those facts, declare the egress
  // (verbatim_text → external model), and route through completeWithFallback, which asserts the boundary
  // BEFORE any provider sees the content. A source the user kept private (the default local_only floor)
  // blocks egress → enrichment is skipped → cells stay honest NA (non-negotiable #7/#8). Going through
  // completeWithFallback also makes provider fallover live (Claude-first → next on refusal/error; M12).
  let enrich: Enrichment | null = null;
  const chain = opts.providerChain ?? (opts.provider ? [opts.provider] : listAdapters());
  if (chain.length > 0) {
    const egressSourceIds = (
      await pool.query<{ source_item_id: string }>(
        `SELECT DISTINCT cs.source_item_id
           FROM claims c JOIN claim_sources cs ON cs.claim_id = c.id
          WHERE c.subject_entity_id = $1 AND c.claim_class = 'factual'
            AND c.field_path IS NOT NULL AND cs.source_item_id IS NOT NULL`,
        [gameId],
      )
    ).rows.map((r) => r.source_item_id);
    const facts = [...byPath.entries()]
      .map(([p, c]) => `${p}: ${JSON.stringify(c.value)}`)
      .join('\n');
    try {
      const { result } = await completeWithFallback(
        {
          schema: enrichmentSchema,
          model: 'default',
          system: COMPOSER_SYSTEM,
          messages: [
            { role: 'user', content: `Facts:\n${facts}\n\nReturn labeled interpretations.` },
          ],
          promptVersion: 'composer.v0',
          schemaVersion: 'v0',
          credentialHandle: 'claude:default',
          egress: { kind: 'verbatim_text', sourceItemIds: egressSourceIds },
        },
        { adapters: chain },
      );
      enrich = result.refused ? null : result.output;
    } catch {
      // No available provider, all refused/errored, OR egress blocked by the data boundary — in every
      // case enrichment is best-effort and the interpretive cells stay NA. (Honest by design.)
      enrich = null;
    }
  }

  // ---- cell builders ---------------------------------------------------------
  const factOrNa = (path: string, naReason: DossierNaReasonCode): FieldCell => {
    const c = byPath.get(path);
    if (c) {
      return {
        value: c.value,
        claim_type: 'fact',
        confidence: c.confidence,
        confidence_score: c.score ?? undefined,
        source_ids: c.sourceIds,
        claim_ids: c.claimIds,
        ...(c.lastCheckedAt ? { last_checked_at: new Date(c.lastCheckedAt).toISOString() } : {}),
        ...(c.staleAfter ? { stale_after: new Date(c.staleAfter).toISOString() } : {}),
        verifier_status: 'unverified',
      };
    }
    return na('fact', naReason);
  };
  const na = (claimType: DossierClaimType, naReason: DossierNaReasonCode): FieldCell => ({
    value: null,
    claim_type: claimType,
    confidence: 'NA',
    na_reason: naReason,
    source_ids: [],
    claim_ids: [],
    verifier_status: 'unverified',
  });
  const interp = (text: string | undefined, naReason: DossierNaReasonCode): FieldCell => {
    if (text && text.trim()) {
      return {
        value: text,
        claim_type: 'interpretation',
        confidence: 'speculative',
        confidence_score: 0.45,
        analysis_basis: 'Model interpretation over the store facts (Tier 5; not corroborated).',
        source_ids: [],
        claim_ids: [],
        verifier_status: 'unverified',
      };
    }
    return na('interpretation', naReason);
  };

  const built = {
    game_id: gameId,
    version: 1,
    status: 'draft' as const,
    sections: {
      identity: {
        title: factOrNa('identity.title', 'NA_UNKNOWN'),
        developer: factOrNa('identity.developer', 'NA_DEVELOPER_UNKNOWN'),
        publisher: factOrNa('identity.publisher', 'NA_PUBLISHER_UNKNOWN'),
        release_date: factOrNa('identity.release_date', 'NA_DATE_UNKNOWN'),
        platforms: factOrNa('identity.platforms', 'NA_PLATFORM_UNKNOWN'),
        engine: na('fact', 'NA_ENGINE_UNKNOWN'), // never infer engine from a store page (§22 rule)
        store_links: factOrNa('identity.store_links', 'NA_STORE_LINK_UNKNOWN'),
      },
      truth: { one_sentence: factOrNa('truth.one_sentence', 'NA_UNKNOWN') },
      classification: {
        primary_genre: factOrNa('classification.primary_genre', 'NA_GENRE_UNCLEAR'),
        camera: na('fact', 'NA_CAMERA_UNKNOWN'),
        input_style: na('fact', 'NA_INPUT_UNKNOWN'),
        player_count: na('fact', 'NA_PLAYER_COUNT_UNKNOWN'),
        monetization: factOrNa('classification.monetization', 'NA_MONETIZATION_UNKNOWN'),
        tags: byPath.has('classification.tags')
          ? factOrNa('classification.tags', 'NA_UNKNOWN')
          : undefined,
      },
      player_fantasy: {
        fantasy: interp(enrich?.player_fantasy, 'NA_NO_EVIDENCE'),
        emotional_promise: interp(enrich?.emotional_promise, 'NA_NO_EVIDENCE'),
      },
      core_loops: {
        loop_5_second: na('interpretation', 'NA_NO_EVIDENCE'),
        loop_30_second: na('interpretation', 'NA_NO_EVIDENCE'),
        loop_5_minute: na('interpretation', 'NA_NO_EVIDENCE'),
        loop_long_term: na('interpretation', 'NA_NO_EVIDENCE'),
      },
      mechanics: [],
      progression: {
        character: na('fact', 'NA_NO_EVIDENCE'),
        world: na('fact', 'NA_NO_EVIDENCE'),
        economy: na('fact', 'NA_ECONOMY_UNKNOWN'),
        retention_hooks: na('interpretation', 'NA_NO_EVIDENCE'),
      },
      controls: {
        movement: na('fact', 'NA_MOVEMENT_UNKNOWN'),
        camera: na('fact', 'NA_CAMERA_UNKNOWN'),
        feedback: na('interpretation', 'NA_NO_EVIDENCE'),
      },
      art: {
        visual_style: na('fact', 'NA_VISUAL_UNKNOWN'),
        color_language: na('interpretation', 'NA_NO_EVIDENCE'),
        shape_language: na('interpretation', 'NA_NO_EVIDENCE'),
        asset_complexity: na('interpretation', 'NA_NO_EVIDENCE'),
      },
      audio: {
        music: na('fact', 'NA_AUDIO_UNKNOWN'),
        sound_design: na('fact', 'NA_AUDIO_UNKNOWN'),
      },
      ux: {
        first_60_seconds: na('fact', 'NA_NO_EVIDENCE'),
        tutorial: na('fact', 'NA_TUTORIAL_UNKNOWN'),
        friction: na('interpretation', 'NA_NO_EVIDENCE'),
      },
      market_positioning: {
        audience: na('interpretation', 'NA_NO_EVIDENCE'),
        comparables: na('interpretation', 'NA_NO_EVIDENCE'),
        differentiator: interp(enrich?.differentiator, 'NA_DIFFERENTIATOR_UNKNOWN'),
        demand_signals: na('fact', 'NA_NO_EVIDENCE'),
        saturation_risk: na('interpretation', 'NA_NO_EVIDENCE'),
        opportunity: interp(enrich?.opportunity, 'NA_NO_EVIDENCE'),
      },
      reception: {
        positive_patterns: na('fact', 'NA_NO_EVIDENCE'),
        negative_patterns: na('fact', 'NA_NO_EVIDENCE'),
      },
      studio_context: {
        history: na('fact', 'NA_STUDIO_HISTORY_UNKNOWN'),
        update_cadence: na('fact', 'NA_NO_EVIDENCE'),
      },
      lessons: {
        steal_structurally: interp(enrich?.steal_structurally, 'NA_NO_EVIDENCE'),
        avoid: interp(enrich?.avoid, 'NA_NO_EVIDENCE'),
        prototype: interp(enrich?.prototype, 'NA_NO_EVIDENCE'),
      },
      implementation: {
        godot_notes: na('internal', 'NA_NO_EVIDENCE'),
        unity_notes: na('internal', 'NA_NO_EVIDENCE'),
        roblox_notes: na('internal', 'NA_NO_EVIDENCE'),
        required_art: na('internal', 'NA_NO_EVIDENCE'),
        required_audio: na('internal', 'NA_NO_EVIDENCE'),
        required_systems: na('internal', 'NA_NO_EVIDENCE'),
      },
    },
    // Evidence table: EVERY sourced claim (incl. ledger-only attention signals) → shows tier breadth.
    evidence_table: claims
      .filter((c) => c.sourceId)
      .map((c) => ({
        claim_id: c.claimId,
        source_id: c.sourceId!,
        tier: tierKey(c.tierDb),
        confidence: c.confidence,
        last_checked_at: c.lastCheckedAt
          ? new Date(c.lastCheckedAt).toISOString()
          : new Date().toISOString(),
        verifier_status: 'unverified' as const,
        contradictions: [],
        notes: null,
      })),
    open_questions: [
      {
        question: 'What engine does this game use? (never inferred from a store page)',
        category: 'required_source' as const,
        blocks: ['identity.engine'],
        source_finding_id: null,
      },
      {
        question:
          'Core loops, controls, and game feel need gameplay footage — not on the store page.',
        category: 'playtest' as const,
        blocks: ['core_loops.loop_5_second', 'controls.movement'],
        source_finding_id: null,
      },
    ],
  };

  // Guarantee schema validity (PR-003: schema validation passes). A failure is a programming error.
  let parsed;
  try {
    parsed = dossier.parse(built);
  } catch (e) {
    throw new AgentError(
      'schema_violation',
      `composer produced an invalid dossier: ${String(e).slice(0, 200)}`,
    );
  }

  const versionRow = await pool.query<{ next: number }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS next FROM game_dossiers WHERE game_id = $1`,
    [gameId],
  );
  const version = versionRow.rows[0]?.next ?? 1;
  parsed.version = version;

  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO game_dossiers (game_id, version, status, dossier_json, generated_at)
     VALUES ($1, $2, 'draft', $3::jsonb, now())
     RETURNING id`,
    [gameId, version, JSON.stringify(parsed)],
  );
  const dossierVersionId = inserted.rows[0]!.id;

  // Enqueue the adversarial verifier over this draft.
  await dispatchWorkerJob({
    lane: (job.lane as Lane) ?? 'manual',
    jobType: 'verify',
    idempotencyKey: IDEMPOTENCY_RECIPE.verify({
      dossierVersionId,
      verifierPromptVersion: 'verifier.v0',
    }),
    payload: {
      job_type: 'verify',
      dossier_version_id: dossierVersionId,
      prompt_version: 'verifier.v0',
      schema_version: 'v0',
    },
    relations: {
      entityId: gameId,
      ...(job.source_item_id ? { sourceItemId: job.source_item_id } : {}),
    },
  });

  return {
    dossierVersionId,
    version,
    enriched: enrich != null,
    sources: new Set(claims.map((c) => c.sourceId).filter(Boolean)).size,
  };
}

/** Record open contradiction edges among claims that disagree on a field value (§2.5). */
async function recordContradictions(conflicting: RawClaim[]): Promise<void> {
  for (let i = 0; i < conflicting.length; i++) {
    for (let j = i + 1; j < conflicting.length; j++) {
      const a = conflicting[i]!.claimId;
      const b = conflicting[j]!.claimId;
      await pool.query(
        `INSERT INTO claim_contradictions (claim_id, contradicts_claim_id, status)
         VALUES ($1, $2, 'open') ON CONFLICT (claim_id, contradicts_claim_id) DO NOTHING`,
        [a, b],
      );
    }
  }
}
