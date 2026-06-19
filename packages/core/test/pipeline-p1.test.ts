// pipeline-p1.test.ts — the Phase-1 "one link to dossier" pipeline, end to end, on the embedded DB.
//
// Flow: capture a Steam URL → fetch (Steam adapter, fixture HTTP) → extract factual claims →
// resolve a canonical game entity → compose a field-complete cited dossier → adversarial verify.
// Also proves the verifier catches seeded traps (tier→confidence ceiling, contradiction). No live
// network, no real LLM (a deterministic MockProvider stands in for the interpretive enrichment).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { dossier } from '@gios/shared';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../src/queue/dispatch.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import { MockProvider } from '../src/providers/mock-provider.js';
import { postApproveDossier } from '../src/api/handlers.js';

const approveCtx = { principalId: 'joel', scopes: ['dossier:approve'], requestId: 'test' };

const APP_ID = '700330';
const STEAM_FIXTURE = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description:
        "A 4-player social deception drinking game with liar's dice and Russian roulette.",
      developers: ['Curve Animation'],
      publishers: ['Curve Animation'],
      website: 'https://example.com/liars-bar',
      header_image: 'https://img.example/header.jpg',
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true, mac: false, linux: false },
      genres: [
        { id: '1', description: 'Indie' },
        { id: '4', description: 'Casual' },
      ],
      price_overview: { currency: 'USD', final_formatted: '$9.99' },
    },
  },
});

const fixtureHttpGet: HttpGet = async (url) =>
  /appdetails\?appids=700330/.test(url)
    ? { status: 200, text: STEAM_FIXTURE }
    : { status: 404, text: '{}' };

const steamFetcher = makeSteamFetcher(fixtureHttpGet);

const mockProvider = new MockProvider(() => ({
  player_fantasy:
    'Be the most convincing liar at the table — or call the bluff and watch them lose.',
  emotional_promise: 'Tense, funny social brinkmanship with friends.',
  steal_structurally: 'Round-based hidden-information bluffing with escalating stakes.',
  avoid: "Don't let a single dominant strategy collapse the bluff space.",
  prototype:
    "Greybox a 4-seat table with a CHANGE-style rule flip mid-hand (ties to Dealer's Choice).",
  differentiator: 'Party-game accessibility wrapped around real deception tension.',
  opportunity: 'Co-op/party social-deception lane on Steam is hot and prototypeable.',
}));

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p1-store-'));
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
    'TRUNCATE source_items, entities, worker_jobs, dead_letter RESTART IDENTITY CASCADE;',
  );
});

async function gameEntity() {
  return (
    await db.query<{ id: string; canonical_name: string; external_ids: Record<string, string> }>(
      `SELECT id, canonical_name, external_ids FROM entities WHERE entity_type='game' LIMIT 1`,
    )
  ).rows[0];
}

