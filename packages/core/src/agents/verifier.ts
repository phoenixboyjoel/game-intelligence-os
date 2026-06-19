/**
 * Verifier agent (05-agent-system §Verifier; Appendix B). "Be adversarial. Protect the studio from
 * false confidence." Phase-1 deterministic core (no LLM needed): it walks the composed dossier and
 * flags unsupported fact cells, tier→confidence ceiling violations (D-003), open contradictions, and
 * stale cells — then writes an Appendix-B verifier_report + normalized verifier_findings (the
 * Verifier Queue, PR-004) and gates the dossier (verified vs. needs-review/rejected).
 *
 * Guardrail: prefer NA/unsupported over plausible-but-unsupported text — the verifier never adds
 * content, only findings + status. A real LLM pass (citation re-check) can layer on top later.
 */
import { dossier, type ConfidenceLabel, type FieldCell } from '@gios/shared';
import { pool } from '../db/pool.js';
import { AgentError } from './errors.js';
import type { ClaimedJob } from '../queue/worker.js';

interface Finding {
  finding_type:
    | 'unsupported_claim'
    | 'contradiction'
    | 'policy_risk'
    | 'schema_error'
    | 'stale_data'
    | 'source_mismatch';
  field_path: string | null;
  claim_id: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  explanation: string;
  cited_source_ids: string[];
  recommended_action:
    | 'approve'
    | 'reject'
    | 'mark_na'
    | 'request_source'
    | 'refresh'
    | 'edit'
    | 'merge_duplicate';
}

const TIER_MAX: Record<string, ConfidenceLabel> = {
  tier_0: 'confirmed',
  tier_1: 'confirmed',
  tier_2: 'very_likely',
  tier_3: 'likely',
  tier_4: 'speculative',
  tier_5: 'speculative',
};
const RANK: Record<string, number> = {
  confirmed: 6,
  very_likely: 5,
  likely: 4,
  speculative: 3,
  unsupported: 2,
  contradicted: 1,
  NA: 0,
};
const rank = (label: string): number => RANK[label] ?? 0;

function isCell(v: unknown): v is FieldCell {
  return !!v && typeof v === 'object' && 'confidence' in v && 'claim_type' in v;
}

function* walkCells(
  sections: Record<string, unknown>,
): Generator<{ path: string; cell: FieldCell }> {
  for (const [secName, sec] of Object.entries(sections)) {
    // mechanics[] is an array of rows whose cells are checked once it is non-empty (P2+); P1 = [].
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) continue;
    for (const [field, v] of Object.entries(sec as Record<string, unknown>)) {
      if (isCell(v)) yield { path: `${secName}.${field}`, cell: v };
    }
  }
}

