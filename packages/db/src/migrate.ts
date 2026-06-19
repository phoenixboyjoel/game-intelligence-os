// migrate.ts
// Forward / rollback migration runner for @gios/db over the numbered SQL files in migrations/.
//
// Source of truth: docs/plan/09-data-model.md §14 ("Versioned, forward-only SQL migrations …
// reversible via a paired down where practical"). Each .sql file is split into an @UP section
// and an @DOWN section by the `-- @UP` / `-- @DOWN` delimiters.
//
// Runs against the `Db` seam (db.ts) so the SAME migrations apply to the embedded PGlite build
// and to a real PostgreSQL server. Each migration is applied as one transactional batch
// (BEGIN … COMMIT) via Db.exec; if any statement fails the COMMIT never runs and the batch rolls
// back. The applied set is tracked in schema_migrations.
//
// Usage (via package.json scripts; driver chosen by env — see db.ts createDb):
//   tsx src/migrate.ts up            # apply all pending migrations (default)
//   tsx src/migrate.ts up <name>     # apply up to and including <name> (e.g. 0004_dossiers)
//   tsx src/migrate.ts down          # roll back the most recently applied migration
//   tsx src/migrate.ts down <name>   # roll back down to (and including) <name>
//   tsx src/migrate.ts status        # print applied / pending state

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS_DIR, MIGRATIONS_TABLE } from './config.js';
import { createDb, type Db } from './db.js';

export interface MigrationStatusRow {
  name: string;
  applied: boolean;
}

/** A migration with its SQL bodies already resolved (from disk or embedded). */
export interface ResolvedMigration {
  name: string;
  up: string;
  down: string;
}

const UP_DELIM = '-- @UP';
const DOWN_DELIM = '-- @DOWN';

/**
 * Embedded migrations (set by the esbuild bundle via useEmbeddedMigrations). When present, the runner
 * uses them instead of reading the migrations/ directory — so the single-file Tauri sidecar carries
 * the schema with it and needs no .sql files on disk.
 */
let embedded: ResolvedMigration[] | null = null;

/** Supply migrations inline (bundled builds). Pass the ordered list of {name, up, down}. */
export function useEmbeddedMigrations(list: ResolvedMigration[]): void {
  embedded = [...list].sort((a, b) => a.name.localeCompare(b.name));
}

/** Split a migration file's text into its up / down SQL bodies. */
function splitDirections(text: string, label: string): { up: string; down: string } {
  const upIdx = text.indexOf(UP_DELIM);
  const downIdx = text.indexOf(DOWN_DELIM);
  if (upIdx === -1) throw new Error(`Migration ${label} is missing a "${UP_DELIM}" section.`);
  const up = (downIdx === -1 ? text.slice(upIdx) : text.slice(upIdx, downIdx))
    .replace(UP_DELIM, '')
    .trim();
  const down = downIdx === -1 ? '' : text.slice(downIdx).replace(DOWN_DELIM, '').trim();
  return { up, down };
}

/** All migrations in order — embedded set if provided, else discovered + split from disk. */
function loadAll(): ResolvedMigration[] {
  if (embedded) return embedded;
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort() // zero-padded numeric prefixes sort lexicographically
    .map((f) => {
      const { up, down } = splitDirections(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'), f);
      return { name: f.replace(/\.sql$/, ''), up, down };
    });
}

/** SQL-escape a migration name for an inlined string literal (names are [0-9a-z_], but be safe). */
function lit(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

async function ensureMigrationsTable(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      name        TEXT PRIMARY KEY,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

async function appliedNames(db: Db): Promise<Set<string>> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`,
  );
  return new Set(rows.map((r) => r.name));
}

/** Apply pending migrations in order, optionally stopping after `to` (inclusive). */
export async function migrateUp(
  db: Db,
  to?: string,
  log: (m: string) => void = () => {},
): Promise<void> {
  await ensureMigrationsTable(db);
  const applied = await appliedNames(db);
  let ranAny = false;
  for (const m of loadAll()) {
    if (applied.has(m.name)) {
      if (to && m.name === to) break;
      continue;
    }
    const batch = `BEGIN;\n${m.up}\nINSERT INTO ${MIGRATIONS_TABLE} (name) VALUES (${lit(m.name)});\nCOMMIT;`;
    try {
      await db.exec(batch);
      log(`↑ applied ${m.name}`);
      ranAny = true;
    } catch (err) {
      throw new Error(
        `migration ${m.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (to && m.name === to) break;
  }
  if (!ranAny) log('No pending migrations.');
}

/** Roll back the most recent migration, or down to (and including) `to`. */
export async function migrateDown(
  db: Db,
  to?: string,
  log: (m: string) => void = () => {},
): Promise<void> {
  await ensureMigrationsTable(db);
  const applied = await appliedNames(db);
  const reversed = loadAll()
    .reverse()
    .filter((m) => applied.has(m.name));
  if (reversed.length === 0) {
    log('Nothing to roll back.');
    return;
  }
  const idx = to ? reversed.findIndex((m) => m.name === to) : 0;
  if (to && idx === -1) throw new Error(`Target migration "${to}" is not currently applied.`);
  const toRollback = to ? reversed.slice(0, idx + 1) : reversed.slice(0, 1);
  for (const m of toRollback) {
    const body = m.down ? `${m.down}\n` : '';
    const batch = `BEGIN;\n${body}DELETE FROM ${MIGRATIONS_TABLE} WHERE name = ${lit(m.name)};\nCOMMIT;`;
    try {
      await db.exec(batch);
      log(`↓ reverted ${m.name}${m.down ? '' : ' (no down section)'}`);
    } catch (err) {
      throw new Error(
        `rollback ${m.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Return the applied/pending state of every discovered migration. */
export async function migrationStatus(db: Db): Promise<MigrationStatusRow[]> {
  await ensureMigrationsTable(db);
  const applied = await appliedNames(db);
  return loadAll().map((m) => ({ name: m.name, applied: applied.has(m.name) }));
}

async function main(): Promise<void> {
  const [command = 'up', target] = process.argv.slice(2);
  const db = await createDb();
  const log = (m: string) => process.stdout.write(`${m}\n`);
  try {
    switch (command) {
      case 'up':
        await migrateUp(db, target, log);
        break;
      case 'down':
        await migrateDown(db, target, log);
        break;
      case 'status': {
        const rows = await migrationStatus(db);
        log('migration                         state');
        log('--------------------------------- -------');
        for (const r of rows) log(`${r.name.padEnd(33)} ${r.applied ? 'applied' : 'pending'}`);
        break;
      }
      default:
        throw new Error(`Unknown command "${command}". Use: up | down | status`);
    }
  } finally {
    await db.close();
  }
}

// Run as a CLI only when this file is the entry point (tsx src/migrate.ts …), not when a test
// imports the named exports. Matching the entry filename is robust across Windows path quirks.
const invokedDirectly = /[\\/]migrate\.(ts|js)$/.test(process.argv[1] ?? '');
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
