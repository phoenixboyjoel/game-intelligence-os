// ledger.test.ts — the Phase-0 evidence-ledger contract, exercised end to end against an embedded
// PostgreSQL (PGlite) with the real migrations applied. No Docker, no server, no LLM.
//
// Proves the PR-001 ordering ("a source_item exists immediately"), idempotent re-submission
// (15-job-queue §3.2), the conservative privacy defaults (13-security §4.2), and that capture
// enqueues exactly the smallest safe next job (intake_classify) into the durable worker_jobs queue.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';

let db: Db;

before(async () => {
  db = await pgliteDb(); // in-memory embedded Postgres
  await migrateUp(db); // apply the full schema
  setDbHandle(db); // route @gios/core's pool at the embedded DB
});

after(async () => {
  setDbHandle(null);
  await db.close();
});

test("PR-001: a source_item exists immediately, in 'submitted', with one intake job queued", async () => {
  const r = await createSource({
    kind: 'url',
    url: 'https://store.steampowered.com/app/3097560/',
    submittedBy: 'joel',
  });
  assert.ok(r.id, 'an immutable id was assigned at capture');
  assert.equal(r.state, 'submitted', 'first intake state');
  assert.equal(r.idempotent, false, 'a fresh capture is not idempotent-hit');
  assert.equal(r.jobs.length, 1, 'exactly one next job');
  assert.equal(r.jobs[0].type, 'intake_classify', 'the smallest safe next step');

  const row = await db.query<{ state: string }>('SELECT state FROM source_items WHERE id = $1', [
    r.id,
  ]);
  assert.equal(row.rows.length, 1, 'the row is durably in the ledger');
  assert.equal(row.rows[0].state, 'submitted');

  const job = await db.query<{ status: string; lane: string }>(
    'SELECT status, lane FROM worker_jobs WHERE source_item_id = $1',
    [r.id],
  );
  assert.equal(job.rows.length, 1, 'a durable worker_jobs row was enqueued');
  assert.equal(job.rows[0].status, 'queued');
  assert.equal(job.rows[0].lane, 'manual', 'interactive paste -> manual priority lane');
});

test('idempotent resubmit of the same URL returns the existing source, no duplicate row', async () => {
  const a = await createSource({
    kind: 'url',
    url: 'https://example.com/game',
    submittedBy: 'joel',
  });
  const b = await createSource({
    kind: 'url',
    url: 'https://example.com/game',
    submittedBy: 'joel',
  });
  assert.equal(a.idempotent, false);
  assert.equal(b.idempotent, true, 'second submit is recognized as the same source');
  assert.equal(a.id, b.id, 'same canonical source -> same id');

  const n = await db.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM source_items WHERE canonical_url = $1',
    ['https://example.com/game'],
  );
  assert.equal(n.rows[0].n, '1', 'no catalog pollution');
});

test('privacy defaults are conservative: url/note -> metadata_only; local_path -> local_only', async () => {
  const url = await createSource({
    kind: 'url',
    url: 'https://example.com/p',
    submittedBy: 'joel',
  });
  assert.equal(url.privacyMode, 'metadata_only');

  const note = await createSource({
    kind: 'note',
    text: 'co-op horror pacing idea',
    submittedBy: 'joel',
  });
  assert.equal(note.privacyMode, 'metadata_only');

  const lp = await createSource({
    kind: 'local_path',
    localPath: 'C:/proj/furever-yours',
    contentHash: 'h-abc',
    submittedBy: 'joel',
  });
  assert.equal(
    lp.privacyMode,
    'local_only',
    'private local content is local-only by default (PR-005)',
  );
});

test('storability: empty input is rejected and never stored (the ONLY rejection at capture)', async () => {
  await assert.rejects(
    () => createSource({ kind: 'url', url: '   ', submittedBy: 'joel' }),
    /empty/i,
  );
  await assert.rejects(
    () => createSource({ kind: 'note', text: '', submittedBy: 'joel' }),
    /empty/i,
  );
});
