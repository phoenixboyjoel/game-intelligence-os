// p5-exit-gate.test.ts — the Phase-5 EXIT GATE (roadmap doc 16 §"EXIT GATE P5"). Market tracking is
// HUMBLE: signals show source/freshness/confidence, refresh proposes patches without overwriting.
//
//   G1  scheduled refresh runs on its OWN lane, proposes a patch (new version), never overwrites the
//       approved version, never erases old observations
//   G2  stale claims are detectable (badges) and auto-schedule a refresh
//   G3  comparables state similarity + difference basis
//   G4  own-game analytics only for authorized owned apps, RBAC-protected, keys server-side only
//   +   priority lane (manual processed while a bulk refresh is queued) and market humility
//
// Hermetic: embedded PGlite, fixture HttpGet, no live network/LLM.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../src/queue/dispatch.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import { postApproveDossier } from '../src/api/handlers.js';
import { scheduleStaleRefreshes, findStaleClaims } from '../src/agents/refresh.js';
import {
  recordSignal,
  getMarketSignals,
  recordComparable,
  getComparables,
  MarketPolicyError,
  PRIVATE_ANALYTICS_SCOPE,
} from '../src/services/market.js';
import { runSteamworksPrivate } from '../src/adapters/steamworks.js';

const APP_ID = '700330';
let pricePhase = 1;
const steamFixture = (price: string) =>
  JSON.stringify({
    [APP_ID]: {
      success: true,
      data: {
        name: "Liar's Bar",
        steam_appid: Number(APP_ID),
        is_free: false,
        short_description: 'A social deception drinking game.',
        developers: ['Curve Animation'],
        release_date: { coming_soon: false, date: 'Sep 2, 2024' },
        platforms: { windows: true },
        genres: [{ id: '1', description: 'Indie' }],
        price_overview: { currency: 'USD', final_formatted: price },
      },
    },
  });
const httpGet: HttpGet = async (url) =>
  /appdetails\?appids=700330/.test(url)
    ? { status: 200, text: steamFixture(pricePhase === 1 ? '$9.99' : '$14.99') }
    : { status: 404, text: '{}' };
const fetcher = makeSteamFetcher(httpGet);
const approveCtx = { principalId: 'joel', scopes: ['dossier:approve'], requestId: 'p5' };

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p5-store-'));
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
  pricePhase = 1;
  await db.exec(
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_contradictions, game_dossiers, market_signals, comparables, audit_log RESTART IDENTITY CASCADE;',
  );
});

async function captureApproveAndStale(): Promise<{ entityId: string; dossierId: string }> {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });
  await drain({ fetcher });
  const entityId = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!.id;
  const dossier = (
    await db.query<{ id: string; version: number }>(
      `SELECT id, version FROM game_dossiers WHERE game_id=$1 ORDER BY version DESC LIMIT 1`,
      [entityId],
    )
  ).rows[0]!;
  await postApproveDossier(approveCtx, dossier.id, {
    version: dossier.version,
    scope: 'whole_version',
  });
  // Make the (volatile) monetization claim stale so the refresh agent picks it up.
  await db.query(
    `UPDATE claims SET stale_after = now() - interval '1 day' WHERE subject_entity_id=$1 AND field_path='classification.monetization'`,
    [entityId],
  );
  return { entityId, dossierId: dossier.id };
}

