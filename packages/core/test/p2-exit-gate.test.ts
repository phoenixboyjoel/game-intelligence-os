// p2-exit-gate.test.ts — the Phase-2 EXIT GATE as one executable checklist (roadmap doc 16
// §"EXIT GATE P2"). Multi-source research feeding the SAME P1 pipeline.
//
//   G1  a dossier is composed from ≥3 distinct compliant source TYPES with correct per-source
//       freshness + tier (Steam tier_1 + IGDB tier_2 + web/article tier_3), via Source Expansion
//   G2  each adapter FAILS SAFELY AND VISIBLY — a missing-credential YouTube fetch labels the source
//       blocked_auth and contributes NO fake data to the dossier
//   G3  contradictions ACROSS sources are recorded (claim_contradictions) and the verifier flags
//       them + blocks approval (breadth must not silently introduce false confidence)
//
// Hermetic: embedded PGlite, no Docker, no live network/LLM (fixture HttpGet + MockProvider absent).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { dossier } from '@gios/shared';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain, type Fetcher } from '../src/queue/worker.js';
import { enqueueExpansion } from '../src/agents/source-expansion.js';
import { makeSteamFetcher } from '../src/adapters/steam.js';
import { makeIgdbFetcher } from '../src/adapters/igdb.js';
import { makeWebArticleFetcher } from '../src/adapters/web-article.js';
import { makeYouTubeFetcher } from '../src/adapters/youtube.js';
import type { HttpGet } from '../src/adapters/adapter-base.js';
import { postApproveDossier } from '../src/api/handlers.js';

const APP_ID = '700330';
const STEAM_FIXTURE = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description: 'A 4-player social deception drinking game.',
      developers: ['Curve Animation'],
      publishers: ['Curve Animation'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [
        { id: '1', description: 'Indie' },
        { id: '4', description: 'Casual' },
      ],
      price_overview: { currency: 'USD', final_formatted: '$9.99' },
    },
  },
});

// IGDB (Tier 2): aligned with Steam (no scalar conflicts) — title/developer/genre only.
const IGDB_FIXTURE = JSON.stringify([
  {
    id: 1,
    name: "Liar's Bar",
    genres: [{ name: 'Indie' }],
    involved_companies: [{ company: { name: 'Curve Animation' }, developer: true }],
  },
]);

// Web/article (Tier 3): a press page with JSON-LD VideoGame — title + genre, no conflict.
const WEB_OK = `<!doctype html><html><head><title>Liar's Bar review</title>
<script type="application/ld+json">{"@type":"VideoGame","name":"Liar's Bar","genre":"Indie"}</script>
</head><body>review</body></html>`;

// Web/article that CONTRADICTS Steam on release_date (2023 vs Sep 2 2024).
const WEB_CONFLICT = `<!doctype html><html><head><title>Liar's Bar</title>
<script type="application/ld+json">{"@type":"VideoGame","name":"Liar's Bar","datePublished":"2023-01-01"}</script>
</head><body>x</body></html>`;

const httpGet: HttpGet = async (url) => {
  if (/appdetails\?appids=700330/.test(url)) return { status: 200, text: STEAM_FIXTURE };
  if (/api\.igdb\.com\/v4\/games/.test(url)) return { status: 200, text: IGDB_FIXTURE };
  if (/press\.example\.com/.test(url)) return { status: 200, text: WEB_OK };
  if (/blog\.example\.com/.test(url)) return { status: 200, text: WEB_CONFLICT };
  return { status: 404, text: '{}' };
};

/** Multi-adapter fetcher with test credentials (IGDB) and NO YouTube key (so YouTube → blocked_auth). */
function testFetcher(): Fetcher {
  const steam = makeSteamFetcher(httpGet);
  const igdb = makeIgdbFetcher(httpGet, { clientId: 'tid', accessToken: 'tok' });
  const web = makeWebArticleFetcher(httpGet);
  const yt = makeYouTubeFetcher(httpGet, {}); // no apiKey, env cleared in before() → blocked_auth
  return async (payload) => {
    switch (String(payload.adapter)) {
      case 'steam_store':
        return steam(payload);
      case 'igdb':
        return igdb(payload);
      case 'web_article':
        return web(payload);
      case 'youtube':
        return yt(payload);
      default:
        return { ok: false, category: 'gone_or_malformed', message: 'no adapter' };
    }
  };
}

let db: Db;
let storeDir: string;
const fetcher = testFetcher();

before(async () => {
  delete process.env.YOUTUBE_API_KEY; // force the G2 blocked_auth path
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p2-store-'));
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

beforeEach(async () => {
  await db.exec(
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_contradictions, game_dossiers RESTART IDENTITY CASCADE;',
  );
});

async function captureSteamAndGetEntity(): Promise<string> {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });
  await drain({ fetcher });
  const ent = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0];
  assert.ok(ent, 'Steam source resolved a game entity');
  return ent!.id;
}

async function latestDossier(gameId: string) {
  const row = (
    await db.query<{ id: string; status: string; dossier_json: unknown }>(
      `SELECT id, status, dossier_json FROM game_dossiers WHERE game_id=$1 ORDER BY version DESC LIMIT 1`,
      [gameId],
    )
  ).rows[0];
  return row!;
}

