/**
 * Evaluation suite runner (Phase 6 — 14-testing-eval-observability.md; roadmap P6-T4; PR-004 eval
 * gates). Runs a set of named correctness checks over the live ledger and returns a pass/fail report
 * with a regression threshold — the CI gate the spec demands so "agent sprawl" can't silently
 * regress correctness (§18 risk register). Each check encodes a non-negotiable.
 */
import { dossier } from '@gios/shared';
import { pool } from '../db/pool.js';

export interface EvalCheck {
  name: string;
  passed: boolean;
  detail: string;
  critical: boolean;
}

export interface EvalReport {
  passed: boolean; // all critical checks passed
  checks: EvalCheck[];
  criticalFailures: number;
}

/** Run the eval suite over the current DB. `passed` is true iff every CRITICAL check passes. */
export async function runEvalSuite(): Promise<EvalReport> {
  const checks: EvalCheck[] = [];

  // 1. Schema validity — every stored dossier still validates against the shared schema (PR-003).
  const dossiers = (
    await pool.query<{ id: string; dossier_json: unknown }>(
      `SELECT id, dossier_json FROM game_dossiers`,
    )
  ).rows;
  let invalid = 0;
  for (const d of dossiers) {
    try {
      dossier.parse(d.dossier_json);
    } catch {
      invalid++;
    }
  }
  checks.push({
    name: 'dossier_schema_valid',
    passed: invalid === 0,
    detail: `${dossiers.length - invalid}/${dossiers.length} dossiers valid`,
    critical: true,
  });

  // 2. NA integrity — no claim is NA without a reason code (non-negotiable #2; DB-enforced, asserted).
  const naBlank = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims WHERE confidence='na' AND na_reason IS NULL`,
      )
    ).rows[0]!.n,
  );
  checks.push({
    name: 'na_with_reason',
    passed: naBlank === 0,
    detail: `${naBlank} NA claims missing a reason`,
    critical: true,
  });

  // 3. Interpretive basis — every non-factual, non-NA claim cites an analysis basis (non-negotiable #3).
  const noBasis = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims WHERE claim_class<>'factual' AND confidence<>'na' AND (analysis_basis IS NULL OR analysis_basis='')`,
      )
    ).rows[0]!.n,
  );
  checks.push({
    name: 'interpretive_cites_basis',
    passed: noBasis === 0,
    detail: `${noBasis} interpretive claims missing a basis`,
    critical: true,
  });

  // 4. Approval integrity — no APPROVED dossier carries an open verifier blocker (non-negotiable #4).
  const badApproved = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*)::text n FROM game_dossiers
        WHERE status='approved' AND jsonb_array_length(COALESCE(verifier_report->'approval_blockers','[]'::jsonb)) > 0`,
      )
    ).rows[0]!.n,
  );
  checks.push({
    name: 'no_approved_with_blockers',
    passed: badApproved === 0,
    detail: `${badApproved} approved dossiers have open blockers`,
    critical: true,
  });

  // 5. Contradiction coverage — every open contradiction is reflected by a verifier finding (PR-004).
  const uncaught = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*)::text n FROM claim_contradictions cc
        WHERE cc.status='open'
          AND NOT EXISTS (
            SELECT 1 FROM verifier_findings vf
             JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
             JOIN game_dossiers gd ON gd.id = vr.dossier_id
             JOIN claims c ON c.id = cc.claim_id
            WHERE gd.game_id = c.subject_entity_id AND vf.finding_type='contradiction')`,
      )
    ).rows[0]!.n,
  );
  checks.push({
    name: 'contradictions_caught',
    passed: uncaught === 0,
    detail: `${uncaught} open contradictions with no verifier finding`,
    critical: false,
  });

  const criticalFailures = checks.filter((c) => c.critical && !c.passed).length;
  return { passed: criticalFailures === 0, checks, criticalFailures };
}
