// config.ts
// Shared connection + path helpers for the migrate/seed runners (@gios/db).
// Reads DATABASE_URL from the environment (see repo .env.example). No secrets are hard-coded.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Resolve this file's directory. In a single-file esbuild bundle (the Tauri sidecar) import.meta.url
// is unavailable → fall back to cwd. The on-disk migrations path is then unused because the bundle
// supplies embedded migrations (migrate.ts useEmbeddedMigrations); this only keeps import from crashing.
function resolveHere(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

// migrations/ lives one level up from src/.
export const MIGRATIONS_DIR = resolve(resolveHere(), '..', 'migrations');

// Name of the bookkeeping table the runner uses to track applied migrations.
export const MIGRATIONS_TABLE = 'schema_migrations';

/**
 * Resolve the Postgres connection string.
 * Matches docker-compose.yml (postgres:16 + pgvector, port 5432) via DATABASE_URL.
 * Falls back to the local docker-compose default so `pnpm --filter @gios/db migrate` works
 * out of the box against the bundled container. -- beyond-spec (DX default)
 */
export function connectionString(): string {
  return process.env.DATABASE_URL ?? 'postgres://gios:gios@localhost:5432/gios';
}