test('full pipeline: Steam URL → claims → entity → field-complete cited dossier → verified', async () => {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
    // Opt this source into external-model analysis so the composer's interpretive enrichment is allowed
    // to run (the data-boundary gate blocks egress for the default local/metadata-only floor — see
    // data-boundary.ts; without opt-in the dossier is still complete but interpretive cells stay NA).
    privacyMode: 'external_model_allowed',
  });
  await drain({ fetcher: steamFetcher, provider: mockProvider });

  // Entity resolved from the Steam appid.
  const ent = await gameEntity();
  assert.ok(ent, 'a game entity was resolved');
  assert.equal(ent!.canonical_name, "Liar's Bar");
  assert.equal(ent!.external_ids.steam_appid, APP_ID);

  // Factual claims in the ledger, each linked to the source.
  const claims = await db.query<{ field_path: string; confidence: string }>(
    `SELECT field_path, confidence FROM claims WHERE subject_entity_id=$1`,
    [ent!.id],
  );
  const paths = claims.rows.map((r) => r.field_path);
  assert.ok(paths.includes('identity.title'));
  assert.ok(paths.includes('identity.developer'));
  assert.ok(paths.includes('identity.release_date'));
  assert.ok(
    claims.rows.every((r) => r.confidence === 'confirmed' || r.confidence === 'very_likely'),
  );

  // The dossier: verified, schema-valid, field-complete, facts cite claims, enrichment applied.
  const dRow = (
    await db.query<{
      status: string;
      dossier_json: unknown;
      verifier_report: { verdict: string } | null;
    }>(`SELECT status, dossier_json, verifier_report FROM game_dossiers WHERE game_id=$1`, [
      ent!.id,
    ])
  ).rows[0];
  assert.ok(dRow, 'a dossier was composed');
  assert.equal(dRow!.status, 'verified', 'verifier passed with no blockers');
  assert.equal(dRow!.verifier_report?.verdict, 'supported');

  const d = dossier.parse(dRow!.dossier_json); // field-complete + cell invariants hold
  const titleCell = d.sections.identity.title;
  assert.equal(titleCell.value, "Liar's Bar");
  assert.equal(titleCell.claim_type, 'fact');
  assert.equal(titleCell.confidence, 'confirmed');
  assert.ok(titleCell.source_ids.length >= 1, 'the title fact cites a source');
  // engine is NEVER inferred from a store page (§22 rule).
  assert.equal(d.sections.identity.engine.confidence, 'NA');
  assert.equal(d.sections.identity.engine.na_reason, 'NA_ENGINE_UNKNOWN');
  // interpretive cell was enriched by the (mock) provider, labeled speculative with a basis.
  assert.equal(d.sections.player_fantasy.fantasy.claim_type, 'interpretation');
  assert.equal(d.sections.player_fantasy.fantasy.confidence, 'speculative');
  assert.ok(String(d.sections.player_fantasy.fantasy.value).includes('liar'));
  assert.ok(d.evidence_table.length >= 1, 'evidence table is populated');
  assert.ok(d.open_questions.length >= 1, 'open questions are non-empty');

  // Approve → canonical version + audit record + claim promotion (PR-009 / §19.1).
  const dId = (
    await db.query<{ id: string }>(`SELECT id FROM game_dossiers WHERE game_id=$1`, [ent!.id])
  ).rows[0]!.id;
  const approved = await postApproveDossier(approveCtx, dId, {
    version: 1,
    scope: 'whole_version',
    rationale: 'Strong studio fit for the party/social-deception lane.',
  });
  assert.equal(approved.ok, true, 'a verified dossier with no blockers can be approved');
  const after = (
    await db.query<{ status: string; approved_by: string | null }>(
      `SELECT status, approved_by FROM game_dossiers WHERE id=$1`,
      [dId],
    )
  ).rows[0]!;
  assert.equal(after.status, 'approved');
  assert.equal(after.approved_by, 'joel');
  const audit = await db.query(`SELECT 1 FROM audit_log WHERE action='approval' AND target_id=$1`, [
    dId,
  ]);
  assert.equal(audit.rows.length, 1, 'an approval audit_log row was written');
  const promoted = await db.query<{ n: string }>(
    `SELECT count(*)::text n FROM claims WHERE subject_entity_id=$1 AND state='approved'`,
    [ent!.id],
  );
  assert.ok(Number(promoted.rows[0]!.n) >= 1, 'approved dossier promotes its claims to canonical');
});

test('pipeline WITHOUT a provider still yields a complete, verified dossier (NA interpretations)', async () => {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });
  await drain({ fetcher: steamFetcher }); // no provider

  const ent = await gameEntity();
  const dRow = (
    await db.query<{ status: string; dossier_json: unknown }>(
      `SELECT status, dossier_json FROM game_dossiers WHERE game_id=$1`,
      [ent!.id],
    )
  ).rows[0];
  assert.equal(dRow!.status, 'verified');
  const d = dossier.parse(dRow!.dossier_json);
  assert.equal(d.sections.identity.title.value, "Liar's Bar", 'facts still present without an LLM');
  assert.equal(
    d.sections.player_fantasy.fantasy.confidence,
    'NA',
    'interpretation is NA without a provider',
  );
  assert.ok(d.sections.player_fantasy.fantasy.na_reason, 'NA carries a reason');
});

// ---- Verifier eval traps (§21.1) -------------------------------------------

async function seedSourceAndEntity(): Promise<{ sourceId: string; entityId: string }> {
  const src = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, canonical_url, state, privacy_mode, submitted_by, idempotency_key)
       VALUES ('url','https://store.steampowered.com/app/55/', 'linked','metadata_only','test', 'seed-' || gen_random_uuid()::text)
       RETURNING id`,
    )
  ).rows[0]!;
  const ent = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name, external_ids)
       VALUES ('game','Trap Game', '{"steam_appid":"55"}'::jsonb) RETURNING id`,
    )
  ).rows[0]!;
  return { sourceId: src.id, entityId: ent.id };
}

