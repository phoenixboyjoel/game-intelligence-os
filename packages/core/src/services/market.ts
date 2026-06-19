/**
 * Market Signal Store (Phase 5 — 08-market-intelligence.md; PR-007). Market intelligence is HUMBLE:
 * every signal carries source + freshness + confidence, never invented certainty (§18 "Market
 * humility"). The store is APPEND-ONLY — the latest value is a query, never an UPDATE — so a refresh
 * adds a new observation and never erases old evidence (§19.1 Refresh contract).
 *
 * Public store signals and own-app private analytics are DISTINCT: a private (Steamworks) signal is
 * gated behind the `analytics:private:read` scope and only exists for owned apps (the §6/§10/§20
 * data wall). An evidence pack for a game the studio does not own never contains private signals.
 */
import { pool } from '../db/pool.js';
import type { DbConfidenceLabel, NaReasonCode } from '@gios/shared';

export const PRIVATE_ANALYTICS_SCOPE = 'analytics:private:read';

export type SignalClass =
  | 'identity'
  | 'attention'
  | 'store'
  | 'player'
  | 'launch'
  | 'comparable'
  | 'risk'
  | 'opportunity';

export interface RecordSignalInput {
  entityId: string;
  signalClass: SignalClass;
  metricKey: string;
  value: unknown; // numeric/text; null only with naReason
  unit?: string;
  confidence: DbConfidenceLabel; // humility: always present
  observedAt: Date; // when the metric value was true (freshness anchor)
  sourceItemId?: string; // PR-007 source — required for public signals
  sourceTier?: string;
  isPrivate?: boolean; // own-app Steamworks analytics
  isVolatile?: boolean;
  staleAfterDays?: number | null;
  naReason?: NaReasonCode;
  /** Caller's RBAC scopes — a private signal requires PRIVATE_ANALYTICS_SCOPE. */
  scopes?: string[];
}

export class MarketPolicyError extends Error {
  constructor(
    readonly code: 'MISSING_SOURCE' | 'MISSING_CONFIDENCE' | 'RBAC_DENIED',
    message: string,
  ) {
    super(message);
    this.name = 'MarketPolicyError';
  }
}

/**
 * Record a market signal. Enforces market humility (source + confidence present) and the public/
 * private wall (a private signal needs the private-analytics scope; a public signal needs a source).
 */
export async function recordSignal(input: RecordSignalInput): Promise<string> {
  if (!input.confidence)
    throw new MarketPolicyError('MISSING_CONFIDENCE', 'a signal must carry a confidence label');
  if (input.isPrivate) {
    if (!(input.scopes ?? []).includes(PRIVATE_ANALYTICS_SCOPE)) {
      throw new MarketPolicyError(
        'RBAC_DENIED',
        'private analytics require the analytics:private:read scope',
      );
    }
  } else if (!input.sourceItemId && input.confidence !== 'na') {
    // A non-NA public signal must cite a source (PR-007). NA-with-reason may stand sourceless.
    throw new MarketPolicyError('MISSING_SOURCE', 'a public market signal must cite a source');
  }
  const staleAfter =
    input.staleAfterDays != null
      ? new Date(input.observedAt.getTime() + input.staleAfterDays * 86400000)
      : null;
  const row = await pool.query<{ id: string }>(
    `INSERT INTO market_signals
       (subject_entity_id, signal_class, metric_key, value, unit, is_private, confidence, na_reason,
        source_item_id, source_tier, observed_at, last_checked_at, stale_after, is_volatile)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11, now(), $12, $13)
     RETURNING id`,
    [
      input.entityId,
      input.signalClass,
      input.metricKey,
      JSON.stringify(input.value ?? null),
      input.unit ?? null,
      input.isPrivate ?? false,
      input.confidence,
      input.naReason ?? null,
      input.sourceItemId ?? null,
      input.sourceTier ?? null,
      input.observedAt.toISOString(),
      staleAfter ? staleAfter.toISOString() : null,
      input.isVolatile ?? true,
    ],
  );
  return row.rows[0]!.id;
}

