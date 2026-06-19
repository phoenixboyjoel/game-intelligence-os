// worker.test.ts — the Phase-0 worker + fetch state machine, against an embedded DB.
//
// Proves the gate property the spec cares about most after "capture never lost": a FORCED FETCH
// FAILURE leaves the source card present and correctly labeled (failed_retryable / failed_terminal),
// never deleted — and a terminal failure is dead-lettered with its payload preserved. Also proves
// deterministic intake classification (no LLM) and content-addressed snapshot storage.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain, type Fetcher } from '../src/queue/worker.js';
import { getObject } from '../src/storage/object-store.js';

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-objstore-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
});

after(async () => {
  setDbHandle(null);
  await db.close();
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env.GIOS_OBJECT_STORE_DIR;
});

// Fresh ledger per test so idempotency keys never collide across scenarios.
beforeEach(async () => {
  await db.exec('TRUNCATE worker_jobs, dead_letter, source_items RESTART IDENTITY CASCADE;');
});

async function sourceRow(id: string) {
  const r = await db.query<{
    id: string;
    state: string;
    platform: string | null;
    source_tier: string | null;
    access_status: string | null;
    snapshot_uri: string | null;
    content_hash: string | null;
    last_error: unknown;
  }>(
    `SELECT id, state, platform, source_tier, access_status, snapshot_uri, content_hash, last_error
       FROM source_items WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

const okFetcher: Fetcher = async () => ({
  ok: true,
  snapshot: { content: '<html><title>Steam page snapshot</title></html>', ext: 'html' },
});

test('intake classifies a Steam URL deterministically, then a successful fetch stores a snapshot', async () => {
  const { id } = await createSource({
    kind: 'url',
    url: 'https://store.steampowered.com/app/3097560/',
    submittedBy: 'joel',
  });

  const results = await drain({ fetcher: okFetcher });
  assert.ok(
    results.some((r) => r.jobType === 'intake_classify'),
    'intake ran',
  );
  assert.ok(
    results.some((r) => r.jobType === 'fetch' && r.jobStatus === 'completed'),
    'fetch ran',
  );

  const row = await sourceRow(id);
  assert.equal(row?.platform, 'steam', 'classified as steam');
  assert.equal(row?.source_tier, 'tier_1', 'official store → tier_1');
  assert.equal(row?.state, 'fetched');
  assert.equal(row?.access_status, 'fetched');
  assert.ok(row?.snapshot_uri, 'a snapshot URI was stored');
  assert.ok(row?.content_hash, 'a content hash was recorded');

  const snapshot = await getObject(row!.snapshot_uri!);
  assert.match(snapshot.toString('utf8'), /Steam page snapshot/, 'the snapshot bytes round-trip');
});

test('a forced RETRYABLE fetch failure labels the source failed_retryable but never deletes it', async () => {
  const failing: Fetcher = async () => ({
    ok: false,
    category: 'network_timeout',
    message: 'timed out',
  });
  const { id } = await createSource({
    kind: 'url',
    url: 'https://example.com/flaky',
    submittedBy: 'joel',
  });

  await drain({ fetcher: failing });

  const row = await sourceRow(id);
  assert.ok(row, 'the source row STILL EXISTS after a fetch failure');
  assert.equal(row?.state, 'failed_retryable', 'source is labeled, not lost');
  assert.equal(row?.access_status, 'failed_retryable');
  assert.ok(row?.last_error, 'the failure reason is recorded on the source');

  const job = await db.query<{ status: string; not_before: string | null }>(
    `SELECT status, not_before FROM worker_jobs WHERE job_type = 'fetch' AND source_item_id = $1`,
    [id],
  );
  assert.equal(job.rows[0]?.status, 'failed_retryable', 'the job is scheduled to retry');
  assert.ok(job.rows[0]?.not_before, 'a backoff time was set');
});

test('a forced TERMINAL fetch failure labels the source failed_terminal and dead-letters the job', async () => {
  const dead: Fetcher = async () => ({
    ok: false,
    category: 'gone_or_malformed',
    message: '404 gone',
  });
  const { id } = await createSource({
    kind: 'url',
    url: 'https://example.com/gone',
    submittedBy: 'joel',
  });

  await drain({ fetcher: dead });

  const row = await sourceRow(id);
  assert.ok(row, 'the source row STILL EXISTS after a terminal failure');
  assert.equal(row?.state, 'failed_terminal');

  const dlq = await db.query<{ error_category: string; next_action: string }>(
    `SELECT error_category, next_action FROM dead_letter WHERE source_item_id = $1`,
    [id],
  );
  assert.equal(dlq.rows.length, 1, 'a dead-letter row preserves the failed job');
  assert.equal(dlq.rows[0]?.error_category, 'gone_or_malformed');
});

test('a note is classified and resolved without a fetch (it carries its own content)', async () => {
  const { id } = await createSource({
    kind: 'note',
    text: 'co-op horror pacing idea',
    submittedBy: 'joel',
  });
  await drain({ fetcher: okFetcher });
  const row = await sourceRow(id);
  assert.equal(row?.platform, 'note');
  assert.equal(row?.state, 'resolved', 'a note needs no fetch');
  const fetchJobs = await db.query(
    `SELECT 1 FROM worker_jobs WHERE job_type='fetch' AND source_item_id=$1`,
    [id],
  );
  assert.equal(fetchJobs.rows.length, 0, 'no fetch job enqueued for a note');
});

test("with no adapter configured (bare Phase 0), a classified URL rests at 'queued' — no dangling fetch", async () => {
  const { id } = await createSource({
    kind: 'url',
    url: 'https://example.com/later',
    submittedBy: 'joel',
  });
  await drain(); // no fetcher → intake does not enqueue a fetch
  const row = await sourceRow(id);
  assert.equal(row?.state, 'queued', 'classified and parked, awaiting a P1 adapter');
  const fetchJobs = await db.query(
    `SELECT 1 FROM worker_jobs WHERE job_type='fetch' AND source_item_id=$1`,
    [id],
  );
  assert.equal(fetchJobs.rows.length, 0, 'no fetch enqueued without an adapter');
});
