/**
 * Observability metrics (Phase 6 — 14-testing-eval-observability.md; roadmap P6-T5). The numbers the
 * Admin dashboard surfaces so the studio can see health at a glance and so the §18 risks ("API cost
 * runaway", "agent sprawl", stale data) have a visible signal. All read-only aggregates.
 */
import { pool } from '../db/pool.js';

export interface ObservabilityMetrics {
  jobFailures: number; // failed_terminal worker jobs
  deadLetters: number;
  sourceCoverage: Record<string, number>; // source_items by state
  unsupportedClaimRate: number; // share of claims that are unsupported/contradicted
  staleClaimCount: number;
  totalCostUsdEstimate: number; // summed adapter quota_usage cost
  humanRejectionRate: number; // rejected dossiers / decided dossiers
}

async function count(sql: string): Promise<number> {
  const r = await pool.query<{ n: string }>(sql);
  return Number(r.rows[0]?.n ?? '0');
}

/** Compute the dashboard metrics from the live DB. */
export async function getObservabilityMetrics(): Promise<ObservabilityMetrics> {
  const jobFailures = await count(
    `SELECT count(*)::text n FROM worker_jobs WHERE status='failed_terminal'`,
  );
  const deadLetters = await count(`SELECT count(*)::text n FROM dead_letter`);

  const coverageRows = (
    await pool.query<{ state: string; n: string }>(
      `SELECT state, count(*)::text n FROM source_items GROUP BY state`,
    )
  ).rows;
  const sourceCoverage: Record<string, number> = {};
  for (const r of coverageRows) sourceCoverage[r.state] = Number(r.n);

  const totalClaims = await count(`SELECT count(*)::text n FROM claims`);
  const unsupported = await count(
    `SELECT count(*)::text n FROM claims WHERE confidence IN ('unsupported','contradicted')`,
  );
  const unsupportedClaimRate = totalClaims ? unsupported / totalClaims : 0;

  const staleClaimCount = await count(
    `SELECT count(*)::text n FROM claims WHERE stale_after IS NOT NULL AND stale_after < now()`,
  );

  const cost = (
    await pool.query<{ c: string | null }>(
      `SELECT COALESCE(SUM((quota_usage->>'cost_usd_estimate')::numeric),0)::text c FROM source_items WHERE quota_usage IS NOT NULL`,
    )
  ).rows[0]?.c;
  const totalCostUsdEstimate = Number(cost ?? '0');

  const decided = await count(
    `SELECT count(*)::text n FROM game_dossiers WHERE status IN ('approved','rejected','superseded')`,
  );
  const rejected = await count(
    `SELECT count(*)::text n FROM game_dossiers WHERE status='rejected'`,
  );
  const humanRejectionRate = decided ? rejected / decided : 0;

  return {
    jobFailures,
    deadLetters,
    sourceCoverage,
    unsupportedClaimRate,
    staleClaimCount,
    totalCostUsdEstimate,
    humanRejectionRate,
  };
}
