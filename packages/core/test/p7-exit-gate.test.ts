// p7-exit-gate.test.ts — the Phase-7 EXIT GATE ("Activate the Loop") as one executable checklist.
// Phase 7 closes the gap between "green at the test level" and "reachable from the app over HTTP":
//
//   G1  ONE captured link auto-expands into a MULTI-SOURCE dossier (≥2 tiers) with NO manual
//       enqueueExpansion — the live entity-resolver now plans+enqueues Source Expansion itself.
//   G2  POST /settings/providers round-trips OVER HTTP and NEVER echoes/stores the raw api_key —
//       only the keychain handle is surfaced + persisted (PR-008 / 13-security §2).
//   G3  POST /claims/{id}/review OVER HTTP resolves an open verifier finding and changes the claim
//       (the "agents propose, humans approve" loop is now actionable, not read-only).
//   G4  POST /games/{id}/research OVER HTTP starts a bounded research run (records research_runs);
//       an unknown game is a 404, never a silent success.
//
// Hermetic: embedded PGlite, no Docker, no live network/LLM (fixture HttpGet, no provider). Every
// user-facing action is driven through the real node:http server via fetch() — not by calling the
// handler functions directly — so the gate proves the LOOP is reachable from the app.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { dossier } from '@gios/shared';
import { setDbHandle } from '../src/db/pool.js';
import { drain, type Fetcher } from '../src/queue/worker.js';
import { startServer, type RunningServer } from '../src/api/server.js';
import { makeSteamFetcher } from '../src/adapters/steam.js';
import { makeIgdbFetcher } from '../src/adapters/igdb.js';
import type { HttpGet } from '../src/adapters/adapter-base.js';

const APP_ID = '700330';
const TITLE = "Liar's Bar";
const STEAM_FIXTURE = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: TITLE,
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description: 'A 4-player social deception drinking game.',
      developers: ['Curve Animation'],
      publishers: ['Curve Animation'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [{ id: '1', description: 'Indie' }],
      price_overview: { currency: 'USD', final_formatted: '$9.99' },
    },
  },
});
// IGDB (Tier 2) — aligned with Steam (no contradictions). The auto-expansion proposes an IGDB
// cross-check; with test credentials it resolves, giving a SECOND tier from a single capture.
const IGDB_FIXTURE = JSON.stringify([
  {
    id: 1,
    name: TITLE,
    genres: [{ name: 'Indie' }],
    involved_companies: [{ company: { name: 'Curve Animation' }, developer: true }],
  },
]);

// The auto-expansion plan (planExpansion) hits api.igdb.com for the IGDB cross-check.
const httpGet: HttpGet = async (url) => {
  if (/appdetails\?appids=700330/.test(url)) return { status: 200, text: STEAM_FIXTURE };
  if (/api\.igdb\.com\/v4\/games/.test(url)) return { status: 200, text: IGDB_FIXTURE };
  return { status: 404, text: '{}' };
};

/** Test fetcher with IGDB creds — the official-first auto-expansion plan (Steam → IGDB) resolves. */
function testFetcher(): Fetcher {
  const steam = makeSteamFetcher(httpGet);
  const igdb = makeIgdbFetcher(httpGet, { clientId: 'tid', accessToken: 'tok' });
  return async (payload) => {
    switch (String(payload.adapter)) {
      case 'steam_store':
        return steam(payload);
      case 'igdb':
        return igdb(payload);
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

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p7-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
  // No worker tick on the server — the test drives the queue deterministically via drain({fetcher}).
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
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_sources, claim_contradictions, game_dossiers, verifier_reports, verifier_findings, research_runs, provider_settings RESTART IDENTITY CASCADE;',
  );
});

async function latestDossier(gameId: string) {
  return (
    await db.query<{ id: string; status: string; dossier_json: unknown }>(
      `SELECT id, status, dossier_json FROM game_dossiers WHERE game_id=$1 ORDER BY version DESC LIMIT 1`,
      [gameId],
    )
  ).rows[0]!;
}

test('G1: ONE captured link auto-expands to a multi-source dossier (no manual expansion)', async () => {
  // Capture a single Steam URL OVER HTTP — nothing else.
  const cap = await api('POST', '/sources', {
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
  });
  assert.equal(cap.status, 201, 'capture accepted (PR-001)');

  // Drain the pipeline: intake → fetch → extract → resolve (AUTO-expands: IGDB cross-check) →
  // synthesize per landed source → verify. One drain processes the whole cascade.
  await drain({ fetcher });

  const ent = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0];
  assert.ok(ent, 'the captured Steam source resolved a game entity');

  const d = await latestDossier(ent!.id);
  const parsed = dossier.parse(d.dossier_json);
  const tiers = new Set(parsed.evidence_table.map((r) => r.tier));
  // Steam (tier1) is the captured source; IGDB (tier2) arrives PURELY from the auto-expansion the
  // resolver now triggers — two distinct tiers from a single user capture (no manual enqueueExpansion).
  assert.ok(tiers.has('tier1'), 'Steam tier_1 evidence present');
  assert.ok(tiers.has('tier2'), 'IGDB tier_2 evidence present (auto-expansion)');
  assert.ok(
    tiers.size >= 2,
    `ONE capture yielded ≥2 distinct source tiers automatically (got ${[...tiers].join(',')})`,
  );

  // No manual enqueueExpansion was called — the resolver itself created the extra source_item.
  const sources = (await db.query<{ n: string }>(`SELECT count(*)::text n FROM source_items`))
    .rows[0]!;
  assert.ok(Number(sources.n) >= 2, 'a second source_item exists from a single user capture');
});

