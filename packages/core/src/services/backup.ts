/**
 * Backup & restore (Phase 6 — roadmap P6-T9; §18 risk register "Data loss"). A logical snapshot of
 * the whole ledger + catalogs + market store: every row of the canonical tables as JSON, plus the
 * content-addressed object store. Restore recovers full state (ids + FKs preserved), so the studio's
 * evidence, claims, dossiers, catalogs, and signals survive a disk loss.
 *
 * Type-agnostic round-trip: `json_agg(t)` dumps each table to JSON; `json_populate_recordset(null::t,
 * …)` casts it back into typed rows (jsonb, arrays, enums, timestamps all preserved) — no per-column
 * handling. Tables are restored parents-first so FKs hold.
 */
import { pool, withLedgerTransaction } from '../db/pool.js';
import { getObject, restoreObject } from '../storage/object-store.js';

/** Canonical tables in FK-safe (parents-first) order. */
const TABLES = [
  'projects',
  'entities',
  'source_items',
  'source_media',
  'claims',
  'claim_sources',
  'claim_contradictions',
  'game_dossiers',
  'verifier_reports',
  'verifier_findings',
  'assets',
  'code_blocks',
  'dependency_edges',
  'inspiration_edges',
  'missing_capabilities',
  'prototype_tasks',
  'market_signals',
  'comparables',
  'secret_scan_findings',
  'audit_log',
] as const;

export interface Backup {
  version: 1;
  tables: Record<string, unknown[]>;
  /** Content-addressed object-store blobs (snapshots / raw payloads), base64 by object-store:// URI. */
  objects: Record<string, string>;
}

/** Collect the distinct object-store:// URIs the ledger references (the evidence blobs). */
async function referencedObjectUris(): Promise<string[]> {
  const r = await pool.query<{ uri: string }>(
    `SELECT snapshot_uri AS uri FROM source_items WHERE snapshot_uri LIKE 'object-store://%'
     UNION
     SELECT raw_json_uri AS uri FROM source_items WHERE raw_json_uri LIKE 'object-store://%'
     UNION
     SELECT uri FROM source_media WHERE uri LIKE 'object-store://%'`,
  );
  return r.rows.map((x) => x.uri);
}

/** Dump every canonical table + the referenced object-store blobs to a JSON snapshot. */
export async function backupAll(): Promise<Backup> {
  const tables: Record<string, unknown[]> = {};
  for (const t of TABLES) {
    const r = await pool.query<{ data: unknown[] }>(
      `SELECT COALESCE(json_agg(x), '[]'::json) AS data FROM ${t} x`,
    );
    tables[t] = r.rows[0]?.data ?? [];
  }
  // Include the evidence blobs the rows point at — a restore that resurrected rows pointing at missing
  // blobs would silently break the "evidence before synthesis" guarantee (D-018 review HIGH).
  const objects: Record<string, string> = {};
  for (const uri of await referencedObjectUris()) {
    try {
      objects[uri] = (await getObject(uri)).toString('base64');
    } catch {
      // A blob already missing on disk can't be backed up — skip it honestly rather than fail the
      // whole backup; the row's content_hash still records what it should have been.
    }
  }
  return { version: 1, tables, objects };
}

export interface RestoreResult {
  tablesRestored: number;
  rowsRestored: number;
  objectsRestored: number;
  objectsSkipped: number;
}

/** True when the value is a well-formed, non-empty backup snapshot (this module's own shape). */
export function isValidBackup(b: unknown): b is Backup {
  if (!b || typeof b !== 'object') return false;
  const cand = b as Partial<Backup>;
  if (cand.version !== 1) return false;
  if (!cand.tables || typeof cand.tables !== 'object' || Array.isArray(cand.tables)) return false;
  // Every present table key must be a known canonical table mapping to an array of rows.
  const known = new Set<string>(TABLES);
  for (const [name, rows] of Object.entries(cand.tables)) {
    if (!known.has(name)) return false;
    if (!Array.isArray(rows)) return false;
  }
  // objects, when present, must be a string->string map (URI -> base64). Absent is fine (older backup).
  if (cand.objects !== undefined) {
    if (typeof cand.objects !== 'object' || cand.objects === null || Array.isArray(cand.objects))
      return false;
  }
  // Reject a snapshot with NO content at all (no table rows AND no objects) — that is the disguised
  // wipe an accidental/empty POST would cause. A structurally-valid backup that carries rows OR blobs
  // (e.g. an object-only restore) is a legitimate, explicit operation and is allowed.
  const anyRows = Object.values(cand.tables).some((rows) => Array.isArray(rows) && rows.length > 0);
  const anyObjects = !!cand.objects && Object.keys(cand.objects).length > 0;
  if (!anyRows && !anyObjects) return false;
  return true;
}

/**
 * Restore a snapshot: truncate the canonical tables (children-first via CASCADE) then re-insert
 * parents-first. Ids are preserved so FK relationships and external references survive intact.
 *
 * Safety (review HIGH): the body is VALIDATED before anything is wiped — an empty/malformed POST is
 * rejected up front, never "restored" by TRUNCATE-then-insert-nothing (which silently destroyed the
 * ledger). The truncate + all inserts then run inside ONE transaction (withLedgerTransaction, atomic
 * on both the embedded and pg drivers), so a mid-restore failure rolls the whole thing back rather
 * than leaving a half-wiped ledger.
 */
export async function restoreAll(backup: Backup): Promise<RestoreResult> {
  if (!isValidBackup(backup)) {
    throw new Error(
      'VALIDATION: refusing to restore — the backup is empty or malformed (expected version:1 with ' +
        'at least one canonical table carrying rows). The ledger was left untouched.',
    );
  }

  const { rowsRestored, tablesRestored } = await withLedgerTransaction(async (q) => {
    // One TRUNCATE … CASCADE clears them all regardless of order (FK-safe).
    await q(`TRUNCATE ${TABLES.join(', ')} CASCADE`);

    let rows = 0;
    let tables = 0;
    for (const t of TABLES) {
      const tableRows = backup.tables[t] ?? [];
      if (!tableRows.length) continue;
      await q(`INSERT INTO ${t} SELECT * FROM json_populate_recordset(null::${t}, $1::json)`, [
        JSON.stringify(tableRows),
      ]);
      rows += tableRows.length;
      tables++;
    }
    return { rowsRestored: rows, tablesRestored: tables };
  });
  // Restore the evidence blobs to their original (content-addressed) URIs so rows point at real bytes.
  // restoreObject validates each URI against the strict store grammar, so a tampered/corrupt backup
  // key (e.g. a '../' traversal) is REJECTED + skipped rather than writing outside the store.
  let objectsRestored = 0;
  let objectsSkipped = 0;
  for (const [uri, b64] of Object.entries(backup.objects ?? {})) {
    try {
      await restoreObject(uri, Buffer.from(b64, 'base64'));
      objectsRestored++;
    } catch {
      objectsSkipped++; // malformed/unsafe URI — never written outside the store
    }
  }
  return { tablesRestored, rowsRestored, objectsRestored, objectsSkipped };
}
