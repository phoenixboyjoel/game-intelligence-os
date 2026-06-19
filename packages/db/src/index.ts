// index.ts — public surface of @gios/db.
//
// @gios/db owns the PostgreSQL schema (migrations/), the migration runner (migrate.ts), and the
// seed (seed.ts). It transcribes docs/plan/09-data-model.md. The application/runtime data access
// lives in @gios/core, not here — this package is schema + tooling only.

export { MIGRATIONS_DIR, MIGRATIONS_TABLE, connectionString } from './config.js';

// Driver seam (ADR-0004 refinement): one `Db` interface over embedded PGlite or a real server.
export { type Db, createDb, pgDb, pgliteDb } from './db.js';

// Programmatic migration runner — used by the CLI, by @gios/core boot, and by tests that need a
// fully-migrated database (embedded PGlite) without shelling out.
export {
  migrateUp,
  migrateDown,
  migrationStatus,
  useEmbeddedMigrations,
  type MigrationStatusRow,
  type ResolvedMigration,
} from './migrate.js';

// Ordered list of migration base-names, useful to @gios/core / tests that want to assert the
// schema is fully applied before booting workers (doc §14: "migrations must run before the first
// worker boot"). Keep in sync with the files in migrations/.
export const MIGRATION_ORDER: readonly string[] = [
  '0001_extensions',
  '0002_enums',
  '0003_core_evidence',
  '0004_dossiers',
  '0005_library',
  '0006_inspiration_market',
  '0007_ops',
  '0008_queue_dlq_cancellation',
] as const;
