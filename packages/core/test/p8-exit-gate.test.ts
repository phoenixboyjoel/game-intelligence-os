// p8-exit-gate.test.ts — the Phase-8 EXIT GATE ("The Product Surface"). Phase 8 makes the 5 stub
// screens real; this gate verifies the BACKEND each screen depends on is reachable over HTTP and that
// the deferred-from-P7 contradiction-resolution path actually works (the UI gate is the green
// tsc+vite build, which renders all 11 screens):
//
//   G1  the Tracked-Games catalog + by-game dossier lookup the spine UI needs (GET /games,
//       GET /games/{id}/dossier) return real data over HTTP after a single capture.
//   G2  the Projects registry round-trips over HTTP (POST /projects → GET /projects) so the catalogs
//       have a place to be populated from.
//   G3  a genuine CROSS-SOURCE CONTRADICTION finding (field_path=null — unreachable by claim-review)
//       is RESOLVED over HTTP via POST /verifier-findings/{id}/resolve, which also closes its
//       claim_contradictions edge (the P7-deferred gap, now closed).
//   G4  the live activity indicator + inspiration graph the shell/screens poll (GET /jobs/summary,
//       GET /inspiration-edges) return well-formed data over HTTP.
//
// Hermetic: embedded PGlite, no Docker, no live network/LLM. Driven through the real node:http server.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { drain, type Fetcher } from '../src/queue/worker.js';
import { startServer, type RunningServer } from '../src/api/server.js';
import { enqueueExpansion } from '../src/agents/source-expansion.js';
import { makeSteamFetcher } from '../src/adapters/steam.js';
import { makeWebArticleFetcher } from '../src/adapters/web-article.js';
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
// A web source that CONTRADICTS Steam on release_date (2023 vs Sep 2 2024) → a contradiction finding.
const WEB_CONFLICT = `<!doctype html><html><head><title>Liar's Bar</title>
<script type="application/ld+json">{"@type":"VideoGame","name":"Liar's Bar","datePublished":"2023-01-01"}</script>
</head><body>x</body></html>`;

const httpGet: HttpGet = async (url) => {
  if (/appdetails\?appids=700330/.test(url)) return { status: 200, text: STEAM_FIXTURE };
  if (/blog\.example\.com/.test(url)) return { status: 200, text: WEB_CONFLICT };
  return { status: 404, text: '{}' };
};

/** Steam + web only; IGDB (the auto-expansion cross-check) has no creds → blocked_auth (no conflict). */
function testFetcher(): Fetcher {
  const steam = makeSteamFetcher(httpGet);
  const web = makeWebArticleFetcher(httpGet);
  return async (payload) => {
    switch (String(payload.adapter)) {
      case 'steam_store':
        return steam(payload);
      case 'web_article':
        return web(payload);
      case 'igdb':
        return { ok: false, category: 'blocked_auth', message: 'no igdb creds in test' };
      default:
        return { ok: false, category: 'gone_or_malformed', message: 'no adapter' };
    }
  };
}

let db: Db;
let storeDir: string;
let server: RunningServer;
let base: string;
const fetcher = testFetcher();

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

async function captureSteamEntity(): Promise<string> {
  await api('POST', '/sources', {
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
  });
  await drain({ fetcher });
  return (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!.id;
}

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p8-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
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
});

beforeEach(async () => {
  await db.exec(
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_sources, claim_contradictions, game_dossiers, verifier_reports, verifier_findings, research_runs, projects, inspiration_edges RESTART IDENTITY CASCADE;',
  );
});

test('G1: Tracked-Games catalog + by-game dossier are reachable over HTTP', async () => {
  const entityId = await captureSteamEntity();

  const games = await api('GET', '/games');
  assert.equal(games.status, 200, 'GET /games ok');
  const row = (
    games.json.data.games as Array<{ id: string; claim_count: string; dossier_id: string | null }>
  ).find((g) => g.id === entityId);
  assert.ok(row, 'the captured game appears in the catalog');
  assert.ok(Number(row!.claim_count) > 0, 'the game shows a claim count');
  assert.ok(row!.dossier_id, 'the game shows a composed dossier');

  const dossier = await api('GET', `/games/${entityId}/dossier`);
  assert.equal(dossier.status, 200, 'GET /games/{id}/dossier ok');
  assert.ok(dossier.json.data.dossier_json?.sections, 'the dossier has rendered sections');
});

