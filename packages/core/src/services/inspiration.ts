/**
 * Inspiration bridge service (Phase 4 — 09-data-model §6; PR-006). The join point of the two data
 * paths: approved EXTERNAL evidence (claims/dossiers, P1) ↔ INTERNAL endpoints (projects/assets/
 * code_blocks, P3). Every edge carries its evidence (source_claim_ids) and an approval state
 * (PR-006: "Edges show evidence and approval state"). Canonical change is gated: a CLOSE inspiration
 * (a structural borrow) cannot be approved without an ethical adaptation note (§19.1; roadmap P4-T7).
 *
 * Agents PROPOSE edges (status 'proposed'); a human APPROVES (audited). Nothing here fabricates an
 * internal match — the Asset/Code Linker only proposes where evidence + a capability actually align.
 */
import { pool } from '../db/pool.js';

export type EdgeFromKind = 'game' | 'mechanic' | 'claim' | 'dossier' | 'source_item';
export type EdgeToKind = 'project' | 'asset' | 'code_block' | 'prototype';
export type EdgeType =
  | 'borrow_structurally'
  | 'asset_reference'
  | 'code_reference'
  | 'negative_reference'
  | 'prototype_candidate'
  | 'avoid';

/** Edge frames that count as a CLOSE inspiration → require an ethical adaptation note to approve. */
const CLOSE_EDGE_TYPES = new Set<EdgeType>(['borrow_structurally']);

export interface CreateEdgeInput {
  fromKind: EdgeFromKind;
  fromId: string;
  toKind: EdgeToKind;
  toId: string;
  edgeType: EdgeType;
  rationale?: string;
  evidenceClaimIds?: string[];
  ethicalNote?: string;
}

/** Propose an inspiration edge (status 'proposed'). Agents call this; nothing is canonical yet. */
export async function createInspirationEdge(input: CreateEdgeInput): Promise<string> {
  // Evidence integrity (non-negotiable: evidence before synthesis): every cited claim id MUST
  // reference a real claim — an edge can never fabricate provenance. The column is a UUID[] with no
  // FK, so we enforce it here before the edge is recorded.
  const cited = input.evidenceClaimIds ?? [];
  if (cited.length) {
    const found = (
      await pool.query<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [cited])
    ).rows.map((r) => r.id);
    const missing = cited.filter((id) => !found.includes(id));
    if (missing.length) {
      throw new Error(
        `createInspirationEdge: evidence cites ${missing.length} non-existent claim(s): ${missing.join(', ')}`,
      );
    }
  }
  const row = await pool.query<{ id: string }>(
    `INSERT INTO inspiration_edges
       (from_kind, from_id, to_kind, to_id, edge_type, rationale, ethical_note, evidence_claim_ids, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], 'proposed')
     RETURNING id`,
    [
      input.fromKind,
      input.fromId,
      input.toKind,
      input.toId,
      input.edgeType,
      input.rationale ?? null,
      input.ethicalNote ?? null,
      input.evidenceClaimIds ?? [],
    ],
  );
  return row.rows[0]!.id;
}

export interface ApproveResult {
  ok: boolean;
  error?: { code: 'NOT_FOUND' | 'POLICY_BLOCKED'; message: string };
}

/**
 * Approve an edge → canonical, audited. A CLOSE inspiration (structural borrow) is refused unless an
 * ethical adaptation note is present (existing on the edge or supplied here) — PR-006 / P4-T7.
 */
export async function approveInspirationEdge(
  edgeId: string,
  approver: string,
  opts: { ethicalNote?: string } = {},
): Promise<ApproveResult> {
  const edge = (
    await pool.query<{ edge_type: EdgeType; ethical_note: string | null }>(
      `SELECT edge_type, ethical_note FROM inspiration_edges WHERE id = $1`,
      [edgeId],
    )
  ).rows[0];
  if (!edge) return { ok: false, error: { code: 'NOT_FOUND', message: `No edge '${edgeId}'.` } };

  const note = opts.ethicalNote ?? edge.ethical_note;
  if (CLOSE_EDGE_TYPES.has(edge.edge_type) && !(note && note.trim())) {
    return {
      ok: false,
      error: {
        code: 'POLICY_BLOCKED',
        message:
          'A close inspiration (structural borrow) requires an ethical adaptation note before approval.',
      },
    };
  }

  await pool.query(
    `UPDATE inspiration_edges
        SET status = 'approved', approved_by = $2, approved_at = now(),
            ethical_note = COALESCE($3, ethical_note)
      WHERE id = $1`,
    [edgeId, approver, opts.ethicalNote ?? null],
  );
  await pool.query(
    `INSERT INTO audit_log (action, actor, target_kind, target_id, after, reason)
     VALUES ('approval', $1, 'inspiration_edge', $2, $3::jsonb, $4)`,
    [approver, edgeId, JSON.stringify({ status: 'approved' }), note ?? null],
  );
  return { ok: true };
}

/** Reject an edge (audited). */
export async function rejectInspirationEdge(
  edgeId: string,
  approver: string,
  reason: string,
): Promise<void> {
  await pool.query(
    `UPDATE inspiration_edges SET status = 'rejected', approved_by = $2, approved_at = now() WHERE id = $1`,
    [edgeId, approver],
  );
  await pool.query(
    `INSERT INTO audit_log (action, actor, target_kind, target_id, after, reason)
     VALUES ('approval', $1, 'inspiration_edge', $2, $3::jsonb, $4)`,
    [approver, edgeId, JSON.stringify({ status: 'rejected' }), reason],
  );
}

