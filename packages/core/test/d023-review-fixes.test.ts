// d023-review-fixes.test.ts — regression guards for the post-completion whole-app adversarial review
// (decisions-log D-023). Each test pins a CONFIRMED defect's fix so it cannot silently come back.
// Hermetic: embedded PGlite, no Docker, no live network/LLM.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle, pool } from '../src/db/pool.js';
import { completeWithFallback } from '../src/providers/registry.js';
import { MockProvider } from '../src/providers/mock-provider.js';
import { BoundaryViolationError } from '../src/services/data-boundary.js';
import { backupAll, restoreAll, isValidBackup } from '../src/services/backup.js';
import { claimNextJob } from '../src/queue/worker.js';
import { dispatchWorkerJob } from '../src/queue/dispatch.js';
import { postApproveDossier, postReviewClaim } from '../src/api/handlers.js';
import { parseWebArticle } from '../src/adapters/web-article.js';
import { scanSecrets } from '../src/indexers/index-base.js';
import { indexProject } from '../src/indexers/index-service.js';
import { z } from 'zod';

let db: Db;
let storeDir: string;
const admin = (scopes: string[]) => ({ principalId: 'joel', scopes, requestId: 'd023' });

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-d023-store-'));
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
    'TRUNCATE projects, entities, source_items, claims, claim_sources, claim_contradictions, game_dossiers, verifier_reports, verifier_findings, code_blocks, assets, dependency_edges, worker_jobs, audit_log RESTART IDENTITY CASCADE;',
  );
});

const enrich = { player_fantasy: 'x' };
const mock = new MockProvider(() => enrich);
const req = (sourceItemIds: string[]) => ({
  schema: z.object({ player_fantasy: z.string() }),
  model: 'default',
  messages: [{ role: 'user' as const, content: 'go' }],
  promptVersion: 'v0',
  schemaVersion: 'v0',
  credentialHandle: 'mock',
  egress: { kind: 'verbatim_text' as const, sourceItemIds },
});

// ---- C2/H5/M7: the egress gate actually fires on the provider seam ---------------------------------

test('egress gate BLOCKS external-model egress for a local_only source (gate is not dead code)', async () => {
  const src = (
    await pool.query<{ id: string }>(
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key)
       VALUES ('url','linked','local_only','joel','d023-local') RETURNING id`,
    )
  ).rows[0]!;
  await assert.rejects(
    () => completeWithFallback(req([src.id]), { adapters: [mock] }),
    (e) => e instanceof BoundaryViolationError,
    'a local_only source must block external-model egress at completeWithFallback',
  );
});

test('egress gate ALLOWS egress once the source is opted into external_model_allowed', async () => {
  const src = (
    await pool.query<{ id: string }>(
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key)
       VALUES ('url','linked','external_model_allowed','joel','d023-ext') RETURNING id`,
    )
  ).rows[0]!;
  const { result } = await completeWithFallback(req([src.id]), { adapters: [mock] });
  assert.equal(result.refused, false, 'an opted-in source proceeds to the provider');
});

// ---- H1: restore validates BEFORE it truncates (an empty/malformed POST cannot wipe the ledger) ----

test('restore REJECTS an empty/malformed backup and leaves the ledger untouched', async () => {
  await pool.query(`INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Keep Me')`);
  for (const bad of [{}, { version: 2 }, { version: 1 }, { version: 1, tables: {} }]) {
    await assert.rejects(
      () => restoreAll(bad as never),
      /VALIDATION/,
      `malformed backup ${JSON.stringify(bad)} must be rejected before any TRUNCATE`,
    );
  }
  const n = (await pool.query<{ n: string }>(`SELECT count(*)::text n FROM entities`)).rows[0]!;
  assert.equal(n.n, '1', 'the ledger row survived every rejected restore (no disguised wipe)');
  assert.equal(isValidBackup({ version: 1, tables: { entities: [{}] } }), true);
  assert.equal(isValidBackup({ version: 1, tables: {} }), false);
});

test('a valid backup still round-trips (truncate+restore in one transaction)', async () => {
  await pool.query(
    `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Round Trip')`,
  );
  const backup = await backupAll();
  await pool.query(`INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Extra')`);
  const res = await restoreAll(backup);
  assert.ok(res.rowsRestored >= 1);
  const names = (
    await pool.query<{ canonical_name: string }>(`SELECT canonical_name FROM entities`)
  ).rows.map((r) => r.canonical_name);
  assert.deepEqual(names, ['Round Trip'], 'restore returned exactly the snapshot state');
});