test('G1+refresh: scheduled refresh runs on its own lane, patches without overwriting, keeps old observations', async () => {
  const { entityId, dossierId } = await captureApproveAndStale();
  const versionsBefore = Number(
    (
      await db.query<{ n: string }>(`SELECT count(*)::text n FROM game_dossiers WHERE game_id=$1`, [
        entityId,
      ])
    ).rows[0]!.n,
  );
  const monetizationClaimsBefore = Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims WHERE subject_entity_id=$1 AND field_path='classification.monetization'`,
        [entityId],
      )
    ).rows[0]!.n,
  );

  pricePhase = 2; // the store price changed since the approved version
  const sched = await scheduleStaleRefreshes('run-1');
  assert.ok(sched.enqueued >= 1, 'a refresh was scheduled for the stale source');

  // The refresh job is on the dedicated scheduled_refresh lane (never manual).
  const lane = (
    await db.query<{ lane: string }>(
      `SELECT lane FROM worker_jobs WHERE job_type='fetch' AND status='queued' ORDER BY created_at DESC LIMIT 1`,
    )
  ).rows[0]!;
  assert.equal(lane.lane, 'scheduled_refresh', 'refresh fetch is on the scheduled_refresh lane');

  await drain({ fetcher }); // process the refresh chain → new observation + new version

  // A NEW dossier version exists (a patch) and the previously approved version is untouched.
  const versionsAfter = Number(
    (
      await db.query<{ n: string }>(`SELECT count(*)::text n FROM game_dossiers WHERE game_id=$1`, [
        entityId,
      ])
    ).rows[0]!.n,
  );
  assert.ok(versionsAfter > versionsBefore, 'refresh produced a NEW dossier version (a patch)');
  const approved = (
    await db.query<{ status: string }>(`SELECT status FROM game_dossiers WHERE id=$1`, [dossierId])
  ).rows[0]!;
  assert.equal(approved.status, 'approved', 'the previously approved version is NOT overwritten');

  // A new observation was created and the old one is retained (never erased).
  const monetizationClaimsAfter = Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims WHERE subject_entity_id=$1 AND field_path='classification.monetization'`,
        [entityId],
      )
    ).rows[0]!.n,
  );
  assert.ok(monetizationClaimsAfter > monetizationClaimsBefore, 'a new observation was appended');
  const oldRetained = await db.query(
    `SELECT 1 FROM claims WHERE subject_entity_id=$1 AND normalized_value = '"$9.99"'::jsonb`,
    [entityId],
  );
  assert.equal(oldRetained.rows.length >= 1, true, 'the old observation is retained');
});

test('G2: stale claims are detectable (badges) and schedule a refresh', async () => {
  const { entityId } = await captureApproveAndStale();
  const stale = await findStaleClaims();
  assert.ok(
    stale.some((s) => s.entityId === entityId && s.fieldPath === 'classification.monetization'),
    'the stale claim is surfaced for a badge',
  );
  const sched = await scheduleStaleRefreshes('run-2');
  assert.ok(sched.staleClaims >= 1 && sched.enqueued >= 1, 'stale claims auto-schedule a refresh');
});

test('G3: comparables state both similarity and difference basis', async () => {
  const a = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Liar''s Bar') RETURNING id`,
    )
  ).rows[0]!;
  const b = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Dealer''s Choice') RETURNING id`,
    )
  ).rows[0]!;
  await recordComparable({
    subjectEntityId: a.id,
    comparableEntityId: b.id,
    similarityBasis: 'Both are round-based social-deception party games with bluffing.',
    differenceBasis:
      "Liar's Bar leans horror/roulette; Dealer's Choice is rules-bending card play.",
    comparableScore: 0.72,
  });
  const comps = await getComparables(a.id);
  assert.equal(comps.length, 1);
  assert.ok(
    comps[0]!.similarity_basis.length > 0 && comps[0]!.difference_basis.length > 0,
    'comparable states why-comparable AND why-not',
  );
  // A comparable missing a basis is rejected.
  await assert.rejects(
    () =>
      recordComparable({
        subjectEntityId: a.id,
        comparableEntityId: b.id,
        similarityBasis: 'x',
        differenceBasis: '  ',
      }),
    /similarity and difference/,
  );
});

