/**
 * Database handle for the TS core service.
 *
 * Every service/handler/queue module imports `pool` from here, so the concrete driver and
 * connection lifecycle are centralized. By default this lazily builds a node-postgres Pool from
 * DATABASE_URL (a real server, injected by the Rust core at sidecar start — 02-architecture §9.2).
 *
 * Two refinements over the original (ADR-0004 refinement; see packages/db/db.ts):
 *   1. It no longer throws at import time — it builds the real pool lazily on first use, so modules
 *      that merely import a service (and tests) don't require DATABASE_URL just to load.
 *   2. `setDbHandle()` injects any `Db`-shaped handle (e.g. embedded PGlite from @gios/db) so the
 *      ledger services run against a real (embedded) Postgres in tests and in the desktop bundle,
 *      with no Docker/server. Production still uses the pg pool.
 *
 * Schema/migrations are owned by @gios/db (09-data-model.md). This module only connects.
 */
import { Pool, type PoolConfig, type PoolClient } from 'pg';

/** The minimal query surface the core's services depend on (matches @gios/db `Db`). */
export interface DbHandle {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

let injected: DbHandle | null = null;
let lazyPool: Pool | null = null;

function buildPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set and no DB handle was injected. In production the Rust core injects ' +
        'it when spawning the TS core sidecar; in dev copy .env.example to .env, run the embedded ' +
        'PGlite driver, or call setDbHandle() in tests. (02-architecture §9.2; packages/db createDb.)',
    );
  }
  const poolConfig: PoolConfig = {
    connectionString: url,
    // beyond-spec: conservative single-user-desktop pool sizing (no spec numbers).
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'gios-core',
  };
  const p = new Pool(poolConfig);
  p.on('error', (err) => {
    // Idle-client failure: log without crashing so in-flight requests fail individually.
    // TODO: route through the redaction pipeline (13-security §2.2) before any log sink.
    console.error('[gios-core] pg pool error', err.message);
  });
  return p;
}

function realPool(): Pool {
  if (!lazyPool) lazyPool = buildPool();
  return lazyPool;
}

/**
 * Inject a `Db`-shaped handle (embedded PGlite, a fake, etc.) for tests or the desktop bundle.
 * Pass `null` to restore the default lazily-built pg pool. The handle only needs `query`.
 */
export function setDbHandle(handle: DbHandle | null): void {
  injected = handle;
}

// ---------------------------------------------------------------------------
// Embedded-driver ledger gate (single-connection PGlite atomicity).
// The embedded PGlite handle is ONE connection shared by the API, the in-process worker tick, and
// withLedgerTransaction. PGlite's mutex is per-STATEMENT, not held across a BEGIN…COMMIT issued as
// separate query() calls — so without this gate, a concurrent pool.query (e.g. the 1.5s worker drain)
// could slip a statement INSIDE an open ledger transaction (caught in its commit/rollback, or seeing a
// half-truncated ledger during a restore). The gate makes pool.query WAIT while a ledger transaction
// is active; because the event loop is single-threaded and PGlite runs statements FIFO, queries either
// complete before BEGIN or are deferred until after COMMIT — never interleaved. The transaction body
// uses its bound `q` (which hits the handle directly, bypassing the gate), so it never self-deadlocks;
// it must NOT call the global `pool` (documented on withLedgerTransaction). pg path is unaffected
// (withTransaction isolates to a dedicated PoolClient).
let ledgerActive = false;
let ledgerWaiters: Array<() => void> = [];
function releaseLedgerWaiters(): void {
  const waiters = ledgerWaiters;
  ledgerWaiters = [];
  for (const resume of waiters) resume();
}

/**
 * The shared database handle. `query` routes to the injected handle when present, else the real
 * pg pool. `connect` is pg-only (used by withTransaction); the embedded path does not need it.
 */
export const pool = {
  async query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }> {
    if (injected) {
      // Defer until any active ledger transaction commits/rolls back (embedded atomicity, see above).
      while (ledgerActive) await new Promise<void>((resume) => ledgerWaiters.push(resume));
      return injected.query<T>(sql, params);
    }
    return realPool().query(sql, params as unknown[]) as unknown as Promise<{ rows: T[] }>;
  },
  connect(): Promise<PoolClient> {
    return realPool().connect();
  },
};

/**
 * Run a function inside a single transaction (pg path). Used by canonical write paths
 * (12-api-spec §2.3 patch-not-write) so an approval + its audit_log row commit atomically.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** A transaction-bound query function (same shape as `pool.query`). */
export type QueryFn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

/**
 * Run a function inside one transaction on EITHER driver — the embedded single-connection PGlite
 * handle OR the pg pool — passing a transaction-bound query function. Every statement issued through
 * `q` runs in the same transaction and rolls back together on a throw. This is the path-agnostic
 * sibling of withTransaction (which is pg-only because it hands out a PoolClient): on the injected
 * embedded handle, BEGIN/COMMIT/ROLLBACK are issued on its single connection (so they are real
 * transaction control, not a pool round-trip); on the pg path it delegates to withTransaction and
 * binds `q` to the checked-out client. Used by destructive whole-ledger writes (backup restore) so a
 * mid-operation failure can never leave the ledger half-wiped. NOTE: the `fn` body MUST issue all of
 * its statements through the provided `q` — never the global `pool` — or it will deadlock against the
 * embedded ledger gate (and bypass the transaction on the pg path).
 */
export async function withLedgerTransaction<T>(fn: (q: QueryFn) => Promise<T>): Promise<T> {
  if (injected) {
    const handle = injected;
    // Serialize against the embedded gate: wait for any in-flight ledger txn, then claim the flag so
    // every subsequent pool.query defers until we COMMIT/ROLLBACK (single-connection atomicity).
    while (ledgerActive) await new Promise<void>((resume) => ledgerWaiters.push(resume));
    ledgerActive = true;
    const q: QueryFn = (sql, params) => handle.query(sql, params);
    await handle.query('BEGIN');
    try {
      const result = await fn(q);
      await handle.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await handle.query('ROLLBACK');
      } catch {
        /* the BEGIN may not have opened (e.g. connection gone); nothing to roll back */
      }
      throw err;
    } finally {
      ledgerActive = false;
      releaseLedgerWaiters();
    }
  }
  return withTransaction((client) => {
    const q = <T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: T[] }> =>
      client.query(sql, params as unknown[]) as unknown as Promise<{ rows: T[] }>;
    return fn(q);
  });
}

/** Graceful shutdown — called when the Rust core signals quit (02-architecture §9.2 step 7). */
export async function closePool(): Promise<void> {
  if (lazyPool) {
    await lazyPool.end();
    lazyPool = null;
  }
}
