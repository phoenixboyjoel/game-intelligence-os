/**
 * Extractor agent (05-agent-system §Extractor). Deterministic extraction (no LLM): turns a fetched
 * source's snapshot into FACTUAL claims in the claim ledger, routed by platform to the matching
 * adapter parser. Each claim carries the adapter's per-fact source tier (Steam=tier_1, IGDB/YouTube/
 * X=tier_2, web=tier_3/4) and freshness window (volatile metrics get stale_after), links to the
 * source via claim_sources, then enqueues entity resolution.
 *
 * Phase 2: multi-adapter. When the fetch was launched by Source Expansion against a known game, the
 * job carries that entity (worker_jobs.entity_id) which flows on to resolve so the new source's
 * claims attach to the SAME game (no ambiguous re-resolution).
 *
 * Guardrail (spec): observations vs. inferences are separated — this agent only emits facts the
 * source literally states; interpretation (player fantasy, lessons) is the Composer's job, labeled.
 */
import { pool } from '../db/pool.js';
import { getObject } from '../storage/object-store.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';
import { computeStaleAfter, type AdapterFact } from '../adapters/adapter-base.js';
import { extractSteamFacts, parseSteamAppId, type SteamAppData } from '../adapters/steam.js';
import { parseIgdb } from '../adapters/igdb.js';
import { parseYouTube } from '../adapters/youtube.js';
import { parseXTwitter } from '../adapters/x-twitter.js';
import { parseWebArticle } from '../adapters/web-article.js';
import { parseDocumentFile } from '../adapters/document-file.js';
import { extractVision } from './vision.js';
import { AgentError } from './errors.js';
import type { Lane } from '../queue/lanes.js';
import type { ClaimedJob, WorkerOptions } from '../queue/worker.js';

/** Midpoint score for each label band (§2 confidence_bands). NA is unscored. */
const SCORE: Record<string, number> = {
  confirmed: 0.95,
  very_likely: 0.82,
  likely: 0.67,
  speculative: 0.45,
  unsupported: 0.15,
  contradicted: 0,
};

/** Route a fetched snapshot to its adapter parser → candidate facts (deterministic). */
function factsForSource(
  platform: string | null,
  sourceType: string,
  snapshotText: string,
  canonicalUrl: string,
): AdapterFact[] {
  switch (platform) {
    case 'steam': {
      let parsed: Record<string, { data?: SteamAppData }>;
      try {
        parsed = JSON.parse(snapshotText);
      } catch {
        throw new AgentError('parser_error', 'extract: steam snapshot is not valid JSON');
      }
      const data = Object.values(parsed)[0]?.data;
      // Steam public store = Tier 1; identity facts are immutable (no routine expiry).
      return data
        ? extractSteamFacts(data).map((f) => ({
            ...f,
            sourceTier: 'tier_1' as const,
            staleAfterDays: null,
          }))
        : [];
    }
    case 'igdb':
      return parseIgdb(snapshotText);
    case 'youtube':
      return parseYouTube(snapshotText);
    case 'x':
      return parseXTwitter(snapshotText);
    case 'web':
    case 'itch':
      return parseWebArticle(snapshotText, canonicalUrl);
    default:
      if (sourceType === 'document') return parseDocumentFile(snapshotText);
      return [];
  }
}