test('G1: a dossier draws on ≥3 distinct source tiers (Steam + IGDB + web) with freshness + tier', async () => {
  const entityId = await captureSteamAndGetEntity();

  await enqueueExpansion(entityId, [
    {
      adapter: 'igdb',
      canonicalUrl: `igdb://game?name=${encodeURIComponent("Liar's Bar")}`,
      platform: 'igdb',
      sourceTier: 'tier_2',
    },
    {
      adapter: 'web_article',
      canonicalUrl: 'https://press.example.com/liars-bar',
      platform: 'web',
      sourceTier: 'tier_3',
    },
  ]);
  await drain({ fetcher });

  const d = await latestDossier(entityId);
  const parsed = dossier.parse(d.dossier_json);
  const tiers = new Set(parsed.evidence_table.map((r) => r.tier));
  assert.ok(tiers.has('tier1'), 'Steam tier_1 evidence present');
  assert.ok(tiers.has('tier2'), 'IGDB tier_2 evidence present');
  assert.ok(tiers.has('tier3'), 'web/article tier_3 evidence present');
  assert.ok(
    tiers.size >= 3,
    `dossier cites ≥3 distinct source tiers (got ${[...tiers].join(',')})`,
  );
  assert.equal(
    d.status,
    'verified',
    'aligned multi-source dossier verifies (no spurious contradictions)',
  );

  // Freshness: a volatile IGDB classification fact carries stale_after; immutable identity does not.
  const volatile = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claims WHERE subject_entity_id=$1 AND field_path='classification.tags' AND stale_after IS NOT NULL`,
      [entityId],
    )
  ).rows[0]!;
  assert.ok(Number(volatile.n) >= 1, 'a volatile multi-source fact carries a freshness window');
  const immutable = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claims c JOIN claim_sources cs ON cs.claim_id=c.id
        WHERE c.subject_entity_id=$1 AND c.claim_type='identity.title' AND cs.source_tier='tier_1' AND c.stale_after IS NULL`,
      [entityId],
    )
  ).rows[0]!;
  assert.ok(Number(immutable.n) >= 1, 'an immutable identity fact has no routine expiry');
});

test('G2: a missing-credential adapter fails safely+visibly and adds NO fake data', async () => {
  const entityId = await captureSteamAndGetEntity();

  await enqueueExpansion(entityId, [
    {
      adapter: 'youtube',
      canonicalUrl: 'https://www.youtube.com/watch?v=abc123xyz',
      platform: 'youtube',
      sourceTier: 'tier_2',
    },
  ]);
  await drain({ fetcher });

  const yt = (
    await db.query<{ state: string; access_status: string | null }>(
      `SELECT state, access_status FROM source_items WHERE platform='youtube'`,
    )
  ).rows[0];
  assert.ok(yt, 'the YouTube source was preserved (never lost)');
  assert.equal(
    yt!.state,
    'blocked_auth',
    'the source is labeled blocked_auth, not silently dropped',
  );
  // No YouTube claims entered the ledger (no fabricated attention data).
  const ytClaims = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claims WHERE claim_type LIKE 'market.attention.youtube%'`,
    )
  ).rows[0]!;
  assert.equal(
    Number(ytClaims.n),
    0,
    'a blocked fetch contributes zero claims (no fake data in the dossier)',
  );
});

test('G3: contradictions across sources are recorded and the verifier blocks approval', async () => {
  const entityId = await captureSteamAndGetEntity();

  await enqueueExpansion(entityId, [
    {
      adapter: 'web_article',
      canonicalUrl: 'https://blog.example.com/liars-bar-2023',
      platform: 'web',
      sourceTier: 'tier_3',
    },
  ]);
  await drain({ fetcher });

  // An open contradiction edge exists between the Steam and web release_date claims.
  const contradictions = (
    await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM claim_contradictions cc
         JOIN claims c ON c.id = cc.claim_id
        WHERE c.subject_entity_id=$1 AND cc.status='open'`,
      [entityId],
    )
  ).rows[0]!;
  assert.ok(Number(contradictions.n) >= 1, 'a cross-source contradiction was recorded');

  const d = await latestDossier(entityId);
  const report = (d.dossier_json as { verifier_report?: { verdict?: string } } | null) ?? null;
  // The verifier flagged the contradiction → not 'supported', and approval is blocked.
  const verdict = (
    await db.query<{ verdict: string }>(
      `SELECT verdict FROM verifier_reports WHERE dossier_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [d.id],
    )
  ).rows[0]?.verdict;
  assert.notEqual(
    verdict,
    'supported',
    'breadth-introduced contradiction prevents a clean verdict',
  );
  void report;

  const refused = await postApproveDossier(
    { principalId: 'joel', scopes: ['dossier:approve'], requestId: 'p2' },
    d.id,
    {
      version: parseInt(String(dossier.parse(d.dossier_json).version), 10),
      scope: 'whole_version',
    },
  );
  assert.equal(refused.ok, false, 'a dossier with an open contradiction cannot be approved');
});