test('G2: POST /settings/providers round-trips over HTTP and never echoes the api_key', async () => {
  const res = await api('POST', '/settings/providers', {
    provider: 'openai',
    enabled: true,
    is_default: false,
    api_key: 'sk-secret-NEVER-stored',
    models: { synthesis: 'gpt-x' },
  });
  assert.equal(res.status, 200, 'provider config accepted');
  assert.equal(res.json.ok, true);
  // The raw key is NEVER echoed — only the keychain handle is surfaced.
  assert.equal(res.json.data.secret_ref, 'keychain://provider/openai');
  assert.ok(!JSON.stringify(res.json).includes('sk-secret'), 'response never contains the raw key');

  // Postgres holds ONLY the handle, never the key material (13-security §2).
  const row = (
    await db.query<{ secret_ref: string; enabled: boolean }>(
      `SELECT secret_ref, enabled FROM provider_settings WHERE provider_key='openai'`,
    )
  ).rows[0];
  assert.ok(row, 'provider_settings row persisted');
  assert.equal(row!.secret_ref, 'keychain://provider/openai', 'only the handle is stored');
  assert.equal(row!.enabled, true);
});

test('G3: POST /claims/{id}/review over HTTP resolves an open verifier finding + changes the claim', async () => {
  // Build a real dossier from a capture, then attach an OPEN finding to a real claim's field so the
  // review action has something to resolve (source_mismatch/stale findings carry a field_path in prod;
  // we seed one deterministically here to exercise the resolution path end-to-end).
  await api('POST', '/sources', {
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
  });
  await drain({ fetcher });
  const ent = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!;
  const d = await latestDossier(ent.id);

  // A real claim with a field_path (the title fact) + the latest verifier report for this dossier.
  const claim = (
    await db.query<{ id: string; field_path: string }>(
      `SELECT id, field_path FROM claims WHERE subject_entity_id=$1 AND field_path IS NOT NULL LIMIT 1`,
      [ent.id],
    )
  ).rows[0]!;
  const report = (
    await db.query<{ id: string }>(
      `SELECT id FROM verifier_reports WHERE dossier_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [d.id],
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO verifier_findings (verifier_report_id, finding_type, field_path, severity, explanation, recommended_action, status)
     VALUES ($1, 'source_mismatch', $2, 'high', 'seeded open finding for the review path', 'request_source', 'open')`,
    [report.id, claim.field_path],
  );

  // (a) approve WITHOUT a reason is REFUSED while a critical/high finding is open — the verifier is a
  // blocker, not a soft suggestion. "approve" must not silently clear it (§3.6).
  const refused = await api('POST', `/claims/${claim.id}/review`, { action: 'approve' });
  assert.equal(refused.status, 409, 'approve over an open high finding is POLICY_BLOCKED');
  assert.equal(refused.json.error.code, 'POLICY_BLOCKED');
  const stillOpen = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM verifier_findings WHERE verifier_report_id=$1 AND status='open'`,
      [report.id],
    )
  ).rows[0]!;
  assert.equal(Number(stillOpen.n), 1, 'the finding stays open after a refused approve');

  // (b) approve WITH an explicit override reason proceeds, resolves the finding, and is audited as an
  // override (mirrors the dossier-approval override contract — humans approve, with a recorded reason).
  const review = await api('POST', `/claims/${claim.id}/review`, {
    action: 'approve',
    reason: 'verified manually against the store page; tier ceiling acceptable',
  });
  assert.equal(review.status, 200, 'override approve accepted over HTTP');
  assert.equal(review.json.data.state, 'approved', 'claim promoted to approved');
  assert.equal(review.json.data.overridden, true, 'flagged as an override');
  assert.ok(
    review.json.data.findings_resolved >= 1,
    'the open finding was resolved by the override',
  );

  const open = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM verifier_findings WHERE verifier_report_id=$1 AND status='open'`,
      [report.id],
    )
  ).rows[0]!;
  assert.equal(Number(open.n), 0, 'no open findings remain for the reviewed field');

  // The canonical change is audited as an override (PR-009).
  const audit = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM audit_log WHERE target_kind='claim' AND target_id=$1 AND action='override'`,
      [claim.id],
    )
  ).rows[0]!;
  assert.ok(Number(audit.n) >= 1, 'the override wrote an audit record');
});

test('G4: POST /games/{id}/research over HTTP starts a run; unknown game is a 404', async () => {
  await api('POST', '/sources', {
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
  });
  await drain({ fetcher });
  const ent = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!;

  const res = await api('POST', `/games/${ent.id}/research`, { mode: 'start', intent: 'deepen' });
  assert.equal(res.status, 200, 'research accepted for a known game');
  assert.ok(res.json.data.run_id, 'a research run id is returned');
  const run = (
    await db.query<{ id: string; run_kind: string; state: string }>(
      `SELECT id, run_kind, state FROM research_runs WHERE id=$1`,
      [res.json.data.run_id],
    )
  ).rows[0];
  assert.ok(run, 'a research_runs row was recorded');
  assert.equal(run!.run_kind, 'dossier');

  // An unknown game is an honest 404 — research never invents an entity.
  const missing = await api('POST', `/games/00000000-0000-0000-0000-000000000000/research`, {
    mode: 'start',
  });
  assert.equal(missing.status, 404, 'research on an unknown game is a 404');
});
