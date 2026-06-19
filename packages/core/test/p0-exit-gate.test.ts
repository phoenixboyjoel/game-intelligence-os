// p0-exit-gate.test.ts — the Phase-0 EXIT GATE as one executable checklist (roadmap doc 16 §"EXIT
// GATE P0"). When this is green, Phase 0 is done and Phase 1 (first adapter, first LLM) may begin.
//
// The gate (from the spec's Final Build Philosophy — "a reliable evidence ledger that never loses a
// source"):
//   G1  a captured URL creates a source_item instantly, in 'submitted'
//   G2  the deterministic intake worker classifies it (no LLM) and parks it at 'queued'
//   G3  a FORCED fetch failure leaves the source present and correctly labeled — never deleted
//   G4  idempotent resubmit finds the existing source (no catalog pollution)
//   G5  the source AND its durable job survive a process restart (DB close + reopen)
//
// Everything runs against a file-backed embedded PostgreSQL (PGlite) — no Docker, no server, no LLM.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain, type Fetcher } from '../src/queue/worker.js';

let dbDir: string;
let storeDir: string;
let db: Db;

before(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'gios-p0-db-'));
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p0-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  db = await pgliteDb(dbDir); // file-backed so G5 can reopen it
  await migrateUp(db);
  setDbHandle(db);
});

after(async () => {
  setDbHandle(null);
  try {
    await db.close();
  } catch {
    /* may already be closed by G5 */
  }
  rmSync(dbDir, { recursive: true, force: true });
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env.GIOS_OBJECT_STORE_DIR;
});

async function state(id: string): Promise<string | undefined> {
  const r = await db.query<{ state: string }>('SELECT state FROM source_items WHERE id = $1', [id]);
  return r.rows[0]?.state;
}

test("G1: a captured URL creates a source_item instantly in 'submitted'", async () => {
  const r = await createSource({
    kind: 'url',
    url: 'https://store.steampowered.com/app/3097560/',
    submittedBy: 'joel',
  });
  assert.ok(r.id);
  assert.equal(r.state, 'submitted');
  assert.equal(
    await state(r.id),
    'submitted',
    'the row is durably present the instant capture returns',
  );
});

test("G2: the intake worker classifies deterministically (no LLM) and parks at 'queued'", async () => {
  const r = await createSource({
    kind: 'url',
    url: 'https://itch.io/games/some-game',
    submittedBy: 'joel',
  });
  await drain(); // no fetcher → bare Phase-0 intake only
  assert.equal(await state(r.id), 'queued');
  const row = await db.query<{ platform: string | null }>(
    'SELECT platform FROM source_items WHERE id = $1',
    [r.id],
  );
  assert.equal(row.rows[0]?.platform, 'itch', 'classified from the URL, deterministically');
});

test('G3: a forced fetch failure leaves the source present and labeled — never lost', async () => {
  const failing: Fetcher = async () => ({
    ok: false,
    category: 'gone_or_malformed',
    message: '404',
  });
  const r = await createSource({
    kind: 'url',
    url: 'https://example.com/dead-link',
    submittedBy: 'joel',
  });
  await drain({ fetcher: failing });
  const s = await state(r.id);
  assert.ok(s, 'the source row STILL EXISTS after the failure');
  assert.equal(s, 'failed_terminal', 'labeled with the failure, not silently dropped');
});

test('G4: idempotent resubmit finds the existing source (no duplicate)', async () => {
  const url = 'https://store.steampowered.com/app/9999999/';
  const a = await createSource({ kind: 'url', url, submittedBy: 'joel' });
  const b = await createSource({ kind: 'url', url, submittedBy: 'joel' });
  assert.equal(b.idempotent, true);
  assert.equal(a.id, b.id);
  const n = await db.query<{ n: string }>(
    'SELECT count(*)::text n FROM source_items WHERE canonical_url = $1',
    [url],
  );
  assert.equal(n.rows[0]?.n, '1');
});

test('G5: the source and its durable job survive a process restart (DB close + reopen)', async () => {
  // Capture + classify so a worker_jobs row exists, then 'crash'.
  const r = await createSource({
    kind: 'url',
    url: 'https://example.com/survives-restart',
    submittedBy: 'joel',
  });
  await drain(); // classify (parks at queued); leaves the intake job completed + source row durable
  await db.close();

  // Reopen the SAME data dir — nothing should be lost.
  db = await pgliteDb(dbDir);
  setDbHandle(db);
  const src = await db.query<{ state: string }>('SELECT state FROM source_items WHERE id = $1', [
    r.id,
  ]);
  assert.equal(src.rows.length, 1, 'the source survived the restart');
  const jobs = await db.query<{ status: string }>(
    'SELECT status FROM worker_jobs WHERE source_item_id = $1',
    [r.id],
  );
  assert.ok(jobs.rows.length >= 1, 'its durable job(s) survived the restart');
});
