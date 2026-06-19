/**
 * Refresh Agent (Phase 5 — 05-agent-system §Refresh Agent; roadmap P5-T4/T5/T6; §19.1 Refresh
 * contract). Re-checks STALE mutable claims by re-fetching their source on a DEDICATED low-priority
 * lane (`scheduled_refresh`) so a bulk refresh never preempts a user-pasted link (§19.2 priority
 * lanes). A refresh NEVER overwrites approved truth and NEVER erases old evidence — it re-runs the
 * pipeline with a forced new snapshot, producing a NEW observation + a NEW dossier version (a patch
 * a human approves). The prior approved version stays canonical until that approval.
 */
import { pool } from '../db/pool.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';

export interface StaleClaim {
  claimId: string;
  entityId: string | null;
  sourceItemId: string | null;
  fieldPath: string | null;
  staleAfter: string | null;
}

/** Claims past their freshness window that back approved/supported truth → candidates for a patch. */
export async function findStaleClaims(): Promise<StaleClaim[]> {
  return (
    await pool.query<StaleClaim>(
      `SELECT c.id AS "claimId", c.subject_entity_id AS "entityId",
              (array_agg(cs.source_item_id))[1] AS "sourceItemId",
              c.field_path AS "fieldPath", c.stale_after::text AS "staleAfter"
         FROM claims c
         LEFT JOIN claim_sources cs ON cs.claim_id = c.id
        WHERE c.stale_after IS NOT NULL AND c.stale_after < now()
          AND c.state IN ('approved', 'supported', 'proposed')
        GROUP BY c.id`,
    )
  ).rows;
}

export interface RefreshScheduleResult {
  staleClaims: number;
  enqueued: number;
}

/**
 * Re-fetch the source(s) backing ONE claim on the dedicated `scheduled_refresh` lane (the §3.6
 * `refresh` claim-review action). Like {@link scheduleStaleRefreshes} it forces a NEW snapshot (via
 * `seq`) so the result is a new observation + a new dossier version — never an overwrite of approved
 * truth. Returns how many refresh fetches were enqueued (0 if the claim has no re-fetchable source).
 */
export async function refreshClaim(claimId: string, seq: string): Promise<{ enqueued: number }> {
  const rows = (
    await pool.query<{
      source_item_id: string;
      entity_id: string | null;
      adapter_name: string | null;
      canonical_url: string | null;
      privacy_mode: string;
    }>(
      `SELECT cs.source_item_id, c.subject_entity_id AS entity_id,
              s.adapter_name, s.canonical_url, s.privacy_mode
         FROM claim_sources cs
         JOIN claims c ON c.id = cs.claim_id
         JOIN source_items s ON s.id = cs.source_item_id
        WHERE cs.claim_id = $1`,
      [claimId],
    )
  ).rows;

  let enqueued = 0;
  const seenSources = new Set<string>();
  for (const r of rows) {
    if (seenSources.has(r.source_item_id)) continue;
    seenSources.add(r.source_item_id);
    if (!r.adapter_name || !r.canonical_url) continue; // a note / unfetchable source can't refresh
    const dispatched = await dispatchWorkerJob({
      lane: 'scheduled_refresh',
      jobType: 'fetch',
      idempotencyKey: IDEMPOTENCY_RECIPE.fetch({
        adapterName: r.adapter_name,
        adapterVersion: '0.0.0',
        canonicalUrlOrFileHash: r.canonical_url,
        privacyMode: r.privacy_mode,
        snapshotSeq: seq, // forces a NEW snapshot → a new observation (never overwrites)
      }),
      payload: {
        job_type: 'fetch',
        adapter: r.adapter_name,
        adapter_version: '0.0.0',
        source_item_id: r.source_item_id,
        canonical_url: r.canonical_url,
        force_new_snapshot: true,
        data_boundary: r.privacy_mode,
      },
      relations: {
        sourceItemId: r.source_item_id,
        ...(r.entity_id ? { entityId: r.entity_id } : {}),
      },
    });
    if (!dispatched.idempotent) enqueued++;
  }
  return { enqueued };
}

/**
 * Scan for stale claims and enqueue a refresh fetch per distinct stale source on the dedicated
 * `scheduled_refresh` lane (never the manual lane). `seq` makes the forced-new-snapshot idempotency
 * key unique so the refresh is a fresh job (not deduped against the original fetch). Caller passes a
 * monotonic seq (e.g. a run id) — we avoid Date.now() so the function stays deterministic in tests.
 */
export async function scheduleStaleRefreshes(seq: string): Promise<RefreshScheduleResult> {
  const stale = await findStaleClaims();
  // Distinct sources to re-fetch (one refresh job per source, carrying its entity).
  const sources = new Map<string, { entityId: string | null }>();
  for (const s of stale) {
    if (s.sourceItemId) sources.set(s.sourceItemId, { entityId: s.entityId });
  }

  let enqueued = 0;
  for (const [sourceItemId, { entityId }] of sources) {
    const src = (
      await pool.query<{
        adapter_name: string | null;
        canonical_url: string | null;
        privacy_mode: string;
      }>(`SELECT adapter_name, canonical_url, privacy_mode FROM source_items WHERE id = $1`, [
        sourceItemId,
      ])
    ).rows[0];
    if (!src?.adapter_name || !src.canonical_url) continue;

    const dispatched = await dispatchWorkerJob({
      lane: 'scheduled_refresh', // §19.2: dedicated lane — never blocks the manual lane
      jobType: 'fetch',
      idempotencyKey: IDEMPOTENCY_RECIPE.fetch({
        adapterName: src.adapter_name,
        adapterVersion: '0.0.0',
        canonicalUrlOrFileHash: src.canonical_url,
        privacyMode: src.privacy_mode,
        snapshotSeq: seq, // forces a NEW snapshot → a new observation (never overwrites)
      }),
      payload: {
        job_type: 'fetch',
        adapter: src.adapter_name,
        adapter_version: '0.0.0',
        source_item_id: sourceItemId,
        canonical_url: src.canonical_url,
        force_new_snapshot: true,
        data_boundary: src.privacy_mode,
      },
      relations: { sourceItemId, ...(entityId ? { entityId } : {}) },
    });
    if (!dispatched.idempotent) enqueued++;
  }
  return { staleClaims: stale.length, enqueued };
}
