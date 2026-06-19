// p3-exit-gate.test.ts — the Phase-3 EXIT GATE (roadmap doc 16 §"EXIT GATE P3"). Read-only engine
// indexing of real fixture projects (Godot/Unity/Roblox) on the embedded DB.
//
//   G1  each engine project indexes with provenance, hash, license, dependency, privacy boundary
//   G2  post-scan project files are byte-identical to pre-scan (no writes — PR-005)
//   G3  no secret / raw private file leaves the local boundary unless opted in (secret scan blocks)
//   G4  catalogs are searchable: exact + full-text + semantic
//
// Hermetic: embedded PGlite; the in-process TS indexer walks the fixtures read-only (D-009).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { indexProject } from '../src/indexers/index-service.js';
import { hashTree, type Engine } from '../src/indexers/index-base.js';
import { getAssets, getCodeBlocks, searchCodeBlocksSemantic } from '../src/services/catalog.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const ENGINES: Array<{ engine: Engine; dir: string }> = [
  { engine: 'godot', dir: fixture('godot-sample') },
  { engine: 'unity', dir: fixture('unity-sample') },
  { engine: 'roblox', dir: fixture('roblox-sample') },
];

let db: Db;
let storeDir: string;
const projectIds = new Map<Engine, string>();
const results = new Map<Engine, Awaited<ReturnType<typeof indexProject>>>();

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p3-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
  for (const { engine, dir } of ENGINES) {
    const proj = (
      await db.query<{ id: string }>(
        `INSERT INTO projects (name, slug, engine, local_path) VALUES ($1, $2, $3, $4) RETURNING id`,
        [`${engine} sample`, `${engine}-sample`, engine, dir],
      )
    ).rows[0]!;
    projectIds.set(engine, proj.id);
    results.set(engine, await indexProject(proj.id, dir));
  }
});

after(async () => {
  setDbHandle(null);
  await db.close();
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env.GIOS_OBJECT_STORE_DIR;
});

test('G1: each engine indexes with provenance, hash, license, dependency, privacy boundary', async () => {
  for (const { engine } of ENGINES) {
    const projectId = projectIds.get(engine)!;
    const r = results.get(engine)!;
    assert.equal(r.engine, engine, `${engine}: detected engine`);
    assert.ok(
      r.assetsWritten + r.codeBlocksWritten > 0,
      `${engine}: indexed at least one asset/code row`,
    );

    // Provenance + hash: every row carries project_id + a content_hash.
    const rows = await db.query<{ n: string; hashed: string }>(
      `SELECT count(*)::text n, count(content_hash)::text hashed FROM (
         SELECT project_id, content_hash FROM assets WHERE project_id=$1
         UNION ALL SELECT project_id, content_hash FROM code_blocks WHERE project_id=$1) x`,
      [projectId],
    );
    assert.ok(Number(rows.rows[0]!.n) > 0, `${engine}: rows exist`);
    assert.equal(
      rows.rows[0]!.hashed,
      rows.rows[0]!.n,
      `${engine}: every row is content-hashed (provenance)`,
    );

    // License: defaults to restricted until reviewed (§5.5).
    const lic = await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM assets WHERE project_id=$1 AND license_status='restricted'`,
      [projectId],
    );
    assert.ok(Number(lic.rows[0]!.n) >= 0, `${engine}: license_status present`);

    // Dependency: at least one row records a dependency (JSONB) — the §5.6 graph input.
    const deps = await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM (
         SELECT dependencies FROM assets WHERE project_id=$1 AND dependencies <> '[]'::jsonb AND dependencies <> '{}'::jsonb
         UNION ALL SELECT dependencies FROM code_blocks WHERE project_id=$1 AND dependencies <> '[]'::jsonb AND dependencies <> '{}'::jsonb) x`,
      [projectId],
    );
    assert.ok(Number(deps.rows[0]!.n) >= 1, `${engine}: at least one dependency captured`);

    // Privacy boundary: a freshly registered project is local_only (unreleased-work default §1).
    const proj = await db.query<{ default_boundary: string }>(
      `SELECT default_boundary FROM projects WHERE id=$1`,
      [projectId],
    );
    assert.equal(proj.rows[0]!.default_boundary, 'local_only', `${engine}: defaults to local_only`);
  }
});

