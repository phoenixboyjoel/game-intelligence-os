/**
 * Asset & Code catalog queries (Phase 3 — 07-internal-library-indexers.md §9; 12-api-spec GET
 * /assets, GET /code-blocks). The catalog answers §23's opening questions ("have we already built a
 * movement controller…?") via three retrieval modes (EXIT GATE P3 #4): EXACT (filters/equality),
 * FULL-TEXT (tsvector over names/notes/tags), and SEMANTIC (pgvector over summary embeddings).
 * Semantic falls back gracefully when no embedding has been computed yet (embedder is provider-gated).
 */
import { pool } from '../db/pool.js';

export interface AssetRow {
  id: string;
  project_id: string | null;
  engine: string | null;
  asset_type: string | null;
  path_or_uri: string | null;
  content_hash: string | null;
  license_status: string;
  tags: string[];
  upload_blocked: boolean;
  last_indexed_at: string | null;
}

export interface CodeBlockRow {
  id: string;
  project_id: string | null;
  engine: string | null;
  language: string | null;
  module_name: string | null;
  file_path: string | null;
  content_hash: string | null;
  summary: string | null;
  capability_tags: string[] | null;
  upload_blocked: boolean;
  last_indexed_at: string | null;
}

export interface AssetFilter {
  projectId?: string;
  engine?: string;
  tag?: string;
  query?: string;
  limit?: number;
}

/** GET /assets — exact filters (engine/tag/project) + optional full-text over path/notes/tags. */
export async function getAssets(filter: AssetFilter = {}): Promise<AssetRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, val: unknown) => {
    params.push(val);
    where.push(clause.replace('$$', `$${params.length}`));
  };
  if (filter.projectId) add('project_id = $$', filter.projectId);
  if (filter.engine) add('engine = $$', filter.engine);
  if (filter.tag) add('$$ = ANY(tags)', filter.tag);
  if (filter.query) {
    add(
      "to_tsvector('english', coalesce(path_or_uri,'') || ' ' || coalesce(reuse_notes,'') || ' ' || array_to_string(tags,' ')) @@ plainto_tsquery('english', $$)",
      filter.query,
    );
  }
  const sql = `SELECT id, project_id, engine, asset_type, path_or_uri, content_hash, license_status, tags, upload_blocked, last_indexed_at::text AS last_indexed_at
                 FROM assets ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                ORDER BY last_indexed_at DESC NULLS LAST LIMIT ${Math.min(filter.limit ?? 100, 500)}`;
  return (await pool.query<AssetRow>(sql, params)).rows;
}

export interface CodeFilter {
  projectId?: string;
  engine?: string;
  capability?: string;
  query?: string;
  limit?: number;
}

/** GET /code-blocks — exact filters (engine/capability/project) + optional full-text over name/summary. */
export async function getCodeBlocks(filter: CodeFilter = {}): Promise<CodeBlockRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, val: unknown) => {
    params.push(val);
    where.push(clause.replace('$$', `$${params.length}`));
  };
  if (filter.projectId) add('project_id = $$', filter.projectId);
  if (filter.engine) add('engine = $$', filter.engine);
  if (filter.capability) add('$$ = ANY(capability_tags)', filter.capability);
  if (filter.query) {
    add(
      "to_tsvector('english', coalesce(module_name,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(reusable_pattern,'')) @@ plainto_tsquery('english', $$)",
      filter.query,
    );
  }
  const sql = `SELECT id, project_id, engine, language, module_name, file_path, content_hash, summary, capability_tags, upload_blocked, last_indexed_at::text AS last_indexed_at
                 FROM code_blocks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                ORDER BY last_indexed_at DESC NULLS LAST LIMIT ${Math.min(filter.limit ?? 100, 500)}`;
  return (await pool.query<CodeBlockRow>(sql, params)).rows;
}

/**
 * SEMANTIC code search over the pgvector `summary_embedding` column (§12). Returns the nearest code
 * blocks to the query embedding. Rows without an embedding are excluded (semantic is additive to
 * exact+FTS). The embedder is provider-gated, so callers pass a precomputed query vector.
 */
export async function searchCodeBlocksSemantic(
  queryEmbedding: number[],
  limit = 10,
): Promise<CodeBlockRow[]> {
  const vec = `[${queryEmbedding.join(',')}]`;
  const sql = `SELECT id, project_id, engine, language, module_name, file_path, content_hash, summary, capability_tags, upload_blocked, last_indexed_at::text AS last_indexed_at
                 FROM code_blocks
                WHERE summary_embedding IS NOT NULL
                ORDER BY summary_embedding <-> $1::vector
                LIMIT ${Math.min(limit, 100)}`;
  return (await pool.query<CodeBlockRow>(sql, [vec])).rows;
}

/** "Missing capability" query (§7): does ANY code block in a project provide a capability tag? */
export async function projectHasCapability(
  projectId: string,
  capability: string,
): Promise<boolean> {
  const r = await pool.query<{ n: string }>(
    `SELECT count(*)::text n FROM code_blocks WHERE project_id = $1 AND $2 = ANY(capability_tags)`,
    [projectId, capability],
  );
  return Number(r.rows[0]?.n ?? '0') > 0;
}