// ---- H2: dossier approval never promotes a claim that is part of an OPEN contradiction -------------

test('approving a dossier does NOT promote contradicted claims to canonical', async () => {
  const ent = (
    await pool.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Conflicted') RETURNING id`,
    )
  ).rows[0]!;
  const mk = async (text: string) =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, state)
         VALUES ($1,'identity.release_date','factual','identity.release_date',$2,$3::jsonb,'likely','proposed') RETURNING id`,
        [ent.id, text, JSON.stringify(text)],
      )
    ).rows[0]!.id;
  const a = await mk('2024');
  const b = await mk('2023');
  const clean = (
    await pool.query<{ id: string }>(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, state)
       VALUES ($1,'identity.title','factual','identity.title','Title','"Title"'::jsonb,'confirmed','proposed') RETURNING id`,
      [ent.id],
    )
  ).rows[0]!.id;
  await pool.query(
    `INSERT INTO claim_contradictions (claim_id, contradicts_claim_id, status) VALUES ($1,$2,'open')`,
    [a, b],
  );
  const d = (
    await pool.query<{ id: string; version: number }>(
      `INSERT INTO game_dossiers (game_id, version, status, dossier_json) VALUES ($1,1,'draft','{}'::jsonb) RETURNING id, version`,
      [ent.id],
    )
  ).rows[0]!;

  const res = await postApproveDossier(admin(['dossier:approve']), d.id, {
    version: d.version,
    scope: 'whole_version',
  });
  assert.equal(res.ok, true, 'approval proceeds (no verifier blockers seeded)');
  const state = async (id: string) =>
    (await pool.query<{ state: string }>(`SELECT state FROM claims WHERE id=$1`, [id])).rows[0]!
      .state;
  assert.equal(await state(a), 'proposed', 'contradicted claim A is NOT promoted');
  assert.equal(await state(b), 'proposed', 'contradicted claim B is NOT promoted');
  assert.equal(await state(clean), 'approved', 'the non-contradicted claim IS promoted');
});

