/**
 * Asset/Code Linker agent (Phase 4 — 05-agent-system §Asset/Code Linker; roadmap P4-T3). Connects
 * external inspiration (a tracked game's approved/factual claims) to INTERNAL endpoints (a project's
 * code_blocks/assets) by matching capabilities, and emits MISSING-CAPABILITY records for what the
 * dossier implies but the internal index lacks. It only PROPOSES edges (humans approve); it never
 * fabricates a match — an edge is proposed only where a real capability overlap exists, and it cites
 * the exact claims as evidence (PR-006).
 */
import { pool } from '../db/pool.js';
import { capabilityTagsFor } from '../indexers/index-base.js';
import { createInspirationEdge, detectMissingCapabilities } from '../services/inspiration.js';

export interface LinkResult {
  impliedCapabilities: string[];
  edgesProposed: string[];
  missingCapabilities: string[];
}

/**
 * Link a tracked game to an internal project. Derives the capabilities the game implies from its
 * factual claims, proposes a code_reference edge per internal code block that provides a matching
 * capability (evidence = the claims that imply it), and records the rest as missing capabilities.
 */
export async function runAssetCodeLinker(
  gameEntityId: string,
  projectId: string,
): Promise<LinkResult> {
  // Only STANDING evidence may back an inspiration edge (PR-006 / non-negotiable #1): approved or
  // verifier-supported factual claims. A 'proposed', 'rejected', 'contradicted', or 'stale' claim is
  // not evidence and must never be cited (the P4 contract is "approved claim → edge").
  const claims = (
    await pool.query<{ id: string; claim_text: string; normalized_value: unknown }>(
      `SELECT id, claim_text, normalized_value FROM claims
        WHERE subject_entity_id = $1 AND claim_class = 'factual'
          AND state IN ('approved', 'supported')`,
      [gameEntityId],
    )
  ).rows;

  // Capability → the claim ids that imply it (precise evidence per edge).
  const capClaims = new Map<string, string[]>();
  for (const c of claims) {
    const text = `${c.claim_text} ${JSON.stringify(c.normalized_value)}`;
    for (const cap of capabilityTagsFor('', text)) {
      const arr = capClaims.get(cap) ?? [];
      arr.push(c.id);
      capClaims.set(cap, arr);
    }
  }
  const impliedCapabilities = [...capClaims.keys()];

  const edgesProposed: string[] = [];
  for (const [cap, claimIds] of capClaims) {
    const matches = (
      await pool.query<{ id: string; module_name: string | null }>(
        `SELECT id, module_name FROM code_blocks WHERE project_id = $1 AND $2 = ANY(capability_tags)`,
        [projectId, cap],
      )
    ).rows;
    for (const m of matches) {
      const edgeId = await createInspirationEdge({
        fromKind: 'game',
        fromId: gameEntityId,
        toKind: 'code_block',
        toId: m.id,
        edgeType: 'code_reference',
        rationale: `Internal module '${m.module_name ?? m.id}' already provides a '${cap}' system that matches this reference.`,
        evidenceClaimIds: claimIds,
      });
      edgesProposed.push(edgeId);
    }
  }

  const allClaimIds = claims.map((c) => c.id);
  const missingCapabilities = await detectMissingCapabilities(projectId, impliedCapabilities, {
    sourceClaimIds: allClaimIds,
  });

  return { impliedCapabilities, edgesProposed, missingCapabilities };
}