test('G4: own-game analytics require ownership + RBAC + a server-side key', async () => {
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name, external_ids) VALUES ('game','Our Game','{"steam_appid":"55"}'::jsonb) RETURNING id`,
    )
  ).rows[0]!;
  const owned = ['55'];
  const observedAt = new Date('2026-06-14T00:00:00Z');

  // Not authorized: no scope → blocked, nothing recorded.
  const noScope = await runSteamworksPrivate(
    game.id,
    '55',
    { ownedAppIds: owned, scopes: [], hasPublisherKey: true },
    observedAt,
  );
  assert.equal(noScope.ok, false, 'no RBAC scope → blocked');

  // Not owned: even with scope+key → blocked (data wall).
  const notOwned = await runSteamworksPrivate(
    game.id,
    '999',
    { ownedAppIds: owned, scopes: [PRIVATE_ANALYTICS_SCOPE], hasPublisherKey: true },
    observedAt,
  );
  assert.equal(notOwned.ok, false, 'non-owned app → blocked');

  // No server-side key → blocked.
  const noKey = await runSteamworksPrivate(
    game.id,
    '55',
    { ownedAppIds: owned, scopes: [PRIVATE_ANALYTICS_SCOPE], hasPublisherKey: false },
    observedAt,
  );
  assert.equal(noKey.ok, false, 'missing publisher key → blocked');

  // Authorized owned app with scope + key → recorded as private signals.
  const ok = await runSteamworksPrivate(
    game.id,
    '55',
    { ownedAppIds: owned, scopes: [PRIVATE_ANALYTICS_SCOPE], hasPublisherKey: true },
    observedAt,
  );
  assert.equal(ok.ok, true);
  assert.ok(ok.recorded >= 1, 'private signals recorded for the owned app');

  // The data wall on READ: a caller WITHOUT the private scope never sees the private signals.
  const publicView = await getMarketSignals(game.id, { scopes: ['market:read'] });
  assert.equal(
    publicView.filter((s) => s.is_private).length,
    0,
    'private signals hidden without analytics:private:read',
  );
  const privView = await getMarketSignals(game.id, { scopes: [PRIVATE_ANALYTICS_SCOPE] });
  assert.ok(
    privView.some((s) => s.is_private),
    'private signals visible WITH the scope',
  );
});

test('market humility: a public signal cannot be recorded without a source/confidence', async () => {
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Humble') RETURNING id`,
    )
  ).rows[0]!;
  const src = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key) VALUES ('url','linked','metadata_only','joel','hum-1') RETURNING id`,
    )
  ).rows[0]!;
  // With a source + confidence → ok.
  const id = await recordSignal({
    entityId: game.id,
    signalClass: 'store',
    metricKey: 'price_usd',
    value: 9.99,
    confidence: 'confirmed',
    observedAt: new Date('2026-06-14T00:00:00Z'),
    sourceItemId: src.id,
    sourceTier: 'tier_1',
  });
  assert.ok(id, 'a sourced, confident signal records');
  // Without a source → refused (humility).
  await assert.rejects(
    () =>
      recordSignal({
        entityId: game.id,
        signalClass: 'store',
        metricKey: 'price_usd',
        value: 9.99,
        confidence: 'confirmed',
        observedAt: new Date('2026-06-14T00:00:00Z'),
      }),
    (e: unknown) => e instanceof MarketPolicyError && e.code === 'MISSING_SOURCE',
  );
});

test('priority lane: a manual capture is processed while a bulk refresh sits queued', async () => {
  // Queue a pile of scheduled_refresh jobs (a "bulk refresh").
  for (let i = 0; i < 20; i++) {
    await dispatchWorkerJob({
      lane: 'scheduled_refresh',
      jobType: 'fetch',
      idempotencyKey: IDEMPOTENCY_RECIPE.fetch({
        adapterName: 'steam_store',
        adapterVersion: '0.0.0',
        canonicalUrlOrFileHash: `https://x/${i}`,
        privacyMode: 'metadata_only',
        snapshotSeq: 'bulk',
      }),
      payload: {
        job_type: 'fetch',
        adapter: 'steam_store',
        adapter_version: '0.0.0',
        source_item_id: crypto.randomUUID(),
        canonical_url: `https://x/${i}`,
        data_boundary: 'metadata_only',
      },
    });
  }
  // A user pastes a link (manual lane).
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });

  // Drain ONLY the manual lane: the user's source advances; the bulk refresh is untouched.
  await drain({ fetcher, lanes: ['manual'] });

  const manual = (
    await db.query<{ state: string }>(
      `SELECT state FROM source_items WHERE canonical_url LIKE '%/app/700330/%'`,
    )
  ).rows[0]!;
  assert.notEqual(
    manual.state,
    'submitted',
    'the manual source was processed despite the bulk refresh backlog',
  );
  const queuedRefresh = Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*)::text n FROM worker_jobs WHERE lane='scheduled_refresh' AND status='queued'`,
      )
    ).rows[0]!.n,
  );
  assert.equal(
    queuedRefresh,
    20,
    'the bulk refresh stayed queued on its own lane (never blocked the user)',
  );
});
