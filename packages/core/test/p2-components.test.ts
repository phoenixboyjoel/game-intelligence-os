// p2-components.test.ts — the Phase-2 named components beyond the multi-source pipeline:
// Design Analyst + Market Analyst (draft), screenshot/vision extraction (observation vs inference,
// never identify private people), and hybrid-retrieval evidence packs (contradiction + stale).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { MockProvider } from '../src/providers/mock-provider.js';
import { runDesignAnalyst, runMarketAnalystDraft } from '../src/agents/analysts.js';
import { extractVision } from '../src/agents/vision.js';
import { assembleEvidencePack, searchSources } from '../src/services/search.js';

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p2c-store-'));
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
    'TRUNCATE source_items, entities, claims, claim_sources, claim_contradictions, source_media RESTART IDENTITY CASCADE;',
  );
});

async function seedGame(): Promise<string> {
  const ent = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Liar''s Bar') RETURNING id`,
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
     VALUES ($1,'identity.title','factual','identity.title','Title','"Liar''s Bar"'::jsonb,'confirmed',0.95,'proposed')`,
    [ent.id],
  );
  return ent.id;
}

const provider = new MockProvider((req) => {
  switch (req.promptVersion) {
    case 'design-analyst.v0':
      return {
        lessons: [
          {
            field_path: 'core_loops',
            text: 'Round-based hidden-information bluffing.',
            inferred: true,
          },
        ],
      };
    case 'market-analyst-draft.v0':
      return {
        hypotheses: [
          {
            signal_class: 'opportunity',
            text: 'Party social-deception lane is hot and prototypeable.',
          },
        ],
      };
    case 'vision.v0':
      return {
        width: 1920,
        height: 1080,
        visible_text: 'PLAY',
        observations: ['Top-down poker table UI', 'High-contrast playing cards'],
        inferences: ['Readable at a glance for party play'],
        identifies_private_person: true,
      };
    default:
      return {};
  }
});

test('Design Analyst writes labeled interpretive lessons (analysis_basis, speculative)', async () => {
  const entityId = await seedGame();
  const n = await runDesignAnalyst(entityId, provider);
  assert.ok(n >= 1, 'at least one design lesson written');
  const row = (
    await db.query<{ claim_class: string; confidence: string; analysis_basis: string | null }>(
      `SELECT claim_class, confidence::text AS confidence, analysis_basis FROM claims WHERE claim_type LIKE 'design.%' LIMIT 1`,
    )
  ).rows[0]!;
  assert.equal(row.claim_class, 'interpretive');
  assert.equal(row.confidence, 'speculative');
  assert.ok(row.analysis_basis, 'interpretive lesson cites an analysis basis (never blank)');
});

test('Market Analyst (draft) writes labeled hypotheses and REJECTS invented sales numbers', async () => {
  const entityId = await seedGame();
  const n = await runMarketAnalystDraft(entityId, provider);
  assert.ok(n >= 1, 'a market hypothesis was written');
  const row = (
    await db.query<{ claim_class: string }>(
      `SELECT claim_class FROM claims WHERE claim_type LIKE 'market.%' LIMIT 1`,
    )
  ).rows[0]!;
  assert.equal(row.claim_class, 'predictive', 'market drafts are predictive hypotheses, not facts');

  // A provider that returns a concrete sales figure must be rejected (no invented sales/revenue).
  const salesProvider = new MockProvider(() => ({
    hypotheses: [{ signal_class: 'opportunity', text: 'Sold 500,000 copies in week one.' }],
  }));
  await assert.rejects(() => runMarketAnalystDraft(entityId, salesProvider), /sales\/revenue/);
});

test('Vision extraction separates observations from inferences and NEVER identifies a private person', async () => {
  const src = (
    await db.query<{ id: string }>(
      // external_model_allowed: the user opened this screenshot to external vision analysis. The
      // data-boundary gate (vision.ts) blocks the screenshot egress below this level, so a private
      // (local/metadata-only) screenshot is never sent to the model — vision simply yields nothing.
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key)
     VALUES ('screenshot','fetched','external_model_allowed','joel','vis-1') RETURNING id`,
    )
  ).rows[0]!;
  const res = await extractVision(
    { sourceItemId: src.id, imageUri: 'object-store://img/1', imageHash: 'deadbeef' },
    provider,
  );
  assert.ok(res.observations >= 2, 'observations recorded as facts');
  assert.ok(res.inferences >= 1, 'inferences recorded separately');
  assert.equal(
    res.personIdentificationBlocked,
    true,
    'a present person triggered the privacy guardrail',
  );

  const obs = (
    await db.query<{ claim_class: string; confidence: string }>(
      `SELECT claim_class, confidence::text AS confidence FROM claims WHERE claim_type='vision.observation' LIMIT 1`,
    )
  ).rows[0]!;
  assert.equal(obs.claim_class, 'factual');
  const inf = (
    await db.query<{ claim_class: string }>(
      `SELECT claim_class FROM claims WHERE claim_type='vision.inference' LIMIT 1`,
    )
  ).rows[0]!;
  assert.equal(inf.claim_class, 'interpretive');
  // No claim stores a person identification, and a policy note records the suppression.
  const note = (
    await db.query<{ policy_notes: unknown }>(`SELECT policy_notes FROM source_items WHERE id=$1`, [
      src.id,
    ])
  ).rows[0]!;
  assert.match(JSON.stringify(note.policy_notes), /vision_privacy/);
});

test('Evidence pack surfaces contradictions and stale warnings; FTS keeps source ids', async () => {
  const ent = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Pack Game') RETURNING id`,
    )
  ).rows[0]!;
  const src = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, title, raw_text, state, privacy_mode, submitted_by, idempotency_key)
     VALUES ('url','Pack Game review','a tense bluffing party game','linked','metadata_only','joel','pack-src') RETURNING id`,
    )
  ).rows[0]!;
  // Two release_date claims that disagree (contradiction) + one stale claim.
  const mk = async (val: string, stale: boolean) =>
    (
      await db.query<{ id: string }>(
        `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state, stale_after)
       VALUES ($1,'identity.release_date','factual','identity.release_date',$2,$3::jsonb,'confirmed',0.95,'proposed',$4) RETURNING id`,
        [
          ent.id,
          `Release ${val}`,
          JSON.stringify(val),
          stale ? new Date(Date.now() - 86400000).toISOString() : null,
        ],
      )
    ).rows[0]!.id;
  const c1 = await mk('2024-09-02', true);
  const c2 = await mk('2023-01-01', false);
  for (const c of [c1, c2]) {
    await db.query(
      `INSERT INTO claim_sources (claim_id, source_item_id, relationship, source_tier) VALUES ($1,$2,'supports','tier_1')`,
      [c, src.id],
    );
  }
  await db.query(
    `INSERT INTO claim_contradictions (claim_id, contradicts_claim_id, status) VALUES ($1,$2,'open')`,
    [c1, c2],
  );

  const pack = await assembleEvidencePack(ent.id);
  assert.ok(pack.contradictionCount >= 1, 'evidence pack surfaces the contradiction');
  assert.ok(pack.staleCount >= 1, 'evidence pack surfaces the stale warning');
  const field = pack.fields.find((f) => f.fieldPath === 'identity.release_date')!;
  assert.ok(field.contradicted && field.stale, 'the field is flagged contradicted + stale');
  assert.ok(field.sourceIds.includes(src.id), 'every evidence field keeps its source id');

  const hits = await searchSources('bluffing party');
  assert.ok(
    hits.some((h) => h.sourceId === src.id),
    'FTS finds the source and keeps its id',
  );
});
