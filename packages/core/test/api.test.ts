// api.test.ts — the HTTP transport over the ledger, exercised against a real (embedded) database.
// This is task 0.9 ("POST /sources") proven end to end: a captured URL becomes a durable card
// reachable over HTTP, resubmission is idempotent, and unknown/empty inputs get honest status codes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { startServer, type RunningServer } from '../src/api/server.js';

let db: Db;
let server: RunningServer;
let base: string;

before(async () => {
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
  server = await startServer(0); // ephemeral port
  base = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await server.close();
  setDbHandle(null);
  await db.close();
});

test('GET /health returns ok', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const j = (await r.json()) as { ok: boolean; data: { status: string } };
  assert.equal(j.ok, true);
  assert.equal(j.data.status, 'ok');
});

test('CORS: the WebView cross-origin fetch is allowed (preflight + reflected origin)', async () => {
  // The desktop WebView fetches the core cross-origin with a Bearer header → a preflight must succeed,
  // or every request is blocked and the app shows "core unreachable". Regression guard for that.
  const dev = 'http://localhost:1420';
  const pre = await fetch(`${base}/sources`, {
    method: 'OPTIONS',
    headers: {
      origin: dev,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, content-type',
    },
  });
  assert.equal(pre.status, 204, 'preflight is answered');
  assert.equal(pre.headers.get('access-control-allow-origin'), dev, 'origin reflected');
  assert.match(
    pre.headers.get('access-control-allow-headers') ?? '',
    /authorization/i,
    'Authorization header is allowed',
  );

  // A normal response also carries the header so the WebView can read it.
  const h = await fetch(`${base}/health`, { headers: { origin: dev } });
  assert.equal(h.headers.get('access-control-allow-origin'), dev);

  // A non-loopback origin is NOT reflected (it can't read responses; the token is the real gate).
  const evil = await fetch(`${base}/health`, { headers: { origin: 'https://evil.example.com' } });
  assert.equal(
    evil.headers.get('access-control-allow-origin'),
    null,
    'foreign origin not reflected',
  );
});

test('POST /sources creates a durable card (201); GET returns it; resubmit is idempotent', async () => {
  const payload = JSON.stringify({
    kind: 'url',
    url: 'https://store.steampowered.com/app/3097560/',
  });
  const headers = { 'content-type': 'application/json' };

  const post = await fetch(`${base}/sources`, { method: 'POST', headers, body: payload });
  assert.equal(post.status, 201, 'capture returns 201 Created');
  const pj = (await post.json()) as {
    ok: boolean;
    data: { id: string; state: string };
    meta: { idempotent?: boolean };
  };
  assert.equal(pj.ok, true);
  assert.ok(pj.data.id, 'an id was assigned');
  assert.equal(pj.data.state, 'submitted');
  assert.equal(pj.meta.idempotent, false);
  const id = pj.data.id;

  const get = await fetch(`${base}/sources/${id}`);
  assert.equal(get.status, 200);
  const gj = (await get.json()) as { data: { id: string; state: string; jobs: unknown[] } };
  assert.equal(gj.data.id, id, 'GET returns the same source card');
  assert.equal(gj.data.state, 'submitted');
  assert.equal(gj.data.jobs.length, 1, 'the card shows its queued intake job');

  const again = await fetch(`${base}/sources`, { method: 'POST', headers, body: payload });
  assert.equal(again.status, 201);
  const aj = (await again.json()) as { data: { id: string }; meta: { idempotent?: boolean } };
  assert.equal(aj.meta.idempotent, true, 'resubmit is recognized as the same source');
  assert.equal(aj.data.id, id, 'no duplicate id');
});

test('GET /sources lists captured sources (Evidence Library)', async () => {
  await fetch(`${base}/sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', text: 'a studio note for the list view' }),
  });
  const r = await fetch(`${base}/sources?limit=50`);
  assert.equal(r.status, 200);
  const j = (await r.json()) as {
    ok: boolean;
    data: { sources: Array<{ id: string }>; count: number };
  };
  assert.equal(j.ok, true);
  assert.ok(j.data.count >= 1, 'at least the just-created source is listed');
  assert.ok(j.data.sources.every((s) => typeof s.id === 'string'));
});

test('GET /sources/{unknown} returns 404', async () => {
  const r = await fetch(`${base}/sources/00000000-0000-0000-0000-0000000000ff`);
  assert.equal(r.status, 404);
  const j = (await r.json()) as { ok: boolean; error: { code: string } };
  assert.equal(j.ok, false);
  assert.equal(j.error.code, 'NOT_FOUND');
});

test('POST /sources with an empty url returns 400 VALIDATION (never stored)', async () => {
  const r = await fetch(`${base}/sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'url', url: '   ' }),
  });
  assert.equal(r.status, 400);
  const j = (await r.json()) as { error: { code: string } };
  assert.equal(j.error.code, 'VALIDATION');
});

test('POST /games tracks a game by name (find-or-create); research then runs on it', async () => {
  const h = { 'content-type': 'application/json' };
  const post = await fetch(`${base}/games`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'Some Indie Game' }),
  });
  assert.equal(post.status, 201, 'tracking a new game returns 201');
  const j = (await post.json()) as { ok: boolean; data: { id: string; created: boolean } };
  assert.equal(j.ok, true);
  assert.ok(j.data.id, 'a game entity id was returned');
  assert.equal(j.data.created, true);
  const id = j.data.id;

  // Idempotent: the same name (any case) reuses the same entity.
  const again = await fetch(`${base}/games`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: 'some indie game' }),
  });
  const aj = (await again.json()) as { data: { id: string; created: boolean } };
  assert.equal(aj.data.id, id, 'same-name re-add reuses the entity');
  assert.equal(aj.data.created, false);

  // An empty name is rejected (never an unnamed game).
  const bad = await fetch(`${base}/games`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ name: '   ' }),
  });
  assert.equal(bad.status, 400);

  // Research now runs on the tracked game (it 404'd before the entity existed).
  const research = await fetch(`${base}/games/${id}/research`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({ mode: 'start' }),
  });
  assert.equal(research.status, 200, 'research dispatches on a name-tracked game');
});

test('unknown route returns 404', async () => {
  const r = await fetch(`${base}/does-not-exist`);
  assert.equal(r.status, 404);
});
