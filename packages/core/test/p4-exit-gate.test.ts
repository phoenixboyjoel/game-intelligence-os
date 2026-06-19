// p4-exit-gate.test.ts — the Phase-4 EXIT GATE (roadmap doc 16 §"EXIT GATE P4"). The inspiration
// bridge joins external evidence (P1 claims) to internal endpoints (P3 code/assets).
//
//   G1  an approved external claim links to an internal code/asset edge showing evidence + approval
//   G2  missing capabilities surface on the project page
//   G3  a close inspiration cannot be approved without an ethical adaptation note
//   G4  engine-specific implementation notes are non-generic and cite engine constraints
//
// Hermetic: embedded PGlite; deterministic linker/analyst (no live LLM).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { runAssetCodeLinker } from '../src/agents/linker.js';
import { runImplementationAnalyst } from '../src/agents/implementation-analyst.js';
import {
  approveInspirationEdge,
  createInspirationEdge,
  createPrototypeFromEdge,
  getProjectPage,
} from '../src/services/inspiration.js';

let db: Db;

before(async () => {
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
});
after(async () => {
  setDbHandle(null);
  await db.close();
});
beforeEach(async () => {
  await db.exec(
    'TRUNCATE entities, claims, projects, code_blocks, assets, inspiration_edges, missing_capabilities, prototype_tasks, audit_log RESTART IDENTITY CASCADE;',
  );
});

