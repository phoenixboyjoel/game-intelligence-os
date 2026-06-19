// review-fixes.test.ts — regression tests for the adversarial-review fixes (P2–P5 hardening):
//   * POST /inspiration-edges/{id}/review is reachable + RBAC-gated + honors the ethical-note gate
//   * createInspirationEdge rejects evidence that cites non-existent claims (evidence integrity)
//   * recordComparable accumulates evidence on re-record (never drops a cited claim)
//   * the extractor is idempotent — re-running extract for the same source/snapshot adds no duplicates

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import { processExtract } from '../src/agents/extractor.js';
import { createInspirationEdge } from '../src/services/inspiration.js';
import { recordComparable, getComparables } from '../src/services/market.js';
import { postReviewInspirationEdge } from '../src/api/handlers.js';
import type { ClaimedJob } from '../src/queue/worker.js';

const APP_ID = '700330';
const STEAM = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: Number(APP_ID),
      is_free: false,
      developers: ['Curve Animation'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [{ id: '1', description: 'Indie' }],
      price_overview: { currency: 'USD', final_formatted: '$9.99' },
    },
  },
});
const httpGet: HttpGet = async (url) =>
  /appdetails\?appids=700330/.test(url)
    ? { status: 200, text: STEAM }
    : { status: 404, text: '{}' };
const fetcher = makeSteamFetcher(httpGet);

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-rf-store-'));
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
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_contradictions, game_dossiers, comparables, inspiration_edges, projects, audit_log RESTART IDENTITY CASCADE;',
  );
});

test('POST /inspiration-edges/{id}/review is RBAC-gated and honors the ethical-note gate', async () => {
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','G') RETURNING id`,
    )
  ).rows[0]!;
  const proj = (
    await db.query<{ id: string }>(
      `INSERT INTO projects (name, slug) VALUES ('P','p') RETURNING id`,
    )
  ).rows[0]!;
  const edgeId = await createInspirationEdge({
    fromKind: 'game',
    fromId: game.id,
    toKind: 'project',
    toId: proj.id,
    edgeType: 'borrow_structurally',
  });

  // No scope → denied.
  const denied = await postReviewInspirationEdge(
    { principalId: 'u', scopes: [], requestId: '1' },
    edgeId,
    { action: 'approve' },
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'RBAC_DENIED');

  // Close borrow without an ethical note → blocked.
  const ctx = { principalId: 'joel', scopes: ['inspiration:approve'], requestId: '2' };
  const blocked = await postReviewInspirationEdge(ctx, edgeId, { action: 'approve' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.code, 'POLICY_BLOCKED');

  // With a note → approved, reachable through the API layer.
  const okResp = await postReviewInspirationEdge(ctx, edgeId, {
    action: 'approve',
    ethical_note: 'Re-theme; cite as inspiration.',
  });
  assert.equal(okResp.ok, true);
  const status = (
    await db.query<{ status: string }>(`SELECT status FROM inspiration_edges WHERE id=$1`, [edgeId])
  ).rows[0]!.status;
  assert.equal(status, 'approved');
});

test('createInspirationEdge rejects evidence citing non-existent claims', async () => {
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','G2') RETURNING id`,
    )
  ).rows[0]!;
  const proj = (
    await db.query<{ id: string }>(
      `INSERT INTO projects (name, slug) VALUES ('P2','p2') RETURNING id`,
    )
  ).rows[0]!;
  const phantom = '00000000-0000-0000-0000-000000000000';
  await assert.rejects(
    () =>
      createInspirationEdge({
        fromKind: 'game',
        fromId: game.id,
        toKind: 'project',
        toId: proj.id,
        edgeType: 'code_reference',
        evidenceClaimIds: [phantom],
      }),
    /non-existent claim/,
  );
});

test('recordComparable accumulates evidence across re-records (never drops a cited claim)', async () => {
  const a = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','A') RETURNING id`,
    )
  ).rows[0]!;
  const b = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','B') RETURNING id`,
    )
  ).rows[0]!;
  const c1 = '11111111-1111-1111-1111-111111111111';
  const c2 = '22222222-2222-2222-2222-222222222222';
  await recordComparable({
    subjectEntityId: a.id,
    comparableEntityId: b.id,
    similarityBasis: 'round-based bluffing',
    differenceBasis: 'different theme',
    evidenceClaimIds: [c1],
  });
  await recordComparable({
    subjectEntityId: a.id,
    comparableEntityId: b.id,
    similarityBasis: 'round-based bluffing',
    differenceBasis: 'different theme',
    evidenceClaimIds: [c2],
  });
  const stored = (
    await db.query<{ evidence_claim_ids: string[] }>(
      `SELECT evidence_claim_ids FROM comparables WHERE subject_entity_id=$1`,
      [a.id],
    )
  ).rows[0]!;
  assert.ok(
    stored.evidence_claim_ids.includes(c1) && stored.evidence_claim_ids.includes(c2),
    "both rounds' evidence are retained (union)",
  );
  assert.equal((await getComparables(a.id)).length, 1, 'still one comparable row for the pair');
});

test('extractor is idempotent: re-running extract for the same snapshot adds no duplicate claims', async () => {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });
  await drain({ fetcher });
  const src = (
    await db.query<{ id: string; content_hash: string | null }>(
      `SELECT id, content_hash FROM source_items WHERE canonical_url LIKE '%700330%'`,
    )
  ).rows[0]!;
  const before = Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims c JOIN claim_sources cs ON cs.claim_id=c.id WHERE cs.source_item_id=$1`,
        [src.id],
      )
    ).rows[0]!.n,
  );
  assert.ok(before >= 1, 'the first extraction produced claims');

  // Re-run extract for the same source + snapshot (simulating a job retry after a partial failure).
  const job: ClaimedJob = {
    id: 'retry-1',
    lane: 'manual',
    job_type: 'extract',
    payload: { source_item_id: src.id, raw_payload_hash: src.content_hash ?? '' },
    attempt: 2,
    max_attempts: 3,
    source_item_id: src.id,
    entity_id: null,
    dossier_id: null,
    research_run_id: null,
  };
  await processExtract(job);
  const after = Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*)::text n FROM claims c JOIN claim_sources cs ON cs.claim_id=c.id WHERE cs.source_item_id=$1`,
        [src.id],
      )
    ).rows[0]!.n,
  );
  assert.equal(after, before, 'a retry added no duplicate claims (content-dedup guard)');
});
