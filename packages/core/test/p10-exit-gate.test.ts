// p10-exit-gate.test.ts — the Phase-10 EXIT GATE ("Dogfood"). The cross-project intelligence thesis,
// proven hermetically (the REAL dogfood on Bonesmash is scripts/dogfood-index.ts — see decisions-log
// D-022 for the recorded run: 13 real modules, PR-005 byte-identical, 2 secrets caught):
//
//   G1  the itch.io store path RESOLVES (the classifier routed itch.io but no adapter existed → an
//       indie/itch link silently dead-routed; now it fetches via the credential-free web adapter).
//   G2  the read-only engine indexer over a real Godot project (the test fixture) is BYTE-IDENTICAL
//       (PR-005) and populates the code catalog — the same path the Bonesmash dogfood exercised.
//   G3  the Asset/Code Linker turns an external game's claim into a PROPOSED inspiration edge on an
//       indexed project's matching code module, CITING the claim as evidence (agents propose; humans
//       approve) — an inspiration edge on a real indexed project.
//
// Hermetic: embedded PGlite, no Docker, no live network/LLM.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle, pool } from '../src/db/pool.js';
import { indexProject } from '../src/indexers/index-service.js';
import { capabilityTagsFor } from '../src/indexers/index-base.js';
import { runAssetCodeLinker } from '../src/agents/linker.js';
import { makeP1Fetcher } from '../src/adapters/index.js';
import type { HttpGet } from '../src/adapters/adapter-base.js';

const GODOT_FIXTURE = fileURLToPath(new URL('./fixtures/godot-sample', import.meta.url));

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p10-store-'));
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
    'TRUNCATE projects, entities, claims, claim_sources, code_blocks, assets, dependency_edges, secret_scan_findings, inspiration_edges, missing_capabilities RESTART IDENTITY CASCADE;',
  );
});

test('G1: an itch.io store link resolves via the credential-free web adapter (no dead-route)', async () => {
  const ITCH_HTML = `<!doctype html><html><head><title>Cool Indie Game by Dev</title>
<script type="application/ld+json">{"@type":"VideoGame","name":"Cool Indie Game","genre":"Horror"}</script>
</head><body>itch page</body></html>`;
  const httpGet: HttpGet = async (url) =>
    /itch\.io/.test(url) ? { status: 200, text: ITCH_HTML } : { status: 404, text: '' };
  const fetcher = makeP1Fetcher(httpGet);

  const out = await fetcher({
    adapter: 'itch_io',
    canonical_url: 'https://dev.itch.io/cool-indie-game',
    data_boundary: 'metadata_only',
  });
  assert.equal(out.ok, true, 'itch.io is fetched (not "no adapter yet")');
  if (out.ok) {
    assert.ok(
      out.snapshot?.content.includes('Cool Indie Game'),
      'the itch page snapshot was captured',
    );
  }
});

test('G2: read-only index of a real Godot project — byte-identical (PR-005) + catalog populated', async () => {
  const proj = (
    await pool.query<{ id: string }>(
      `INSERT INTO projects (name, slug, engine, local_path) VALUES ('Fixture','fixture','godot',$1) RETURNING id`,
      [GODOT_FIXTURE],
    )
  ).rows[0]!;

  const result = await indexProject(proj.id, GODOT_FIXTURE);
  assert.equal(result.engine, 'godot', 'engine detected');
  assert.equal(result.readOnlyVerified, true, 'PR-005: project files byte-identical pre/post scan');
  assert.ok(result.codeBlocksWritten >= 1, 'real .gd modules were indexed into the code catalog');

  const blocks = (
    await pool.query<{ n: string }>(
      `SELECT count(*)::text n FROM code_blocks WHERE project_id=$1`,
      [proj.id],
    )
  ).rows[0]!;
  assert.ok(Number(blocks.n) >= 1, 'code_blocks persisted for the project');
});

test('G3: the linker proposes an inspiration edge from a game claim to a matching code module (cited)', async () => {
  // An indexed project with a movement-capable module.
  const proj = (
    await pool.query<{ id: string }>(
      `INSERT INTO projects (name, slug, engine) VALUES ('My Game','my-game','godot') RETURNING id`,
    )
  ).rows[0]!;
  await pool.query(
    `INSERT INTO code_blocks (project_id, engine, language, module_name, file_path, capability_tags)
     VALUES ($1, 'godot', 'gdscript', 'PlayerController', 'res://player.gd', ARRAY['movement']::text[])`,
    [proj.id],
  );

  // A tracked external game with an APPROVED factual claim (standing evidence) implying 'movement'.
  // The linker only cites approved/supported claims — a proposed/rejected claim is not evidence.
  const game = (
    await pool.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','Inspiring Game') RETURNING id`,
    )
  ).rows[0]!;
  // sanity: the tightened matcher tags this text 'movement' (and NOT off a stray word).
  assert.ok(
    capabilityTagsFor('', 'uses move_and_slide for tight player locomotion').includes('movement'),
    'matcher recognizes a real movement signal',
  );
  const claim = (
    await pool.query<{ id: string }>(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, claim_text, normalized_value, confidence, state)
       VALUES ($1, 'mechanic.locomotion', 'factual', 'Uses move_and_slide for tight player locomotion', '"move_and_slide"'::jsonb, 'confirmed', 'approved')
       RETURNING id`,
      [game.id],
    )
  ).rows[0]!;

  const result = await runAssetCodeLinker(game.id, proj.id);
  assert.ok(
    result.impliedCapabilities.includes('movement'),
    'the game implies a movement capability',
  );
  assert.ok(result.edgesProposed.length >= 1, 'a code_reference inspiration edge was proposed');

  const edge = (
    await pool.query<{ to_kind: string; status: string; evidence_claim_ids: string[] }>(
      `SELECT to_kind, status, evidence_claim_ids FROM inspiration_edges WHERE from_id=$1 LIMIT 1`,
      [game.id],
    )
  ).rows[0];
  assert.ok(edge, 'the edge was recorded');
  assert.equal(edge!.to_kind, 'code_block', 'it links to the internal code module');
  assert.equal(edge!.status, 'proposed', 'proposed — a human approves it in the Inspiration Graph');
  assert.ok(
    edge!.evidence_claim_ids.includes(claim.id),
    'the edge cites the exact claim as evidence (PR-006)',
  );
});

test('G4: the capability matcher fires on canonical engine node names (no trailing-\\b miss)', async () => {
  // Real Godot/Unity/Roblox class names append a 2D/3D or camelCase suffix; the matcher must still tag
  // them (a regression here silently drops audio/physics/animation/input edges — P10 review).
  const cases: Array<[string, string]> = [
    ['extends CharacterBody2D', 'movement'],
    ['var rb: RigidBody3D', 'movement'],
    ['$AudioStreamPlayer2D.play()', 'audio'],
    ['onready var anim = $AnimatedSprite2D', 'animation'],
    ['if event is InputEventKey:', 'input'],
    ['extends CollisionShape2D', 'physics'],
    ['shader_type canvas_item;', 'shader'],
    ['UserInputService.InputBegan', 'input'],
  ];
  for (const [content, tag] of cases) {
    assert.ok(capabilityTagsFor('Mod', content).includes(tag), `"${content}" should tag '${tag}'`);
  }
  // Precision still holds: a stray "run" in prose must NOT tag movement.
  assert.ok(
    !capabilityTagsFor('Notes', 'the player can run errands in the hub').includes('movement'),
    'a bare "run" does not falsely tag movement',
  );
});