/** Seed a reference game (implies inventory + networking) and a project that has only inventory. */
async function seed(): Promise<{ gameId: string; projectId: string; codeBlockId: string }> {
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Card Brawler') RETURNING id`,
    )
  ).rows[0]!;
  const mk = (text: string, fp: string, val: string) =>
    db.query(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
       VALUES ($1,$2,'factual',$3,$4,$5::jsonb,'confirmed',0.95,'approved')`,
      [game.id, fp, fp, text, val],
    );
  await mk(
    'Players manage an inventory of cards',
    'classification.tags',
    JSON.stringify(['inventory', 'cards']),
  );
  await mk(
    'A 4-player multiplayer party game',
    'classification.player_count',
    JSON.stringify('4-player multiplayer'),
  );

  const project = (
    await db.query<{ id: string }>(
      `INSERT INTO projects (name, slug, engine, local_path) VALUES ('Dealer''s Choice','dealers-choice','godot','/tmp/dc') RETURNING id`,
    )
  ).rows[0]!;
  const code = (
    await db.query<{ id: string }>(
      `INSERT INTO code_blocks (project_id, engine, language, module_name, file_path, content_hash, public_api, dependencies, capability_tags)
     VALUES ($1,'godot','gdscript','InventorySystem','inventory.gd','h1','{}'::jsonb,'[]'::jsonb,'{inventory}') RETURNING id`,
      [project.id],
    )
  ).rows[0]!;
  return { gameId: game.id, projectId: project.id, codeBlockId: code.id };
}

test('G1: an approved external claim links to an internal edge that shows evidence + approval state', async () => {
  const { gameId, projectId } = await seed();
  const result = await runAssetCodeLinker(gameId, projectId);
  assert.ok(
    result.impliedCapabilities.includes('inventory'),
    'linker implied an inventory capability',
  );
  assert.ok(result.edgesProposed.length >= 1, 'linker proposed at least one internal edge');

  const edgeId = result.edgesProposed[0]!;
  const before = (
    await db.query<{
      status: string;
      evidence_claim_ids: string[];
      from_kind: string;
      to_kind: string;
    }>(`SELECT status, evidence_claim_ids, from_kind, to_kind FROM inspiration_edges WHERE id=$1`, [
      edgeId,
    ])
  ).rows[0]!;
  assert.equal(before.status, 'proposed', 'edges start as proposals (agents propose)');
  assert.ok(before.evidence_claim_ids.length >= 1, 'the edge cites its evidence claims (PR-006)');
  assert.equal(before.to_kind, 'code_block');

  const approved = await approveInspirationEdge(edgeId, 'joel');
  assert.equal(approved.ok, true, 'a code_reference edge approves (not a close borrow)');
  const after = (
    await db.query<{ status: string; approved_by: string | null }>(
      `SELECT status, approved_by FROM inspiration_edges WHERE id=$1`,
      [edgeId],
    )
  ).rows[0]!;
  assert.equal(after.status, 'approved');
  assert.equal(after.approved_by, 'joel');
  const audit = await db.query(
    `SELECT 1 FROM audit_log WHERE action='approval' AND target_kind='inspiration_edge' AND target_id=$1`,
    [edgeId],
  );
  assert.equal(audit.rows.length, 1, 'approval is audited');
  void projectId;
});

test('G2: missing capabilities surface on the project page', async () => {
  const { gameId, projectId } = await seed();
  const result = await runAssetCodeLinker(gameId, projectId);
  assert.ok(result.missingCapabilities.includes('networking'), 'networking is missing internally');

  const page = await getProjectPage(projectId);
  assert.ok(page, 'project page assembled');
  assert.ok(
    page!.missingCapabilities.some((m) => m.capability === 'networking'),
    'the project page shows the missing networking capability',
  );
});

test('G3: a close inspiration cannot be approved without an ethical adaptation note', async () => {
  const { gameId, projectId } = await seed();
  const edgeId = await createInspirationEdge({
    fromKind: 'game',
    fromId: gameId,
    toKind: 'project',
    toId: projectId,
    edgeType: 'borrow_structurally', // a CLOSE inspiration
    rationale: 'Borrow the round structure closely.',
  });
  const refused = await approveInspirationEdge(edgeId, 'joel');
  assert.equal(refused.ok, false, 'a close borrow is refused without an ethical note');
  assert.equal(refused.error?.code, 'POLICY_BLOCKED');

  const ok = await approveInspirationEdge(edgeId, 'joel', {
    ethicalNote:
      'Re-theme entirely; change scoring, art, and naming; cite as inspiration not clone.',
  });
  assert.equal(ok.ok, true, 'with an ethical adaptation note it can be approved');
  const row = (
    await db.query<{ status: string; ethical_note: string | null }>(
      `SELECT status, ethical_note FROM inspiration_edges WHERE id=$1`,
      [edgeId],
    )
  ).rows[0]!;
  assert.equal(row.status, 'approved');
  assert.ok(row.ethical_note, 'the ethical note is recorded on the canonical edge');

  // A prototype task can be spun from an edge (P4-T8).
  const taskId = await createPrototypeFromEdge(edgeId, {
    title: 'Greybox the round-flip',
    engine: 'godot',
  });
  assert.ok(taskId, 'a prototype task is created from the edge');
});

test('G4: engine-specific implementation notes are non-generic and cite engine constraints', async () => {
  const { gameId } = await seed();
  const godot = await runImplementationAnalyst(gameId, 'godot');
  const unity = await runImplementationAnalyst(gameId, 'unity');

  assert.ok(
    godot.requiredSystems.includes('inventory') && godot.requiredSystems.includes('networking'),
    'required systems derived from evidence',
  );
  assert.match(
    godot.notes,
    /PackedScene|CharacterBody|_physics_process|ENetMultiplayerPeer|@rpc/,
    'Godot notes cite Godot constructs',
  );
  assert.match(
    unity.notes,
    /MonoBehaviour|ScriptableObject|Netcode|FixedUpdate|Cinemachine/,
    'Unity notes cite Unity constructs',
  );
  assert.doesNotMatch(
    unity.notes,
    /PackedScene|ENetMultiplayerPeer/,
    'Unity notes are not Godot filler',
  );
  assert.notEqual(godot.notes, unity.notes, 'notes are engine-specific, not generic');
  assert.ok(godot.prototypeTasks.length >= 1, 'prototype tasks proposed');
});
