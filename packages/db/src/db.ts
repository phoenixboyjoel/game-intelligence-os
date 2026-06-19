// db.ts — the database driver seam for @gios/db.
//
// The Game Intelligence OS targets PostgreSQL + pgvector (09-data-model.md, ADR-0004). For a
// single-user *desktop* app, requiring end-users to run Docker/Postgres is poor UX, so the same
// SQL runs on two interchangeable drivers behind one tiny `Db` interface (ADR-0004 refinement):
//
//   * pglite  — PostgreSQL compiled to WASM, in-process, with pgvector + pg_trgm. The default for
//               dev/test (in-memory) and the bundled desktop database (file-backed). No server.
//   * pg      — node-postgres against a real PostgreSQL server (power users / a shared instance).
//
// Both speak the same wire SQL and $1 parameter style, so migrations and queries are identical.
// `createDb()` picks the driver from the environment. This is the ONLY place a concrete driver is
// constructed; @gios/core obtains its handle through here (or has one injected in tests).

import { Pool } from 'pg';

/** The minimal database surface every driver provides. */
export interface Db {
  /** Single parameterized statement ($1, $2, …). Returns rows only. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Multi-statement DDL/batch with NO parameters (used by the migration runner). */
  exec(sql: string): Promise<void>;
  /** Release the underlying resources. */
  close(): Promise<void>;
}

/** node-postgres driver: a connection pool against a real PostgreSQL server. */
export function pgDb(connectionString: string): Db {
  const pool = new Pool({ connectionString });
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]) {
      const r = await pool.query(sql, params as unknown[]);
      return { rows: r.rows as T[] };
    },
    async exec(sql: string) {
      // No params => simple query protocol => multiple statements + BEGIN/COMMIT are honored.
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * PGlite driver: embedded PostgreSQL (WASM), in-process. `dataDir` undefined => in-memory
 * (ephemeral, ideal for tests); a filesystem path => durable (the desktop bundle). pgvector and
 * pg_trgm are registered at construction so the migrations' `CREATE EXTENSION vector|pg_trgm`
 * succeed. pglite is imported dynamically so the `pg` path never loads the WASM module.
 */
export async function pgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  // In PGlite 0.5.x pgvector ships as a separate package; pg_trgm stays in contrib. gen_random_uuid
  // is core (PG13+), so no pgcrypto is loaded (see 0001_extensions.sql).
  const { vector } = await import('@electric-sql/pglite-pgvector');
  const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
  const pg = await PGlite.create(
    dataDir ? { dataDir, extensions: { vector, pg_trgm } } : { extensions: { vector, pg_trgm } },
  );
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]) {
      const r = await pg.query<T>(sql, params as unknown[]);
      return { rows: r.rows };
    },
    async exec(sql: string) {
      await pg.exec(sql);
    },
    async close() {
      await pg.close();
    },
  };
}

/**
 * Resolve the configured driver. Selection:
 *   GIOS_DB_DRIVER = 'pg' | 'pglite'  (explicit), else
 *   'pg' when DATABASE_URL is set, else 'pglite' (embedded default).
 * For pglite, GIOS_DB_DIR selects a durable data dir; unset => in-memory.
 */
export async function createDb(): Promise<Db> {
  const driver = process.env.GIOS_DB_DRIVER ?? (process.env.DATABASE_URL ? 'pg' : 'pglite');
  if (driver === 'pg') {
    const cs = process.env.DATABASE_URL;
    if (!cs) throw new Error("GIOS_DB_DRIVER='pg' requires DATABASE_URL.");
    return pgDb(cs);
  }
  if (driver === 'pglite') {
    return pgliteDb(process.env.GIOS_DB_DIR);
  }
  throw new Error(`Unknown GIOS_DB_DRIVER='${driver}' (expected 'pg' or 'pglite').`);
}
