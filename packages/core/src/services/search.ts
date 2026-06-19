/**
 * Hybrid retrieval + evidence packs (Phase 2 — 10-search-rag.md; roadmap P2-T12). Once a dossier
 * draws on multiple sources, agents need retrieval that (a) keeps a source id on every result,
 * (b) surfaces contradictions + stale warnings, and (c) enforces the data boundary BEFORE any model
 * call. This service provides full-text search over sources/claims and an entity "evidence pack".
 *
 * Vector (pgvector) semantic search shares this seam: embeddings are a later enrichment (claims/
 * entities carry a VECTOR column); until an embedder is wired, FTS + trigram is the deterministic,
 * testable retrieval. The evidence pack is what the Composer/Analysts read.
 */
import { pool } from '../db/pool.js';
import type { DataBoundaryLevel } from '@gios/shared';

export interface SourceHit {
  sourceId: string;
  title: string | null;
  platform: string | null;
  sourceTier: string | null;
  rank: number;
}

/** Full-text search over the source ledger (title + raw_text). Every hit keeps its source id. */
export async function searchSources(query: string, limit = 20): Promise<SourceHit[]> {
  const rows = (
    await pool.query<{
      id: string;
      title: string | null;
      platform: string | null;
      source_tier: string | null;
      rank: number;
    }>(
      `SELECT id, title, platform, source_tier::text AS source_tier,
              ts_rank(to_tsvector('english', coalesce(title,'') || ' ' || coalesce(raw_text,'')),
                      plainto_tsquery('english', $1)) AS rank
         FROM source_items
        WHERE to_tsvector('english', coalesce(title,'') || ' ' || coalesce(raw_text,''))
              @@ plainto_tsquery('english', $1)
        ORDER BY rank DESC
        LIMIT $2`,
      [query, limit],
    )
  ).rows;
  return rows.map((r) => ({
    sourceId: r.id,
    title: r.title,
    platform: r.platform,
    sourceTier: r.source_tier,
    rank: Number(r.rank),
  }));
}

export interface ClaimHit {
  claimId: string;
  claimType: string;
  fieldPath: string | null;
  value: unknown;
  confidence: string;
}

/** Trigram search over the claim ledger by claim_text (pg_trgm; enabled in migration 0001). */
export async function searchClaims(query: string, limit = 20): Promise<ClaimHit[]> {
  const rows = (
    await pool.query<{
      id: string;
      claim_type: string;
      field_path: string | null;
      normalized_value: unknown;
      confidence: string;
    }>(
      `SELECT id, claim_type, field_path, normalized_value, confidence::text AS confidence
         FROM claims
        WHERE claim_text ILIKE '%' || $1 || '%'
        ORDER BY similarity(claim_text, $1) DESC
        LIMIT $2`,
      [query, limit],
    )
  ).rows;
  return rows.map((r) => ({
    claimId: r.id,
    claimType: r.claim_type,
    fieldPath: r.field_path,
    value: r.normalized_value,
    confidence: r.confidence,
  }));
}

export interface EvidenceField {
  fieldPath: string;
  value: unknown;
  bestTier: string;
  confidence: string;
  sourceIds: string[];
  stale: boolean;
  contradicted: boolean;
}

export interface EvidencePack {
  entityId: string;
  fields: EvidenceField[];
  contradictionCount: number;
  staleCount: number;
}

/**
 * Assemble an entity's evidence pack: factual claims grouped by field, each annotated with its best
 * tier, freshness (stale?) and whether sources disagree (contradiction). When `forExternalModel` is
 * set, sources whose privacy mode is below `summaries_allowed` are EXCLUDED before the pack is built
 * (data-boundary enforced before a model call — §15 / P2-T12).
 */
export async function assembleEvidencePack(
  entityId: string,
  opts: { forExternalModel?: boolean } = {},
): Promise<EvidencePack> {
  const restrictive: DataBoundaryLevel[] = ['local_only', 'metadata_only'];
  const boundaryFilter = opts.forExternalModel
    ? `AND NOT EXISTS (
         SELECT 1 FROM claim_sources cs2 JOIN source_items si ON si.id = cs2.source_item_id
          WHERE cs2.claim_id = c.id AND si.privacy_mode = ANY($2::text[]))`
    : '';
  const params: unknown[] = [entityId];
  if (opts.forExternalModel) params.push(restrictive);

  const rows = (
    await pool.query<{
      field_path: string;
      normalized_value: unknown;
      confidence: string;
      best_tier: string | null;
      source_ids: string[];
      stale: boolean;
      contradicted: boolean;
    }>(
      `SELECT c.field_path,
              (array_agg(c.normalized_value ORDER BY cs.source_tier))[1] AS normalized_value,
              (array_agg(c.confidence::text ORDER BY cs.source_tier))[1] AS confidence,
              min(cs.source_tier::text) AS best_tier,
              array_remove(array_agg(DISTINCT cs.source_item_id), NULL) AS source_ids,
              bool_or(c.stale_after IS NOT NULL AND c.stale_after < now()) AS stale,
              bool_or(EXISTS (SELECT 1 FROM claim_contradictions cc WHERE cc.claim_id = c.id AND cc.status='open')) AS contradicted
         FROM claims c
         LEFT JOIN claim_sources cs ON cs.claim_id = c.id
        WHERE c.subject_entity_id = $1 AND c.field_path IS NOT NULL AND c.claim_class = 'factual'
        ${boundaryFilter}
        GROUP BY c.field_path`,
      params,
    )
  ).rows;

  const fields: EvidenceField[] = rows.map((r) => ({
    fieldPath: r.field_path,
    value: r.normalized_value,
    bestTier: r.best_tier ?? 'tier_5',
    confidence: r.confidence,
    sourceIds: r.source_ids ?? [],
    stale: r.stale,
    contradicted: r.contradicted,
  }));
  return {
    entityId,
    fields,
    contradictionCount: fields.filter((f) => f.contradicted).length,
    staleCount: fields.filter((f) => f.stale).length,
  };
}