/** Create a prototype task from a prototype_candidate edge (roadmap P4-T8). */
export async function createPrototypeFromEdge(
  edgeId: string,
  input: { title: string; hypothesis?: string; engine?: 'godot' | 'unity' | 'roblox' | 'other' },
): Promise<string> {
  const edge = (
    await pool.query<{ to_kind: string; to_id: string; evidence_claim_ids: string[] }>(
      `SELECT to_kind, to_id, evidence_claim_ids FROM inspiration_edges WHERE id = $1`,
      [edgeId],
    )
  ).rows[0];
  if (!edge) throw new Error(`No edge '${edgeId}'`);
  const projectId = edge.to_kind === 'project' ? edge.to_id : null;
  const row = await pool.query<{ id: string }>(
    `INSERT INTO prototype_tasks (project_id, title, hypothesis, engine, source_edge_id, source_claim_ids, status)
     VALUES ($1, $2, $3, $4, $5, $6::uuid[], 'proposed')
     RETURNING id`,
    [
      projectId,
      input.title,
      input.hypothesis ?? null,
      input.engine ?? null,
      edgeId,
      edge.evidence_claim_ids,
    ],
  );
  return row.rows[0]!.id;
}

/**
 * Missing-capability detection (roadmap P4-T5; §7): record capabilities the dossier implies but the
 * project's internal index lacks. Returns the capabilities recorded as missing.
 */
export async function detectMissingCapabilities(
  projectId: string,
  impliedCapabilities: string[],
  opts: { engine?: string; sourceClaimIds?: string[] } = {},
): Promise<string[]> {
  const present = new Set(
    (
      await pool.query<{ cap: string }>(
        `SELECT DISTINCT unnest(capability_tags) AS cap FROM code_blocks WHERE project_id = $1`,
        [projectId],
      )
    ).rows.map((r) => r.cap),
  );
  const missing = [...new Set(impliedCapabilities)].filter((c) => !present.has(c));
  for (const cap of missing) {
    await pool.query(
      `INSERT INTO missing_capabilities (project_id, capability, description, engine, source_claim_ids, status)
       VALUES ($1, $2, $3, $4, $5::uuid[], 'open')`,
      [
        projectId,
        cap,
        `The dossier implies a '${cap}' system; no internal code block provides it.`,
        opts.engine ?? null,
        opts.sourceClaimIds ?? [],
      ],
    );
  }
  return missing;
}

export interface ProjectPage {
  project: {
    id: string;
    name: string;
    engine: string | null;
    pillars: unknown;
    local_path: string | null;
  };
  assets: Array<{ id: string; asset_type: string | null; path_or_uri: string | null }>;
  codeBlocks: Array<{ id: string; module_name: string | null; capability_tags: string[] | null }>;
  edges: Array<{
    id: string;
    from_kind: string;
    to_kind: string;
    edge_type: string;
    status: string;
    evidence_claim_ids: string[];
  }>;
  missingCapabilities: Array<{ id: string; capability: string; status: string }>;
  prototypeTasks: Array<{ id: string; title: string; status: string }>;
}

/** Assemble a project page (roadmap P4-T1): pillars + linked assets/code + edges + missing caps. */
export async function getProjectPage(projectId: string): Promise<ProjectPage | null> {
  const project = (
    await pool.query<{
      id: string;
      name: string;
      engine: string | null;
      pillars: unknown;
      local_path: string | null;
    }>(`SELECT id, name, engine, pillars, local_path FROM projects WHERE id = $1`, [projectId])
  ).rows[0];
  if (!project) return null;
  const assets = (
    await pool.query<{ id: string; asset_type: string | null; path_or_uri: string | null }>(
      `SELECT id, asset_type, path_or_uri FROM assets WHERE project_id = $1 ORDER BY path_or_uri`,
      [projectId],
    )
  ).rows;
  const codeBlocks = (
    await pool.query<{ id: string; module_name: string | null; capability_tags: string[] | null }>(
      `SELECT id, module_name, capability_tags FROM code_blocks WHERE project_id = $1 ORDER BY module_name`,
      [projectId],
    )
  ).rows;
  const edges = (
    await pool.query<{
      id: string;
      from_kind: string;
      to_kind: string;
      edge_type: string;
      status: string;
      evidence_claim_ids: string[];
    }>(
      `SELECT id, from_kind, to_kind, edge_type, status, evidence_claim_ids
         FROM inspiration_edges WHERE (to_kind='project' AND to_id=$1)
            OR to_id IN (SELECT id FROM assets WHERE project_id=$1)
            OR to_id IN (SELECT id FROM code_blocks WHERE project_id=$1)`,
      [projectId],
    )
  ).rows;
  const missingCapabilities = (
    await pool.query<{ id: string; capability: string; status: string }>(
      `SELECT id, capability, status FROM missing_capabilities WHERE project_id = $1 AND status <> 'dismissed' ORDER BY capability`,
      [projectId],
    )
  ).rows;
  const prototypeTasks = (
    await pool.query<{ id: string; title: string; status: string }>(
      `SELECT id, title, status FROM prototype_tasks WHERE project_id = $1 ORDER BY created_at`,
      [projectId],
    )
  ).rows;
  return { project, assets, codeBlocks, edges, missingCapabilities, prototypeTasks };
}
