/**
 * Export service (Phase 6 — §18 Export DoD: "Dossier export includes evidence table and
 * bibliography"; roadmap P6-T7). Produces a self-contained export of an approved dossier (or a
 * market pack) carrying its full provenance: the evidence table and a bibliography of every cited
 * source. Nothing is invented — the bibliography is exactly the source_items the dossier's claims
 * cite, so an exported dossier remains auditable off-machine.
 */
import { pool } from '../db/pool.js';

export interface BibliographyEntry {
  source_id: string;
  title: string | null;
  canonical_url: string | null;
  source_tier: string | null;
  fetched_at: string | null;
}

export interface DossierExport {
  dossier_id: string;
  game_id: string;
  version: number;
  status: string;
  dossier: unknown;
  verifier_report: unknown;
  evidence_table: unknown[];
  bibliography: BibliographyEntry[];
}

/** Export a dossier with its evidence table + a bibliography of every cited source (§18). */
export async function exportDossier(dossierId: string): Promise<DossierExport | null> {
  const row = (
    await pool.query<{
      game_id: string;
      version: number;
      status: string;
      dossier_json: { evidence_table?: unknown[] };
      verifier_report: unknown;
    }>(
      `SELECT game_id, version, status, dossier_json, verifier_report FROM game_dossiers WHERE id = $1`,
      [dossierId],
    )
  ).rows[0];
  if (!row) return null;

  const evidence = Array.isArray(row.dossier_json.evidence_table)
    ? row.dossier_json.evidence_table
    : [];
  const sourceIds = [
    ...new Set(
      evidence
        .map((e) =>
          e && typeof e === 'object' ? (e as { source_id?: string }).source_id : undefined,
        )
        .filter((s): s is string => typeof s === 'string'),
    ),
  ];

  const bibliography = sourceIds.length
    ? (
        await pool.query<BibliographyEntry>(
          `SELECT id AS source_id, title, canonical_url, source_tier::text AS source_tier, fetched_at::text AS fetched_at
             FROM source_items WHERE id = ANY($1::uuid[]) ORDER BY source_tier, title`,
          [sourceIds],
        )
      ).rows
    : [];

  return {
    dossier_id: dossierId,
    game_id: row.game_id,
    version: row.version,
    status: row.status,
    dossier: row.dossier_json,
    verifier_report: row.verifier_report,
    evidence_table: evidence,
    bibliography,
  };
}

export interface MarketPackExport {
  entity_id: string;
  signals: unknown[];
  comparables: unknown[];
  bibliography: BibliographyEntry[];
}

/**
 * Export a market pack (§22 market-pack export): the entity's PUBLIC signals + comparables + the
 * bibliography of sources behind them. Private (own-app) signals are excluded — an export leaves the
 * machine, so it never carries private analytics (the §10/§20 data wall).
 */
export async function exportMarketPack(entityId: string): Promise<MarketPackExport> {
  const signals = (
    await pool.query<Record<string, unknown>>(
      `SELECT signal_class, metric_key, value, confidence::text AS confidence, source_item_id,
              observed_at::text AS observed_at, stale_after::text AS stale_after
         FROM market_signals WHERE subject_entity_id = $1 AND is_private = FALSE
        ORDER BY observed_at DESC`,
      [entityId],
    )
  ).rows;
  const comparables = (
    await pool.query<Record<string, unknown>>(
      `SELECT comparable_entity_id, comparable_score, similarity_basis, difference_basis
         FROM comparables WHERE subject_entity_id = $1`,
      [entityId],
    )
  ).rows;
  const sourceIds = [
    ...new Set(
      signals.map((s) => s.source_item_id).filter((s): s is string => typeof s === 'string'),
    ),
  ];
  const bibliography = sourceIds.length
    ? (
        await pool.query<BibliographyEntry>(
          `SELECT id AS source_id, title, canonical_url, source_tier::text AS source_tier, fetched_at::text AS fetched_at
             FROM source_items WHERE id = ANY($1::uuid[])`,
          [sourceIds],
        )
      ).rows
    : [];
  return { entity_id: entityId, signals, comparables, bibliography };
}
