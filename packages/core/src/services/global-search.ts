/**
 * Global search (Phase 6 — §18 Search DoD: "Source, claim, game, mechanic, asset, code, and project
 * are globally searchable"; roadmap P6-T8). One query fans across all SEVEN entity types and returns
 * grouped hits, each keeping its id + a label so the UI can deep-link. Exact + full-text today;
 * semantic (pgvector) and graph hops layer on the same seam where embeddings exist.
 */
import { pool } from '../db/pool.js';

export interface SearchHit {
  id: string;
  label: string;
  kind: 'source' | 'claim' | 'game' | 'mechanic' | 'asset' | 'code' | 'project';
}

export interface GlobalSearchResult {
  query: string;
  hits: SearchHit[];
  byKind: Record<SearchHit['kind'], number>;
}

const LIKE = (q: string) => `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;

/** Search all seven entity types. Returns flattened hits + per-kind counts (coverage proof). */
export async function globalSearch(query: string, perKindLimit = 20): Promise<GlobalSearchResult> {
  const like = LIKE(query);
  const lim = Math.min(perKindLimit, 100);
  const hits: SearchHit[] = [];

  const sources = (
    await pool.query<{ id: string; title: string | null; canonical_url: string | null }>(
      `SELECT id, title, canonical_url FROM source_items
        WHERE title ILIKE $1 OR canonical_url ILIKE $1 OR raw_text ILIKE $1 LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const s of sources)
    hits.push({ id: s.id, label: s.title ?? s.canonical_url ?? s.id, kind: 'source' });

  const claims = (
    await pool.query<{ id: string; claim_text: string }>(
      `SELECT id, claim_text FROM claims WHERE claim_text ILIKE $1 LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const c of claims) hits.push({ id: c.id, label: c.claim_text, kind: 'claim' });

  // Games and mechanics are both `entities`, distinguished by entity_type.
  const entities = (
    await pool.query<{ id: string; canonical_name: string; entity_type: string }>(
      `SELECT id, canonical_name, entity_type FROM entities
        WHERE entity_type IN ('game','mechanic') AND (canonical_name ILIKE $1 OR summary ILIKE $1) LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const e of entities)
    hits.push({
      id: e.id,
      label: e.canonical_name,
      kind: e.entity_type === 'mechanic' ? 'mechanic' : 'game',
    });

  const assets = (
    await pool.query<{ id: string; path_or_uri: string | null }>(
      `SELECT id, path_or_uri FROM assets WHERE path_or_uri ILIKE $1 OR reuse_notes ILIKE $1 OR array_to_string(tags,' ') ILIKE $1 LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const a of assets) hits.push({ id: a.id, label: a.path_or_uri ?? a.id, kind: 'asset' });

  const code = (
    await pool.query<{ id: string; module_name: string | null }>(
      `SELECT id, module_name FROM code_blocks WHERE module_name ILIKE $1 OR summary ILIKE $1 OR file_path ILIKE $1 LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const c of code) hits.push({ id: c.id, label: c.module_name ?? c.id, kind: 'code' });

  const projects = (
    await pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects WHERE name ILIKE $1 OR slug ILIKE $1 OR description ILIKE $1 LIMIT $2`,
      [like, lim],
    )
  ).rows;
  for (const p of projects) hits.push({ id: p.id, label: p.name, kind: 'project' });

  const byKind: Record<SearchHit['kind'], number> = {
    source: 0,
    claim: 0,
    game: 0,
    mechanic: 0,
    asset: 0,
    code: 0,
    project: 0,
  };
  for (const h of hits) byKind[h.kind]++;
  return { query, hits, byKind };
}
