// migrations.test.ts — the schema runs, end to end, on the embedded PGlite database.
//
// This is the Phase-0 proof that 09-data-model.md is real SQL, not just prose: every migration
// applies in order on an in-memory PostgreSQL (WASM) build, the ledger tables exist, and the
// correctness invariants from §2 (NA-reason, idempotency) are enforced by the database itself.
// No Docker, no server.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pgliteDb, type Db } from '../src/db.js';
import { migrateUp, migrationStatus } from '../src/migrate.js';

let db: Db;

before(async () => {
  db = await pgliteDb(); // in-memory
  await migrateUp(db); // apply ALL migrations; throws naming the migration if any statement fails
});

after(async () => {
  await db.close();
});

test('every migration applies on embedded PGlite', async () => {
  const status = await migrationStatus(db);
  assert.ok(status.length >= 7, `expected >= 7 migrations, saw ${status.length}`);
  const pending = status.filter((s) => !s.applied).map((s) => s.name);
  assert.deepEqual(pending, [], `all migrations should be applied; pending: ${pending.join(', ')}`);
});

test('core ledger + ops tables exist', async () => {
  const tables = [
    'source_items',
    'entities',
    'claims',
    'claim_sources',
    'game_dossiers',
    'assets',
    'code_blocks',
    'worker_jobs',
    'data_boundaries',
    'audit_log',
  ];
  for (const t of tables) {
    const r = await db.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [`public.${t}`]);
    assert.ok(r.rows[0]?.t, `table "${t}" should exist`);
  }
});

test('§2 invariant: a claim with confidence=na MUST carry an na_reason (ck_na_reason)', async () => {
  await db.exec(
    `INSERT INTO entities (id, entity_type, canonical_name)
     VALUES ('00000000-0000-0000-0000-0000000000aa','game','Trap Subject')
     ON CONFLICT DO NOTHING;`,
  );
  await assert.rejects(
    db.query(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, claim_text, confidence)
       VALUES ($1,'release_date','factual','released 2025','na')`, // na with no na_reason
      ['00000000-0000-0000-0000-0000000000aa'],
    ),
    /check|ck_na_reason|constraint/i,
    'na confidence without na_reason must violate the CHECK',
  );
});

test('§2 invariant: an interpretive claim MUST cite an analysis_basis (ck_interp_basis)', async () => {
  await assert.rejects(
    db.query(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, claim_text, confidence)
       VALUES ($1,'player_fantasy','interpretive','feels tense','likely')`, // interpretive, no basis
      ['00000000-0000-0000-0000-0000000000aa'],
    ),
    /check|ck_interp_basis|constraint/i,
    'interpretive claim without analysis_basis must violate the CHECK',
  );
});

test('§19.2 invariant: source_items.idempotency_key is unique', async () => {
  await db.query(
    `INSERT INTO source_items (source_type, idempotency_key, submitted_by) VALUES ('url','IDEM-K1','joel')`,
  );
  await assert.rejects(
    db.query(
      `INSERT INTO source_items (source_type, idempotency_key, submitted_by) VALUES ('url','IDEM-K1','joel')`,
    ),
    /unique|duplicate/i,
    'a duplicate idempotency_key must be rejected by the unique index',
  );
});
