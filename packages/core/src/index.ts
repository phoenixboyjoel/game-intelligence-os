/**
 * @gios/core — TypeScript core service entry point.
 *
 * This is the API + RBAC + Audit + Job Orchestrator + Provider-adapter layer that runs as a Node
 * sidecar spawned and supervised by the Rust core (02-architecture §3.1, §9.2). It owns the
 * canonical write paths; the WebView and Python workers never write canonical truth directly
 * (02-architecture §6).
 *
 * Lifecycle (02-architecture §9.2): Rust injects DATABASE_URL + a loopback bearer token, then
 * spawns this sidecar. We start the DB pool and pg-boss, register lanes, and (TODO) bind the
 * loopback HTTP/WS server + Tauri IPC router that dispatches API_ENDPOINTS.
 */

// Public surface — re-exports so @gios/desktop (and tests) import from one place.
export { pool, withTransaction, closePool } from './db/pool.js';
export { startQueue, stopQueue, getBoss, sendOptions } from './queue/boss.js';
export {
  dispatchWorkerJob,
  requestCancellation,
  idempotencyKey,
  IDEMPOTENCY_RECIPE,
  type DispatchInput,
  type DispatchResult,
} from './queue/dispatch.js';
export {
  LANES,
  LANE_NAMES,
  JOB_TYPES,
  RETRY_POLICY,
  ERROR_CATEGORIES,
  RETRYABLE_CATEGORIES,
  isRetryable,
  type Lane,
  type JobType,
  type ErrorCategory,
} from './queue/lanes.js';

export {
  type ProviderAdapter,
  type CompleteStructuredRequest,
  type CompleteStructuredResult,
  type ProviderIdentity,
  type ProviderUsage,
  type ProviderCitation,
} from './providers/provider-adapter.js';
export { ClaudeAdapter } from './providers/claude-adapter.js';
export { OpenAIAdapter } from './providers/openai-adapter.js';
export { getAdapter, listAdapters, selectAdapter } from './providers/registry.js';

export {
  createSource,
  type CreateSourceRequest,
  type CreateSourceResult,
} from './services/source-service.js';
export {
  assertEgressAllowed,
  effectiveBoundary,
  naReasonForBlock,
  BoundaryViolationError,
  HumanGateRequiredError,
  type EgressRequest,
  type PayloadKind,
} from './services/data-boundary.js';

export * as api from './api/handlers.js';
export { API_ENDPOINTS } from './api/handlers.js';

import { startQueue, stopQueue } from './queue/boss.js';
import { closePool } from './db/pool.js';

/**
 * Boot the core service: start the durable queue (and, via the same Postgres, the DB pool which
 * connects lazily on first query). Returns once the queue is ready to accept work.
 * TODO: bind the loopback HTTP/WS server + Tauri IPC router (12-api-spec §1) and register Python
 * worker-job pollers' completion listeners; perform the startup handshake with the Rust core.
 */
export async function startCore(): Promise<void> {
  await startQueue();
  // TODO: bind 127.0.0.1 server with the injected bearer token; wire API_ENDPOINTS -> handlers.
}

/** Graceful shutdown on quit signal from the Rust core (02-architecture §9.2 step 7). */
export async function stopCore(): Promise<void> {
  await stopQueue();
  await closePool();
}

// Run as a standalone sidecar when invoked directly (dev: `pnpm --filter @gios/core dev`).
// beyond-spec: import.meta.url guard so importing the package does not auto-boot.
if (import.meta.url === `file://${process.argv[1]}`) {
  startCore().catch((err) => {
    console.error('[gios-core] failed to start', err);
    process.exit(1);
  });
}