test('rejecting one side of a contradiction CLOSES the edge so the survivor is promotable', async () => {
  const ent = (
    await pool.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Resolve Me') RETURNING id`,
    )
  ).rows[0]!;
  const mk = async (text: string) =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, state)
         VALUES ($1,'identity.release_date','factual','identity.release_date',$2,$3::jsonb,'likely','proposed') RETURNING id`,
        [ent.id, text, JSON.stringify(text)],
      )
    ).rows[0]!.id;
  const a = await mk('2024');
  const b = await mk('2023');
  await pool.query(
    `INSERT INTO claim_contradictions (claim_id, contradicts_claim_id, status) VALUES ($1,$2,'open')`,
    [a, b],
  );
  // Reject the false claim A via the review handler.
  const res = await postReviewClaim(admin(['claim:review']), a, {
    action: 'reject',
    reason: 'wrong year',
  });
  assert.equal(res.ok, true, 'reject succeeds');
  const openEdges = (
    await pool.query<{ n: string }>(
      `SELECT count(*)::text n FROM claim_contradictions WHERE status='open' AND (claim_id=$1 OR contradicts_claim_id=$1)`,
      [a],
    )
  ).rows[0]!;
  assert.equal(
    openEdges.n,
    '0',
    'the contradiction edge is resolved on reject (survivor unblocked)',
  );

  // The survivor B is now promotable by a dossier approve (not excluded by an open edge).
  const d = (
    await pool.query<{ id: string; version: number }>(
      `INSERT INTO game_dossiers (game_id, version, status, dossier_json) VALUES ($1,1,'draft','{}'::jsonb) RETURNING id, version`,
      [ent.id],
    )
  ).rows[0]!;
  await postApproveDossier(admin(['dossier:approve']), d.id, {
    version: d.version,
    scope: 'whole_version',
  });
  const bState = (await pool.query<{ state: string }>(`SELECT state FROM claims WHERE id=$1`, [b]))
    .rows[0]!;
  assert.equal(
    bState.state,
    'approved',
    'the surviving claim B is promoted (no longer edge-blocked)',
  );
});

// ---- H6: a failed_retryable job is re-claimed once its backoff cooldown has elapsed ----------------

test('retry is live: a failed_retryable job past its cooldown is re-claimed', async () => {
  const { jobId } = await dispatchWorkerJob({
    lane: 'manual',
    jobType: 'intake_classify',
    idempotencyKey: 'd023-retry',
    payload: {
      job_type: 'intake_classify',
      source_item_id: '00000000-0000-0000-0000-000000000000',
    },
  });
  // Simulate the failJob retry branch: parked failed_retryable with an elapsed cooldown.
  await pool.query(
    `UPDATE worker_jobs SET status='failed_retryable', not_before = now() - interval '1 second' WHERE id=$1`,
    [jobId],
  );
  const claimed = await claimNextJob(['manual']);
  assert.ok(claimed, 'the failed_retryable job was re-claimed (backoff is not dead)');
  assert.equal(claimed!.id, jobId);

  // A failed_retryable job still in cooldown is NOT claimed yet.
  await pool.query(
    `UPDATE worker_jobs SET status='failed_retryable', not_before = now() + interval '1 hour' WHERE id=$1`,
    [jobId],
  );
  assert.equal(await claimNextJob(['manual']), null, 'still-cooling job is not claimed early');
});

// ---- M4 / M6: parser/scanner regex fixes -----------------------------------------------------------

test('M4: OpenGraph meta value with an apostrophe is not truncated', () => {
  const html = `<html><head><meta property="og:title" content="Baldur's Gate 3" /></head></html>`;
  const facts = parseWebArticle(html, 'https://example.com/x');
  const title = facts.find((f) => f.fieldPath === 'identity.title');
  assert.ok(title, 'a title fact was parsed');
  assert.equal(title!.value, "Baldur's Gate 3", 'the apostrophe-bearing value is intact');
});

test('M6: the secret scanner catches underscore-prefixed key names', () => {
  const secretValue = 'abcdef1234567890ABCDEFvalue';
  for (const line of [
    `client_secret = "${secretValue}"`,
    `refresh_token: "abcdefghijklmnopqrstuvwx"`,
    `app_password=superlongsecretvalue123456`,
  ]) {
    const hits = scanSecrets(line);
    assert.ok(hits.length >= 1, `should flag a secret in: ${line}`);
    // The redaction never carries the full secret value (non-negotiable #7).
    assert.ok(
      !hits.some((h) => h.redactedExcerpt.includes(secretValue)),
      'never leaks the raw value',
    );
  }
});

// ---- H3 / H4: Unity GUID edge resolution + per-(file,module) edge attribution -----------------------

test('H3/H4: a Unity scene→script GUID edge resolves to the code block (not dropped)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gios-d023-unity-'));
  try {
    mkdirSync(join(root, 'Assets'), { recursive: true });
    mkdirSync(join(root, 'ProjectSettings'), { recursive: true });
    writeFileSync(
      join(root, 'ProjectSettings', 'ProjectVersion.txt'),
      'm_EditorVersion: 6000.0.0f1\n',
    );
    // A C# script and its .meta declaring a GUID.
    const guid = 'abcdef0123456789abcdef0123456789';
    writeFileSync(
      join(root, 'Assets', 'Player.cs'),
      'public class Player { public void Move(){} }\n',
    );
    writeFileSync(join(root, 'Assets', 'Player.cs.meta'), `fileFormatVersion: 2\nguid: ${guid}\n`);
    // A scene that references the script by {fileID, guid}.
    writeFileSync(
      join(root, 'Assets', 'Main.unity'),
      `--- !u!114\nMonoBehaviour:\n  m_Script: {fileID: 11500000, guid: ${guid}, type: 3}\n`,
    );
    const proj = (
      await pool.query<{ id: string }>(
        `INSERT INTO projects (name, slug, engine, local_path) VALUES ('U','u','unity',$1) RETURNING id`,
        [root],
      )
    ).rows[0]!;
    const result = await indexProject(proj.id, root);
    assert.equal(result.engine, 'unity');
    const edge = (
      await pool.query<{ dst_kind: string; relation: string }>(
        `SELECT de.dst_kind, de.relation
           FROM dependency_edges de
          WHERE de.project_id=$1 AND de.relation='references_guid'`,
        [proj.id],
      )
    ).rows;
    assert.ok(edge.length >= 1, 'the scene→script GUID edge was resolved + stored (H3)');
    assert.equal(edge[0]!.dst_kind, 'code_block', 'it resolved to the code block, not dropped');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
