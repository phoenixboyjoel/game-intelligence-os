/**
 * Source Expansion agent (Phase 2 — 05-agent-system §Source Expansion; roadmap P2-T9). Given a
 * resolved game entity, it broadens the evidence base across MULTIPLE adapters feeding the SAME
 * pipeline: it creates a `source_item` per additional source and enqueues a `fetch` job that carries
 * the target entity (worker_jobs.entity_id) so the new source's claims attach to that game — no
 * second pipeline, no ambiguous re-resolution.
 *
 * Guardrails (§3.6 / roadmap): OFFICIAL-FIRST ordering (lower tier number fetched first); respects
 * per-provider cooldowns via a staggered not_before; new sources land in the ledger as source_items
 * (PR-001) before any fetch. A dossier can then cite ≥3 distinct source tiers (EXIT GATE P2 #1).
 */
import { createHash } from 'node:crypto';
import { pool } from '../db/pool.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';
import type { Lane } from '../queue/lanes.js';

/** One additional source the expansion will fetch for the game. */
export interface ExpansionSource {
  /** Adapter key (youtube | x_twitter | igdb | web_article | document_file | steam_store). */
  adapter: string;
  /** Canonical URL / query (e.g. an article URL, a YouTube watch URL, or `igdb://game?name=…`). */
  canonicalUrl: string;
  /** Coarse platform label (source_items.platform). */
  platform: string;
  /** Conservative tier guess for ordering + the source card (DB casing 'tier_1'…). */
  sourceTier: string;
  sourceType?: string;
}

const TIER_ORDER: Record<string, number> = {
  tier_0: 0,
  tier_1: 1,
  tier_2: 2,
  tier_3: 3,
  tier_4: 4,
  tier_5: 5,
};

export interface ExpansionResult {
  entityId: string;
  enqueued: Array<{ sourceItemId: string; adapter: string; jobId: string; idempotent: boolean }>;
}

/**
 * Create source_items + fetch jobs for additional sources of a game, official-first. Each fetch
 * carries `entityId` so the pipeline attaches the new claims to this game and recomposes the dossier.
 */
export async function enqueueExpansion(
  entityId: string,
  sources: ExpansionSource[],
  opts: { lane?: Lane; submittedBy?: string } = {},
): Promise<ExpansionResult> {
  const lane: Lane = opts.lane ?? 'manual';
  const submittedBy = opts.submittedBy ?? 'source-expansion';
  // Official-first: fetch the most authoritative tiers before community/derived ones (§3.6).
  const ordered = [...sources].sort(
    (a, b) => (TIER_ORDER[a.sourceTier] ?? 9) - (TIER_ORDER[b.sourceTier] ?? 9),
  );

  const enqueued: ExpansionResult['enqueued'] = [];
  // Per-PROVIDER cooldown: stagger only repeated fetches against the SAME adapter (distinct providers
  // can run immediately). The Nth same-adapter fetch is deferred N cooldown windows.
  const perAdapterCount = new Map<string, number>();
  for (const s of ordered) {
    const sourceType = s.sourceType ?? 'url';
    // Per-source idempotency so re-running expansion does not duplicate source rows.
    const idem = createHash('sha256')
      .update(`expand:${entityId}:${s.adapter}:${s.canonicalUrl}`)
      .digest('hex');
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO source_items
         (source_type, canonical_url, original_url, platform, adapter_name, source_tier, state,
          privacy_mode, submitted_by, idempotency_key)
       VALUES ($1, $2, $2, $3, $4, $5, 'queued', 'metadata_only', $6, $7)
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [sourceType, s.canonicalUrl, s.platform, s.adapter, s.sourceTier, submittedBy, idem],
    );
    let sourceItemId = inserted.rows[0]?.id;
    if (!sourceItemId) {
      // Existing source for this expansion target — reuse it (no duplicate, §19.2 idempotency).
      const existing = await pool.query<{ id: string }>(
        `SELECT id FROM source_items WHERE idempotency_key = $1`,
        [idem],
      );
      sourceItemId = existing.rows[0]?.id;
      if (!sourceItemId) continue;
    }

    // Per-provider cooldown so a burst against ONE endpoint doesn't hammer it; distinct providers
    // run immediately (no cross-provider deferral).
    const seen = perAdapterCount.get(s.adapter) ?? 0;
    const notBefore = seen > 0 ? new Date(Date.now() + seen * 500) : undefined;
    perAdapterCount.set(s.adapter, seen + 1);

    const dispatched = await dispatchWorkerJob({
      lane,
      jobType: 'fetch',
      idempotencyKey: IDEMPOTENCY_RECIPE.fetch({
        adapterName: s.adapter,
        adapterVersion: '0.0.0',
        canonicalUrlOrFileHash: s.canonicalUrl,
        privacyMode: 'metadata_only',
        snapshotSeq: '',
      }),
      payload: {
        job_type: 'fetch',
        adapter: s.adapter,
        adapter_version: '0.0.0',
        source_item_id: sourceItemId,
        canonical_url: s.canonicalUrl,
        data_boundary: 'metadata_only',
      },
      ...(notBefore ? { notBefore } : {}),
      relations: { sourceItemId, entityId },
    });
    enqueued.push({
      sourceItemId,
      adapter: s.adapter,
      jobId: dispatched.jobId,
      idempotent: dispatched.idempotent,
    });
  }

  return { entityId, enqueued };
}

/**
 * Derive a default expansion plan for a game from what we already know. IGDB cross-check by title is
 * always proposed (entity-resolution aid, §3.8). Caller may append explicit user-provided URLs.
 */
export async function planExpansion(entityId: string): Promise<ExpansionSource[]> {
  const ent = (
    await pool.query<{ canonical_name: string }>(
      `SELECT canonical_name FROM entities WHERE id = $1`,
      [entityId],
    )
  ).rows[0];
  if (!ent) return [];
  const name = ent.canonical_name.trim();
  if (!name || name === 'Untitled game') return []; // nothing reliable to cross-check on
  const plan: ExpansionSource[] = [];
  // IGDB cross-check by title (Tier 2) — official-first, an entity-resolution aid not sole truth.
  // Needs a key; without one the fetch fails safely (blocked_auth) and simply adds no tier.
  plan.push({
    adapter: 'igdb',
    canonicalUrl: `igdb://game?name=${encodeURIComponent(name)}`,
    platform: 'igdb',
    sourceTier: 'tier_2',
  });
  // NOTE: a credential-free encyclopedic source (e.g. Wikipedia by title) was considered, but a
  // blind title-guess against a community page reliably emits a spurious identity.title contradiction
  // (real Wikipedia <title>/og:title carry a " - Wikipedia" suffix + disambiguators, and most game
  // articles lack VideoGame JSON-LD) and risks attaching a wrong-subject article on ambiguous names.
  // Until expansion has a same-subject guard (normalized-name match + structured-data requirement),
  // it stays official-first/IGDB-only rather than manufacturing contradictions (decisions-log D-019).
  return plan;
}