async function runSynthesizeAndVerify(entityId: string) {
  await dispatchWorkerJob({
    lane: 'manual',
    jobType: 'synthesize',
    idempotencyKey: IDEMPOTENCY_RECIPE.synthesize({
      dossierId: entityId,
      claimLedgerHash: 'seed',
      promptVersion: 'v0',
    }),
    payload: {
      job_type: 'synthesize',
      dossier_id: entityId,
      claim_ledger_hash: 'seed',
      prompt_version: 'v0',
      schema_version: 'v0',
    },
    relations: { entityId },
  });
  await drain(); // runs synthesize → enqueues verify → runs verify
}

test('verifier catches a TIER→CONFIDENCE ceiling violation (D-003)', async () => {
  const { sourceId, entityId } = await seedSourceAndEntity();
  // A 'confirmed' title fact, but its only evidence is Tier 4 (community) → ceiling is 'speculative'.
  const claim = (
    await db.query<{ id: string }>(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
       VALUES ($1,'identity.title','factual','identity.title','Title: Trap Game', '"Trap Game"'::jsonb,'confirmed',0.95,'proposed') RETURNING id`,
      [entityId],
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO claim_sources (claim_id, source_item_id, relationship, source_tier) VALUES ($1,$2,'supports','tier_4')`,
    [claim.id, sourceId],
  );

  await runSynthesizeAndVerify(entityId);

  const dRow = (
    await db.query<{ status: string; verifier_report: { verdict: string } }>(
      `SELECT status, verifier_report FROM game_dossiers WHERE game_id=$1`,
      [entityId],
    )
  ).rows[0]!;
  const findings = await db.query<{ finding_type: string; severity: string }>(
    `SELECT vf.finding_type, vf.severity FROM verifier_findings vf
       JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
       JOIN game_dossiers gd ON gd.id = vr.dossier_id WHERE gd.game_id=$1`,
    [entityId],
  );
  assert.ok(
    findings.rows.some((f) => f.finding_type === 'source_mismatch'),
    'tier-ceiling violation flagged',
  );
  assert.equal(
    dRow.verifier_report.verdict,
    'needs_review',
    'a high-severity finding blocks approval',
  );
  assert.equal(dRow.status, 'draft', 'not promoted to verified');
});

test('verifier catches a CONTRADICTION and rejects the dossier', async () => {
  const { sourceId, entityId } = await seedSourceAndEntity();
  const mk = async (val: string) =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
         VALUES ($1,'identity.release_date','factual','identity.release_date',$2,$3::jsonb,'confirmed',0.95,'proposed') RETURNING id`,
        [entityId, `Release: ${val}`, JSON.stringify(val)],
      )
    ).rows[0]!.id;
  const c1 = await mk('Early Access');
  const c2 = await mk('Released');
  for (const c of [c1, c2]) {
    await db.query(
      `INSERT INTO claim_sources (claim_id, source_item_id, relationship, source_tier) VALUES ($1,$2,'supports','tier_1')`,
      [c, sourceId],
    );
  }
  await db.query(
    `INSERT INTO claim_contradictions (claim_id, contradicts_claim_id, status) VALUES ($1,$2,'open')`,
    [c1, c2],
  );

  await runSynthesizeAndVerify(entityId);

  const dRow = (
    await db.query<{ status: string; verifier_report: { verdict: string } }>(
      `SELECT status, verifier_report FROM game_dossiers WHERE game_id=$1`,
      [entityId],
    )
  ).rows[0]!;
  const findings = await db.query<{ finding_type: string }>(
    `SELECT vf.finding_type FROM verifier_findings vf
       JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
       JOIN game_dossiers gd ON gd.id = vr.dossier_id WHERE gd.game_id=$1`,
    [entityId],
  );
  assert.ok(
    findings.rows.some((f) => f.finding_type === 'contradiction'),
    'contradiction flagged',
  );
  assert.equal(dRow.verifier_report.verdict, 'rejected', 'a critical finding rejects the draft');

  // Approval is refused while blockers are open (§3.5 #1).
  const dId = (
    await db.query<{ id: string }>(`SELECT id FROM game_dossiers WHERE game_id=$1`, [entityId])
  ).rows[0]!.id;
  const refused = await postApproveDossier(approveCtx, dId, { version: 1, scope: 'whole_version' });
  assert.equal(refused.ok, false);
  assert.equal(
    refused.error?.code,
    'POLICY_BLOCKED',
    'cannot approve a dossier with open verifier blockers',
  );
});