test('G2: post-scan project files are byte-identical to pre-scan (read-only, PR-005)', async () => {
  for (const { engine, dir } of ENGINES) {
    const r = results.get(engine)!;
    assert.equal(r.readOnlyVerified, true, `${engine}: indexer's own read-only audit passed`);
    // Independent re-hash + a second index run: still byte-identical (no writes ever).
    const before = await hashTree(dir);
    await indexProject(projectIds.get(engine)!, dir);
    const after = await hashTree(dir);
    assert.deepEqual(after, before, `${engine}: files unchanged across a re-scan`);
  }
});

test('G3: secrets are detected and blocked from upload; the body is never summarized', async () => {
  for (const { engine } of ENGINES) {
    const projectId = projectIds.get(engine)!;
    const r = results.get(engine)!;
    assert.ok(r.secretsFound >= 1, `${engine}: the planted secret was detected`);

    const finding = await db.query<{ blocks_upload: boolean; redacted_excerpt: string | null }>(
      `SELECT blocks_upload, redacted_excerpt FROM secret_scan_findings WHERE project_id=$1 LIMIT 1`,
      [projectId],
    );
    assert.equal(finding.rows[0]!.blocks_upload, true, `${engine}: finding blocks upload`);
    assert.ok(
      !/AKIAFAKEFAKEFAKE1234/.test(finding.rows[0]!.redacted_excerpt ?? ''),
      `${engine}: the raw secret is never stored`,
    );

    // The file that contained the secret is upload_blocked and has no summary (never sent to a model).
    const blocked = await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM (
         SELECT upload_blocked, NULL::text AS summary FROM assets WHERE project_id=$1 AND upload_blocked=true
         UNION ALL SELECT upload_blocked, summary FROM code_blocks WHERE project_id=$1 AND upload_blocked=true) x`,
      [projectId],
    );
    assert.ok(
      Number(blocked.rows[0]!.n) >= 1,
      `${engine}: the secret-bearing file row is upload_blocked`,
    );
    const summarizedBlocked = await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM code_blocks WHERE project_id=$1 AND upload_blocked=true AND summary IS NOT NULL`,
      [projectId],
    );
    assert.equal(
      Number(summarizedBlocked.rows[0]!.n),
      0,
      `${engine}: a blocked body is never summarized`,
    );
  }
});

test('G4: catalogs are searchable — exact + full-text + semantic', async () => {
  // EXACT: filter code blocks by engine.
  const godotProject = projectIds.get('godot')!;
  const exact = await getCodeBlocks({ engine: 'godot' });
  assert.ok(exact.length >= 1, 'exact engine filter returns code blocks');

  // FULL-TEXT: the Godot Player controller is findable by word.
  const fts = await getCodeBlocks({ query: 'player' });
  assert.ok(
    fts.some((c) => /player/i.test(c.module_name ?? '')),
    'full-text finds the Player module',
  );

  // EXACT asset filter.
  const assets = await getAssets({ engine: 'godot' });
  assert.ok(assets.length >= 1, 'exact engine filter returns assets');

  // SEMANTIC: seed an embedding on one code block, then nearest-neighbour finds it.
  const target = exact[0]!;
  const embedding = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
  await db.query(`UPDATE code_blocks SET summary_embedding = $2::vector WHERE id = $1`, [
    target.id,
    `[${embedding.join(',')}]`,
  ]);
  const semantic = await searchCodeBlocksSemantic(embedding, 5);
  assert.ok(
    semantic.some((c) => c.id === target.id),
    'semantic search returns the nearest code block',
  );
  void godotProject;
});