export interface MarketSignalView {
  id: string;
  signal_class: string;
  metric_key: string;
  value: unknown;
  confidence: string;
  is_private: boolean;
  source_item_id: string | null;
  observed_at: string;
  last_checked_at: string;
  stale_after: string | null;
  stale: boolean;
}

/**
 * Query signals for an entity. Private (own-app) signals are included ONLY when the caller holds the
 * private-analytics scope (the data wall, §10/§20). Every returned signal carries source/freshness/
 * confidence (market humility). The append-only history means stale rows remain visible, flagged.
 */
export async function getMarketSignals(
  entityId: string,
  opts: { scopes?: string[]; includeStale?: boolean } = {},
): Promise<MarketSignalView[]> {
  const allowPrivate = (opts.scopes ?? []).includes(PRIVATE_ANALYTICS_SCOPE);
  const rows = (
    await pool.query<MarketSignalView & { is_private: boolean }>(
      `SELECT id, signal_class, metric_key, value, confidence::text AS confidence, is_private,
              source_item_id, observed_at::text AS observed_at, last_checked_at::text AS last_checked_at,
              stale_after::text AS stale_after,
              (stale_after IS NOT NULL AND stale_after < now()) AS stale
         FROM market_signals
        WHERE subject_entity_id = $1
          AND ($2::boolean OR is_private = FALSE)
          AND ($3::boolean OR stale_after IS NULL OR stale_after >= now())
        ORDER BY observed_at DESC`,
      [entityId, allowPrivate, opts.includeStale ?? true],
    )
  ).rows;
  return rows;
}

export interface RecordComparableInput {
  subjectEntityId: string;
  comparableEntityId: string;
  similarityBasis: string; // §10: each comparable states WHY comparable
  differenceBasis: string; // ...and WHY NOT (production-scale/monetization/audience)
  comparableScore?: number;
  dimensionScores?: Record<string, unknown>;
  evidenceClaimIds?: string[];
}

/** Record a comparable cluster member. Both similarity AND difference basis are required (§24.1). */
export async function recordComparable(input: RecordComparableInput): Promise<string> {
  if (!input.similarityBasis.trim() || !input.differenceBasis.trim()) {
    throw new MarketPolicyError(
      'MISSING_CONFIDENCE',
      'a comparable must state both similarity and difference basis',
    );
  }
  const row = await pool.query<{ id: string }>(
    `INSERT INTO comparables
       (subject_entity_id, comparable_entity_id, comparable_score, dimension_scores, similarity_basis, difference_basis, evidence_claim_ids)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::uuid[])
     ON CONFLICT (subject_entity_id, comparable_entity_id) DO UPDATE
       SET comparable_score = EXCLUDED.comparable_score, dimension_scores = EXCLUDED.dimension_scores,
           similarity_basis = EXCLUDED.similarity_basis, difference_basis = EXCLUDED.difference_basis,
           -- accumulate (union) evidence; never drop a previously-cited claim (non-negotiable #5).
           evidence_claim_ids = (
             SELECT ARRAY(SELECT DISTINCT unnest(comparables.evidence_claim_ids || EXCLUDED.evidence_claim_ids))
           )
     RETURNING id`,
    [
      input.subjectEntityId,
      input.comparableEntityId,
      input.comparableScore ?? null,
      JSON.stringify(input.dimensionScores ?? {}),
      input.similarityBasis,
      input.differenceBasis,
      input.evidenceClaimIds ?? [],
    ],
  );
  return row.rows[0]!.id;
}

export interface ComparableView {
  id: string;
  comparable_entity_id: string;
  comparable_score: number | null;
  similarity_basis: string;
  difference_basis: string;
}

export async function getComparables(entityId: string): Promise<ComparableView[]> {
  return (
    await pool.query<ComparableView>(
      `SELECT id, comparable_entity_id, comparable_score, similarity_basis, difference_basis
         FROM comparables WHERE subject_entity_id = $1 ORDER BY comparable_score DESC NULLS LAST`,
      [entityId],
    )
  ).rows;
}