export async function processVerify(job: ClaimedJob): Promise<unknown> {
  const dossierVersionId = (job.payload.dossier_version_id as string | undefined) ?? null;
  if (!dossierVersionId)
    throw new AgentError('schema_violation', 'verify: missing dossier_version_id');

  const row = (
    await pool.query<{ game_id: string; dossier_json: unknown }>(
      `SELECT game_id, dossier_json FROM game_dossiers WHERE id = $1`,
      [dossierVersionId],
    )
  ).rows[0];
  if (!row) return { skipped: 'dossier missing' };

  const d = dossier.parse(row.dossier_json); // sanity: stored dossier must still be schema-valid
  const findings: Finding[] = [];

  // Best (strongest) tier per claim, for the ceiling check.
  const cells = [...walkCells(d.sections as unknown as Record<string, unknown>)];
  const allClaimIds = [...new Set(cells.flatMap((c) => c.cell.claim_ids ?? []))];
  const tierByClaim = new Map<string, string>();
  if (allClaimIds.length) {
    const tr = (
      await pool.query<{ claim_id: string; best: string }>(
        `SELECT claim_id, MIN(source_tier::text) AS best FROM claim_sources WHERE claim_id = ANY($1::uuid[]) GROUP BY claim_id`,
        [allClaimIds],
      )
    ).rows;
    for (const r of tr) tierByClaim.set(r.claim_id, r.best);
  }

  for (const { path, cell } of cells) {
    if (cell.confidence === 'NA') continue;
    // (1) Unsupported fact: a fact cell asserting a value must cite a source.
    if (cell.claim_type === 'fact' && cell.source_ids.length === 0) {
      findings.push({
        finding_type: 'unsupported_claim',
        field_path: path,
        claim_id: null,
        severity: 'critical',
        explanation: `Fact cell '${path}' asserts a value with no supporting source.`,
        cited_source_ids: [],
        recommended_action: 'request_source',
      });
    }
    // (2) Tier → confidence ceiling (D-003): confidence may not exceed the best source tier's ceiling.
    const bestTier = (cell.claim_ids ?? [])
      .map((id) => tierByClaim.get(id))
      .filter(Boolean)
      .sort()[0]; // lexicographic min: tier_0 < tier_1 < …
    if (bestTier) {
      const ceiling = TIER_MAX[bestTier] ?? 'speculative';
      if (rank(cell.confidence) > rank(ceiling)) {
        findings.push({
          finding_type: 'source_mismatch',
          field_path: path,
          claim_id: cell.claim_ids?.[0] ?? null,
          severity: 'high',
          explanation: `'${path}' is '${cell.confidence}' but its best evidence is ${bestTier} (ceiling '${ceiling}').`,
          cited_source_ids: cell.source_ids,
          recommended_action: 'edit',
        });
      }
    }
    // (4) Stale data: a cell past its freshness window.
    if (cell.stale_after && Date.parse(cell.stale_after) < Date.now()) {
      findings.push({
        finding_type: 'stale_data',
        field_path: path,
        claim_id: cell.claim_ids?.[0] ?? null,
        severity: 'medium',
        explanation: `'${path}' is past its stale_after (${cell.stale_after}).`,
        cited_source_ids: cell.source_ids,
        recommended_action: 'refresh',
      });
    }
  }

  // (3) Open contradictions among this game's claims (claim_contradictions, §2.5). One finding per
  // edge, STAMPED with the edge's claim_id so a human resolution closes only THAT edge (not every
  // contradiction on the game) — see api/handlers.postResolveFinding.
  // Skip edges whose claim was human-REJECTED: rejecting one side resolves the conflict (and the
  // reject path closes the edge), so a re-verify must not re-emit a contradiction citing a dead claim
  // (review MED). Defense-in-depth alongside the edge-close on reject.
  const contradictions = (
    await pool.query<{ id: string; claim_id: string }>(
      `SELECT cc.id, cc.claim_id
         FROM claim_contradictions cc
         JOIN claims c ON c.id = cc.claim_id
         JOIN claims o ON o.id = cc.contradicts_claim_id
        WHERE c.subject_entity_id = $1 AND cc.status = 'open'
          AND c.state <> 'rejected' AND o.state <> 'rejected'`,
      [row.game_id],
    )
  ).rows;
  for (const c of contradictions) {
    findings.push({
      finding_type: 'contradiction',
      field_path: null,
      claim_id: c.claim_id,
      severity: 'critical',
      explanation:
        'Reliable sources disagree on a claim about this game; human resolution required.',
      cited_source_ids: [],
      recommended_action: 'reject',
    });
  }

  const hasCritical = findings.some((f) => f.severity === 'critical');
  const hasBlocker = findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  const verdict = hasCritical ? 'rejected' : hasBlocker ? 'needs_review' : 'supported';
  const approvalBlockers = findings
    .filter((f) => f.severity === 'critical' || f.severity === 'high')
    .map((f) => ({
      field_path: f.field_path,
      finding_type: f.finding_type,
      explanation: f.explanation,
    }));

  const summary =
    verdict === 'supported'
      ? `Verified: ${cells.length} cells checked, no blocking findings.`
      : `${findings.length} finding(s); ${approvalBlockers.length} block approval.`;

  // Persist the Appendix-B report + normalized findings.
  const report = await pool.query<{ id: string }>(
    `INSERT INTO verifier_reports (dossier_id, verdict, summary, approval_blockers)
     VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
    [dossierVersionId, verdict, summary, JSON.stringify(approvalBlockers)],
  );
  const reportId = report.rows[0]!.id;
  for (const f of findings) {
    await pool.query(
      `INSERT INTO verifier_findings
         (verifier_report_id, finding_type, field_path, claim_id, severity, explanation, cited_source_ids, recommended_action)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], $8)`,
      [
        reportId,
        f.finding_type,
        f.field_path,
        f.claim_id,
        f.severity,
        f.explanation,
        f.cited_source_ids,
        f.recommended_action,
      ],
    );
  }

  // Denormalize the Appendix-B report onto the dossier + gate its status.
  const appendixB = {
    verdict,
    summary,
    findings,
    fields_forced_to_na: [],
    confidence_changes: [],
    recommended_additional_sources: [],
    approval_blockers: approvalBlockers,
  };
  const newStatus = verdict === 'supported' ? 'verified' : 'draft';
  await pool.query(
    `UPDATE game_dossiers SET verifier_report = $2::jsonb, status = $3, updated_at = now() WHERE id = $1`,
    [dossierVersionId, JSON.stringify(appendixB), newStatus],
  );

  return {
    verdict,
    findings: findings.length,
    blockers: approvalBlockers.length,
    status: newStatus,
  };
}
