// durability.test.ts — the P0 exit-gate property that the spec cares about most: a captured
// source (and its queued job) must SURVIVE a process restart. We prove it with a file-backed
// embedded database: capture, close the DB (≈ process kill), reopen the same data dir, and assert
// the source and its durable worker_jobs row are still there in their pre-restart state.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';

test('P0 durability: a captured source + its queued job survive closing and reopening the DB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gios-ledger-'));
  let id: string;

  // --- session 1: capture, then "crash" (close the DB) ---
  {
    const d1 = await pgliteDb(dir);
    await migrateUp(d1);
    setDbHandle(d1);
    const r = await createSource({
      kind: 'url',
      url: 'https://example.com/durable',
      submittedBy: 'joel',
    });
    id = r.id;
    await d1.close(); // simulate process kill
  }

  // --- session 2: reopen the SAME data dir, assert nothing was lost ---
  {
    const d2 = await pgliteDb(dir);
    setDbHandle(d2);
    const src = await d2.query<{ state: string }>('SELECT state FROM source_items WHERE id = $1', [
      id,
    ]);
    assert.equal(src.rows.length, 1, 'the source survived the restart');
    assert.equal(src.rows[0].state, 'submitted');

    const job = await d2.query<{ status: string }>(
      'SELECT status FROM worker_jobs WHERE source_item_id = $1',
      [id],
    );
    assert.equal(job.rows.length, 1, 'the queued job survived the restart');
    assert.equal(job.rows[0].status, 'queued', 'still queued — durable work is never lost');

    setDbHandle(null);
    await d2.close();
  }

  rmSync(dir, { recursive: true, force: true });
});
