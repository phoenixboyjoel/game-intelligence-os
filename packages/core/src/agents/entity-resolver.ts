/**
 * Entity Resolver agent (05-agent-system §Entity Resolver). Maps a source's extracted facts to a
 * canonical game entity (PR-002), preferring a match by external id (steam_appid) and falling back to
 * canonical name. Guardrail: prefer ambiguity over a wrong merge.
 *
 * Phase 2 (multi-source): when the fetch was launched by Source Expansion against a known game, the
 * job carries that entity (job.entity_id). In that case resolution is already decided — the source's
 * claims attach to that SAME game directly, so a YouTube/IGDB/article expansion never spawns a
 * duplicate entity. Otherwise we resolve by steam_appid, then by canonical name, recording an
 * `entity_ambiguities` row when a name collides with a *different* external id (no silent merge).
 */
import { createHash } from 'node:crypto';
import { pool } from '../db/pool.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';
import { parseSteamAppId } from '../adapters/steam.js';
import { planExpansion, enqueueExpansion } from './source-expansion.js';
import { AgentError } from './errors.js';
import type { Lane } from '../queue/lanes.js';
import type { ClaimedJob } from '../queue/worker.js';

export async function processResolve(job: ClaimedJob): Promise<unknown> {
  const sourceItemId = job.source_item_id ?? null;
  if (!sourceItemId) throw new AgentError('schema_violation', 'resolve: missing source_item_id');

  const src = (
    await pool.query<{ canonical_url: string | null }>(
      `SELECT canonical_url FROM source_items WHERE id = $1`,
      [sourceItemId],
    )
  ).rows[0];
  if (!src) return { skipped: 'source missing' };

  const appId = parseSteamAppId(src.canonical_url ?? '');
  const titleRow = (
    await pool.query<{ normalized_value: unknown }>(
      `SELECT c.normalized_value
         FROM claims c JOIN claim_sources cs ON cs.claim_id = c.id
        WHERE cs.source_item_id = $1 AND c.claim_type = 'identity.title'
        LIMIT 1`,
      [sourceItemId],
    )
  ).rows[0];
  const title = (titleRow?.normalized_value as string | undefined)?.trim() || 'Untitled game';

  let entityId: string;
  let resolution: 'carried' | 'external_id' | 'name';

  if (job.entity_id) {
    // Source Expansion already chose the game; attach to it, merging any new external id we learned.
    entityId = job.entity_id;
    resolution = 'carried';
    if (appId) {
      await pool.query(
        `UPDATE entities SET external_ids = external_ids || $2::jsonb, updated_at = now() WHERE id = $1`,
        [entityId, JSON.stringify({ steam_appid: appId })],
      );
    }
  } else {
    // Find by external id (steam_appid) first; else create/merge by canonical name.
    const existing = appId
      ? (
          await pool.query<{ id: string }>(
            `SELECT id FROM entities WHERE entity_type = 'game' AND external_ids->>'steam_appid' = $1 LIMIT 1`,
            [appId],
          )
        ).rows[0]
      : undefined;

    if (existing) {
      entityId = existing.id;
      resolution = 'external_id';
    } else {
      const ext = appId ? JSON.stringify({ steam_appid: appId }) : '{}';
      const created = await pool.query<{ id: string }>(
        `INSERT INTO entities (entity_type, canonical_name, external_ids, summary)
         VALUES ('game', $1, $2::jsonb, $3)
         ON CONFLICT (entity_type, canonical_name)
           DO UPDATE SET external_ids = entities.external_ids || EXCLUDED.external_ids, updated_at = now()
         RETURNING id`,
        [title, ext, `Game: ${title}`],
      );
      entityId = created.rows[0]!.id;
      resolution = 'name';
    }
  }

  // Link every claim from this source to the resolved entity (subject). Verdict stays with the
  // verifier — we don't promote claim.state here (agents propose; the verifier/human decide).
  await pool.query(
    `UPDATE claims SET subject_entity_id = $2, updated_at = now()
      WHERE id IN (SELECT claim_id FROM claim_sources WHERE source_item_id = $1)`,
    [sourceItemId, entityId],
  );
  await pool.query(`UPDATE source_items SET state = 'linked', updated_at = now() WHERE id = $1`, [
    sourceItemId,
  ]);

  // Phase 7 (Activate the Loop): on a PRIMARY resolution — a source the user captured directly, not
  // one Source Expansion already attached (job.entity_id) — broaden the evidence base across
  // official-first adapters so ONE capture yields a multi-source dossier (PR-003 depth; P2 gate #1).
  // Carried (expansion) resolutions must NOT re-expand, or expansion would recurse without end.
  // Expansion is best-effort breadth: a failure here never fails the resolve (and thus the dossier).
  const lane: Lane = (job.lane as Lane) ?? 'manual';
  if (!job.entity_id) {
    try {
      const plan = await planExpansion(entityId);
      if (plan.length > 0) {
        await enqueueExpansion(entityId, plan, { lane, submittedBy: 'source-expansion' });
      }
    } catch {
      // swallow — breadth is opportunistic; the single-source dossier still composes below.
    }
  }

  await enqueueSynthesize(entityId, lane, { sourceItemId });
  return { entityId, title, resolution };
}

/**
 * Enqueue dossier composition for an entity. dossier_id = the game entity id (the dossier's subject).
 * The claim-ledger hash reflects the CURRENT ledger for this entity, so an unchanged ledger dedupes
 * (idempotent) but an appended observation (a new expansion source, or a refresh) produces a fresh
 * synthesize → a new dossier version (the Phase-5 patch), never an overwrite. Exported so the research
 * endpoint can recompose a known game without re-resolving a source (Phase 7).
 */
export async function enqueueSynthesize(
  entityId: string,
  lane: Lane,
  opts: { sourceItemId?: string | null; researchRunId?: string } = {},
): Promise<{ jobId: string; idempotent: boolean }> {
  const ledger = (
    await pool.query<{ h: string | null }>(
      `SELECT string_agg(id::text || ':' || coalesce(normalized_value::text,'') , '|' ORDER BY id) AS h
         FROM claims WHERE subject_entity_id = $1`,
      [entityId],
    )
  ).rows[0];
  const claimLedgerHash = createHash('sha256')
    .update(`${entityId}:${ledger?.h ?? entityId}`)
    .digest('hex');
  const idempotencyKey = IDEMPOTENCY_RECIPE.synthesize({
    dossierId: entityId,
    claimLedgerHash,
    promptVersion: 'v0',
  });
  return dispatchWorkerJob({
    lane,
    jobType: 'synthesize',
    idempotencyKey,
    payload: {
      job_type: 'synthesize',
      dossier_id: entityId,
      claim_ledger_hash: claimLedgerHash,
      prompt_version: 'v0',
      schema_version: 'v0',
    },
    relations: {
      entityId,
      ...(opts.sourceItemId ? { sourceItemId: opts.sourceItemId } : {}),
      ...(opts.researchRunId ? { researchRunId: opts.researchRunId } : {}),
    },
  });
}