test('G2: the Projects registry round-trips over HTTP (register → list)', async () => {
  const reg = await api('POST', '/projects', { name: 'Furever Yours', engine: 'unity' });
  assert.equal(reg.status, 201, 'POST /projects accepted');
  assert.ok(reg.json.data.id, 'a project id is returned');
  assert.equal(reg.json.data.slug, 'furever-yours', 'a url-safe slug is derived');

  const list = await api('GET', '/projects');
  assert.equal(list.status, 200, 'GET /projects ok');
  const p = (list.json.data.projects as Array<{ id: string; engine: string }>).find(
    (x) => x.id === reg.json.data.id,
  );
  assert.ok(p, 'the registered project appears in the registry');
  assert.equal(p!.engine, 'unity');
});

test('G3: a cross-source contradiction finding resolves over HTTP and closes its edge', async () => {
  const entityId = await captureSteamEntity();
  // Add a source that contradicts Steam on release_date → an open contradiction + a critical finding.
  await enqueueExpansion(entityId, [
    {
      adapter: 'web_article',
      canonicalUrl: 'https://blog.example.com/liars-bar-2023',
      platform: 'web',
      sourceTier: 'tier_3',
    },
  ]);
  await drain({ fetcher });

  const openEdges = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claim_contradictions cc
         JOIN claims c ON c.id = cc.claim_id
        WHERE c.subject_entity_id=$1 AND cc.status='open'`,
      [entityId],
    )
  ).rows[0]!;
  assert.ok(Number(openEdges.n) >= 1, 'a cross-source contradiction edge was recorded');

  // The contradiction finding (field_path=null) shows in the queue but claim-review cannot reach it.
  const queue = await api('GET', '/verifier-queue');
  assert.equal(queue.status, 200);
  const finding = (queue.json.data.findings as Array<{ id: string; finding_type: string }>).find(
    (f) => f.finding_type === 'contradiction',
  );
  assert.ok(finding, 'the contradiction finding is in the verifier queue');

  // Resolve it by id over HTTP — this is the ONLY path that clears a contradiction; it must close the edge.
  const resolved = await api('POST', `/verifier-findings/${finding!.id}/resolve`, {
    reason: 'confirmed Sep 2 2024 against the Steam store; the blog date is wrong',
  });
  assert.equal(resolved.status, 200, 'finding resolved over HTTP');
  assert.ok(resolved.json.data.closed_contradictions >= 1, 'the contradiction edge was closed');

  const stillOpenFindings = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM verifier_findings WHERE finding_type='contradiction' AND status='open'`,
    )
  ).rows[0]!;
  assert.equal(Number(stillOpenFindings.n), 0, 'no open contradiction findings remain');
  const stillOpenEdges = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claim_contradictions cc
         JOIN claims c ON c.id = cc.claim_id
        WHERE c.subject_entity_id=$1 AND cc.status='open'`,
      [entityId],
    )
  ).rows[0]!;
  assert.equal(Number(stillOpenEdges.n), 0, 'the claim_contradictions edge is now resolved');

  // The override is audited (PR-009).
  const audit = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM audit_log WHERE target_kind='verifier_finding' AND action='override'`,
    )
  ).rows[0]!;
  assert.ok(Number(audit.n) >= 1, 'the resolution wrote an override audit record');
});

test('G4: the live activity indicator + inspiration graph endpoints are reachable over HTTP', async () => {
  await captureSteamEntity();
  const jobs = await api('GET', '/jobs/summary');
  assert.equal(jobs.status, 200, 'GET /jobs/summary ok');
  assert.equal(typeof jobs.json.data.active, 'number', 'active is a number');
  assert.equal(typeof jobs.json.data.queued, 'number', 'queued is a number');

  const edges = await api('GET', '/inspiration-edges');
  assert.equal(edges.status, 200, 'GET /inspiration-edges ok');
  assert.ok(Array.isArray(edges.json.data.edges), 'edges is a list');
});