export async function processExtract(job: ClaimedJob, opts: WorkerOptions = {}): Promise<unknown> {
  const sourceItemId =
    job.source_item_id ?? (job.payload.source_item_id as string | undefined) ?? null;
  if (!sourceItemId) throw new AgentError('schema_violation', 'extract: missing source_item_id');

  const src = (
    await pool.query<{
      platform: string | null;
      source_type: string;
      canonical_url: string | null;
      snapshot_uri: string | null;
      content_hash: string | null;
    }>(
      `SELECT platform, source_type, canonical_url, snapshot_uri, content_hash FROM source_items WHERE id = $1`,
      [sourceItemId],
    )
  ).rows[0];
  if (!src) return { skipped: 'source missing' };

  // Phase 7: a screenshot/image source goes through the VISION path (observations vs inferences,
  // never identifies private people — §7 guardrail) rather than text fact-extraction. No-op without a
  // provider. Best-effort: a vision failure never blocks the source from advancing to resolve below.
  if (src.source_type === 'screenshot' && src.snapshot_uri && opts.provider) {
    try {
      await extractVision(
        {
          sourceItemId,
          imageUri: src.snapshot_uri,
          imageHash: src.content_hash ?? src.snapshot_uri,
        },
        opts.provider,
      );
    } catch {
      // best-effort — fall through so the source still resolves + composes.
    }
  }

  let facts: AdapterFact[] = [];
  if (src.snapshot_uri) {
    let raw: string;
    try {
      raw = (await getObject(src.snapshot_uri)).toString('utf8');
    } catch {
      throw new AgentError('parser_error', 'extract: snapshot unreadable');
    }
    facts = factsForSource(src.platform, src.source_type, raw, src.canonical_url ?? '');
  }

  const now = new Date();
  const claimIds: string[] = [];
  for (const f of facts) {
    // Idempotency / retry-safety: skip a fact identical to one already linked to THIS source (same
    // claim_type + value). A job retry after a partial failure re-runs this loop; without the guard
    // it would duplicate claims. A refresh with CHANGED content has a different value → inserted as a
    // new observation; a DIFFERENT source asserting the same fact is its own row (multi-source breadth
    // is per-source). So this dedups only true repeats, never a genuine new observation.
    const dup = await pool.query<{ id: string }>(
      `SELECT c.id FROM claims c JOIN claim_sources cs ON cs.claim_id = c.id
        WHERE cs.source_item_id = $1 AND c.claim_type = $2 AND c.normalized_value = $3::jsonb LIMIT 1`,
      [sourceItemId, f.claimType, JSON.stringify(f.value)],
    );
    if (dup.rows[0]) {
      claimIds.push(dup.rows[0].id);
      continue;
    }
    const staleAfter = computeStaleAfter(now, f.staleAfterDays);
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO claims (claim_type, claim_class, field_path, claim_text, normalized_value,
                           confidence, confidence_score, state, last_checked_at, stale_after)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'proposed', $8, $9)
       RETURNING id`,
      [
        f.claimType,
        f.claimClass ?? 'factual',
        f.fieldPath,
        f.claimText,
        JSON.stringify(f.value),
        f.confidence,
        SCORE[f.confidence] ?? null,
        now.toISOString(),
        staleAfter ? staleAfter.toISOString() : null,
      ],
    );
    const claimId = ins.rows[0]!.id;
    claimIds.push(claimId);
    await pool.query(
      `INSERT INTO claim_sources (claim_id, source_item_id, relationship, quote_or_pointer, source_tier)
       VALUES ($1, $2, 'supports', $3, $4)`,
      [claimId, sourceItemId, f.quote, f.sourceTier],
    );
  }

  await pool.query(
    `UPDATE source_items SET state = 'extracted', updated_at = now() WHERE id = $1`,
    [sourceItemId],
  );

  // Enqueue entity resolution. A stable external id (steam appid) makes a deterministic fingerprint;
  // otherwise the fingerprint is per-source so each source resolves once. The carried entity (from
  // Source Expansion) flows on the relation column so resolve attaches to the SAME game.
  // The resolve fingerprint is per-SNAPSHOT (includes the raw payload hash) so a refresh that brings
  // changed content re-resolves → links the new observation's claims to the entity → recomposes a new
  // dossier version. The resolver still resolves to the SAME entity (by steam_appid), so this is
  // idempotent in effect — it just no longer dedupes away a genuinely new observation (Phase 5).
  const appId = parseSteamAppId(src.canonical_url ?? '');
  const rawHash = (job.payload.raw_payload_hash as string | undefined) ?? sourceItemId;
  const fingerprint = appId
    ? `steam:${appId}:${rawHash}`
    : `${src.platform ?? src.source_type}:${sourceItemId}:${rawHash}`;
  const idempotencyKey = IDEMPOTENCY_RECIPE.resolve({
    candidateEntityFingerprint: fingerprint,
    entityRegistryVersion: '0.0.0',
  });
  await dispatchWorkerJob({
    lane: (job.lane as Lane) ?? 'manual',
    jobType: 'resolve',
    idempotencyKey,
    payload: {
      job_type: 'resolve',
      candidate_entity_fingerprint: fingerprint,
      entity_registry_version: '0.0.0',
    },
    relations: { sourceItemId, ...(job.entity_id ? { entityId: job.entity_id } : {}) },
  });

  return { facts: facts.length, claimIds };
}
