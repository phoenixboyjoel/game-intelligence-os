/**
 * Phase-10 dogfood: run the READ-ONLY engine indexer over a REAL project (default: Bonesmash, the
 * studio's Godot analog-horror VN) and report the PR-005 byte-identical audit + the catalog it built.
 * This is evidence that the indexer works on real code, not just fixtures — run, not a hermetic test.
 *
 *   pnpm -F @gios/core exec tsx scripts/dogfood-index.ts "<absolute project path>"
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { pgliteDb, migrateUp } from '@gios/db';
import { setDbHandle, pool } from '../src/db/pool.js';
import { indexProject } from '../src/indexers/index-service.js';

const root =
  process.argv[2] ?? 'C:/Users/phoen/OneDrive/Desktop/Phoenix Feather Studios Projects/Bonesmash';

async function main(): Promise<void> {
  const store = mkdtempSync(join(tmpdir(), 'gios-dogfood-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = store;
  const db = await pgliteDb(); // in-memory; we only need the catalog tables for the report
  await migrateUp(db);
  setDbHandle(db);
  try {
    const slug = basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-');
    const proj = (
      await pool.query<{ id: string }>(
        `INSERT INTO projects (name, slug, engine, local_path) VALUES ($1, $2, 'godot', $3) RETURNING id`,
        [basename(root), slug, root],
      )
    ).rows[0]!;

    const result = await indexProject(proj.id, root);
    process.stdout.write(`\n=== DOGFOOD: read-only index of "${basename(root)}" ===\n`);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');

    const blocks = (
      await pool.query<{
        module_name: string | null;
        language: string | null;
        capability_tags: string[] | null;
      }>(
        `SELECT module_name, language, capability_tags FROM code_blocks WHERE project_id = $1 ORDER BY module_name`,
        [proj.id],
      )
    ).rows;
    process.stdout.write(
      `\n--- ${blocks.length} code module(s) indexed (real Bonesmash scripts) ---\n`,
    );
    for (const b of blocks) {
      process.stdout.write(
        `  • ${b.module_name ?? '(unnamed)'} [${b.language ?? '?'}] caps=${(b.capability_tags ?? []).join(',') || '—'}\n`,
      );
    }
    process.stdout.write(
      `\nPR-005 read-only verified (byte-identical pre/post): ${result.readOnlyVerified}\n`,
    );
  } finally {
    setDbHandle(null);
    await db.close();
    rmSync(store, { recursive: true, force: true });
    delete process.env.GIOS_OBJECT_STORE_DIR;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
