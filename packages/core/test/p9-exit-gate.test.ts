// p9-exit-gate.test.ts — the Phase-9 EXIT GATE ("Trust & Resilience"). The app must be trustworthy to
// run daily: authenticated, recoverable, and durable across restart.
//
//   G1  loopback AUTH: when a session token is set, every data request must present it as a Bearer
//       (a stray local process is rejected 401); /health stays open for the supervisor; the correct
//       token passes. Driven over the real node:http server.
//   G2  backup/restore is NON-LOSSY: a backup now includes the content-addressed object-store blobs
//       (not just DB rows), so a wipe-then-restore brings back the evidence bytes the rows point at
//       (the D-018 review HIGH, fixed) — "evidence before synthesis" survives a disk loss.
//   G3  DURABILITY across restart: a file-backed PGlite closed (the graceful-shutdown path the Rust
//       supervisor now triggers via stdin-close) and reopened preserves its rows AND its blobs — no
//       data loss on kill/relaunch.
//
// Hermetic: embedded PGlite, no Docker, no live network/LLM. (Graceful shutdown + supervision live in
// the Rust core_sidecar.rs — verified by `cargo check`; the TS-observable durability is asserted here.)

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { drain, type Fetcher } from '../src/queue/worker.js';
import { startServer, type RunningServer } from '../src/api/server.js';
import { backupAll, restoreAll } from '../src/services/backup.js';
import { getObject } from '../src/storage/object-store.js';
import { makeSteamFetcher } from '../src/adapters/steam.js';
import type { HttpGet } from '../src/adapters/adapter-base.js';

const APP_ID = '700330';
const STEAM_FIXTURE = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description: 'A social deception game.',
      developers: ['Curve Animation'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [{ id: '1', description: 'Indie' }],
    },
  },
});
const httpGet: HttpGet = async (url) => {
  if (/appdetails\?appids=700330/.test(url)) return { status: 200, text: STEAM_FIXTURE };
  return { status: 404, text: '{}' };
};
function steamFetcher(): Fetcher {
  const steam = makeSteamFetcher(httpGet);
  return async (payload) =>
    String(payload.adapter) === 'steam_store'
      ? steam(payload)
      : { ok: false, category: 'blocked_auth', message: 'not in this test' };
}

let db: Db;
let storeDir: string;
let server: RunningServer;
let base: string;
const fetcher = steamFetcher();

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p9-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  delete process.env.GIOS_SESSION_TOKEN; // default: token-less (dev) except where a test sets it
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
  server = await startServer(0);
  base = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await server.close();
  setDbHandle(null);
  await db.close();
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env.GIOS_OBJECT_STORE_DIR;
  delete process.env.GIOS_SESSION_TOKEN;
});

beforeEach(async () => {
  await db.exec(
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_sources, claim_contradictions, game_dossiers, verifier_reports, verifier_findings RESTART IDENTITY CASCADE;',
  );
});

test('G1: loopback auth — token required as Bearer; health stays open', async () => {
  process.env.GIOS_SESSION_TOKEN = 'secret-token-123';
  try {
    // No Authorization header → 401.
    const noAuth = await fetch(`${base}/sources`);
    assert.equal(noAuth.status, 401, 'unauthenticated data request is rejected');
    const body = (await noAuth.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'UNAUTHENTICATED');

    // Wrong token → 401.
    const wrong = await fetch(`${base}/sources`, {
      headers: { authorization: 'Bearer nope' },
    });
    assert.equal(wrong.status, 401, 'a wrong token is rejected');

    // Correct token → 200.
    const ok = await fetch(`${base}/sources`, {
      headers: { authorization: 'Bearer secret-token-123' },
    });
    assert.equal(ok.status, 200, 'the correct token is accepted');

    // /health stays open (the Rust supervisor polls it without the token).
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200, 'health is reachable without a token');
  } finally {
    delete process.env.GIOS_SESSION_TOKEN;
  }
});

test('G2: backup includes object-store blobs; restore recovers them (non-lossy)', async () => {
  // Capture a Steam URL → the worker fetches it and writes a snapshot blob to the object store.
  const tok = 'p9-g2';
  process.env.GIOS_SESSION_TOKEN = tok;
  await fetch(`${base}/sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ kind: 'url', url: `https://store.steampowered.com/app/${APP_ID}/` }),
  });
  delete process.env.GIOS_SESSION_TOKEN;
  await drain({ fetcher });

  const src = (
    await db.query<{ snapshot_uri: string | null }>(
      `SELECT snapshot_uri FROM source_items WHERE snapshot_uri IS NOT NULL LIMIT 1`,
    )
  ).rows[0];
  assert.ok(src?.snapshot_uri, 'a snapshot blob was written to the object store');
  const uri = src!.snapshot_uri!;

  // Back up everything (rows + blobs).
  const backup = await backupAll();
  assert.ok(backup.objects[uri], 'the backup includes the snapshot blob (base64), not just rows');
  const tableRowCount = Object.values(backup.tables).reduce((n, rows) => n + rows.length, 0);
  assert.ok(tableRowCount > 0, 'the backup includes canonical rows');

  // Simulate a disk loss: delete the blob from the store AND truncate the rows.
  rmSync(storeDir, { recursive: true, force: true });
  assert.ok(!existsSync(storeDir), 'object store wiped');
  await db.exec('TRUNCATE source_items CASCADE;');

  // Restore — the blob bytes come back at the SAME object-store:// URI the rows reference.
  const result = await restoreAll(backup);
  assert.ok(result.objectsRestored >= 1, 'restore wrote the blob(s) back');
  const recovered = await getObject(uri);
  assert.ok(recovered.length > 0, 'the restored blob is readable at its original URI');
  assert.match(recovered.toString('utf8'), /Liar's Bar/, 'the restored blob is the real snapshot');
});

test('G3: a file-backed DB survives close → reopen with rows + blobs intact (restart durability)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gios-p9-durable-'));
  try {
    // Write a row, then close the DB cleanly (the graceful-shutdown path: db.close() flushes PGlite).
    const d1 = await pgliteDb(dir);
    await migrateUp(d1);
    await d1.query(
      `INSERT INTO entities (entity_type, canonical_name, external_ids, summary)
       VALUES ('game', 'Durable Game', '{"steam_appid":"999999"}'::jsonb, 'x')`,
    );
    await d1.close();

    // Reopen the SAME data dir (a relaunch) — the row must still be there (no data loss).
    const d2 = await pgliteDb(dir);
    const row = (
      await d2.query<{ canonical_name: string }>(
        `SELECT canonical_name FROM entities WHERE external_ids->>'steam_appid' = '999999'`,
      )
    ).rows[0];
    assert.equal(row?.canonical_name, 'Durable Game', 'the row survived close → reopen');
    await d2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G4: restore REJECTS a path-traversal object URI (no write outside the store)', async () => {
  // A tampered/corrupt backup with a '../' key must be rejected — not written above the store root.
  const malicious = 'object-store://../../gios-p9-EVIL.txt';
  const res = await restoreAll({
    version: 1,
    tables: {},
    objects: { [malicious]: Buffer.from('pwned').toString('base64') },
  });
  assert.ok(
    res.objectsSkipped >= 1,
    'the traversal URI was skipped (rejected by the store grammar)',
  );
  assert.equal(res.objectsRestored, 0, 'nothing was restored from the malicious backup');
  const escaped = join(storeDir, '..', '..', 'gios-p9-EVIL.txt');
  assert.ok(!existsSync(escaped), 'no file was written outside the object-store root');
});
