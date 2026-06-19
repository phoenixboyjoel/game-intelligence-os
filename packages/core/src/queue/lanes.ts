/**
 * Priority lanes, job types, and retry policy for the durable queue.
 *
 * Transcribed from 15-job-queue-orchestration.md §3.3 (retry policy), §5 (priority lanes),
 * §10.1 (error categories / retryable set). The four lanes are the §19.2 mandate:
 * "Manual user requests, verifier-blocking fetches, scheduled refreshes, and bulk imports
 * use separate queues" so a huge scheduled refresh can never block a user paste.
 *
 * pg-boss queue names use snake_case and match the DB lane vocabulary in
 * worker_jobs.lane / job_links.queue_name (TEXT + CHECK, NOT a named enum — see
 * packages/db/migrations/0007_ops.sql; a new lane never requires an ALTER TYPE):
 * 'manual','verifier_blocking','scheduled_refresh','bulk_import'.
 */

/** The four priority lanes = four distinct pg-boss queue names (15-job-queue §5). */
export const LANES = {
  manual: { queue: 'manual', teamConcurrency: 4 },
  verifier_blocking: { queue: 'verifier_blocking', teamConcurrency: 3 },
  scheduled_refresh: { queue: 'scheduled_refresh', teamConcurrency: 2 },
  bulk_import: { queue: 'bulk_import', teamConcurrency: 1 },
} as const;

export type Lane = keyof typeof LANES;
export const LANE_NAMES = Object.keys(LANES) as Lane[];

/**
 * Worker job types (15-job-queue §3.1 `job.job_type`). These are the verbs the Python
 * worker fleet consumes (07 worker decomposition in 02-architecture §7).
 */
export const JOB_TYPES = [
  'intake_classify',
  'fetch',
  'extract',
  'resolve',
  'research',
  'synthesize',
  'verify',
  'index',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

/**
 * Per-job-type retry policy (15-job-queue §3.3). pg-boss provides retryLimit/retryDelay/
 * retryBackoff natively; we keep the policy table here so counts are auditable/tunable.
 * beyond-spec: the exact counts/delays are tuned defaults; the spec mandates "retry policy"
 * + jittered backoff for 429s but not exact numbers.
 */
export const RETRY_POLICY: Record<
  JobType,
  { retryLimit: number; retryDelaySec: number; retryBackoff: true }
> = {
  intake_classify: { retryLimit: 3, retryDelaySec: 2, retryBackoff: true },
  fetch: { retryLimit: 5, retryDelaySec: 4, retryBackoff: true },
  extract: { retryLimit: 3, retryDelaySec: 2, retryBackoff: true },
  resolve: { retryLimit: 2, retryDelaySec: 2, retryBackoff: true },
  research: { retryLimit: 2, retryDelaySec: 8, retryBackoff: true },
  synthesize: { retryLimit: 2, retryDelaySec: 8, retryBackoff: true },
  verify: { retryLimit: 2, retryDelaySec: 8, retryBackoff: true },
  index: { retryLimit: 3, retryDelaySec: 1, retryBackoff: true },
};

/**
 * Queue ROUTING categories (15-job-queue §10.1): how a job FAILURE is routed — a
 * terminal category short-circuits to the dead-letter queue without consuming retries;
 * a retryable one re-queues after cooldown/backoff. This is a DIFFERENT namespace from
 * the adapter-result `errors[].category` (the adapter-FETCH failure reason, defined in
 * @gios/shared). The two sets overlap only on `rate_limit`/`secret_detected`; they are
 * bridged explicitly by ADAPTER_ERROR_TO_QUEUE_CATEGORY below — never assumed equal.
 */
export const ERROR_CATEGORIES = [
  'rate_limit',
  'network_timeout',
  'transient_service',
  'parser_error',
  'schema_violation',
  'blocked_auth',
  'blocked_policy',
  'gone_or_malformed',
  'budget_exceeded',
  'cancelled',
  'secret_detected',
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

/** The retryable set (15-job-queue §10.1). Everything else routes to DLQ / human gate. */
export const RETRYABLE_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'rate_limit',
  'network_timeout',
  'transient_service',
  'parser_error', // limited (1) retry then terminal — beyond-spec tuned default (§10.1)
]);

export function isRetryable(category: ErrorCategory): boolean {
  return RETRYABLE_CATEGORIES.has(category);
}

/**
 * Pause-and-explain categories (15-job-queue §11 human gates): a job hits a gate (auth/policy/budget)
 * rather than failing — it parks at `paused_gate` for the user to resolve. Kept in sync with
 * GATE_CATEGORIES in services/workers/src/gios_workers/queue.py.
 */
export const GATE_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'blocked_auth',
  'blocked_policy',
  'budget_exceeded',
]);

/**
 * Hard-terminal categories (15-job-queue §10.1): never retried — straight to the dead-letter queue.
 * Kept in sync with TERMINAL_CATEGORIES in services/workers/src/gios_workers/queue.py.
 */
export const TERMINAL_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'schema_violation',
  'gone_or_malformed',
  'secret_detected',
]);

/**
 * Bridge: adapter-FETCH failure category (the §20.1 adapter-result `errors[].category`
 * defined in @gios/shared) -> queue ROUTING category (above). Two intentionally distinct
 * namespaces: the adapter layer reports *why a fetch failed*; the queue layer decides
 * *how a job failure routes* (retry / DLQ / human gate). They are NOT the same set, so a
 * worker failing a job from an adapter-result error MUST translate through this map before
 * calling the failure path. Keep in sync with ADAPTER_TO_QUEUE_CATEGORY in
 * services/workers/src/gios_workers/queue.py.
 */
export const ADAPTER_ERROR_TO_QUEUE_CATEGORY: Record<
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'parse'
  | 'policy'
  | 'unavailable'
  | 'schema'
  | 'cost_ceiling'
  | 'secret_detected',
  ErrorCategory
> = {
  auth: 'blocked_auth', // human gate: needs authorization/scope
  rate_limit: 'rate_limit', // retryable after cooldown/backoff
  quota: 'budget_exceeded', // gate: provider quota exhausted — pause & explain
  parse: 'parser_error', // limited retry then terminal
  policy: 'blocked_policy', // gate: collection path not permitted (terms)
  unavailable: 'gone_or_malformed', // terminal: deleted/private/region — mark unavailable, allow manual notes
  schema: 'schema_violation', // terminal: contract breach -> eval harness
  cost_ceiling: 'budget_exceeded', // gate: run budget hit
  secret_detected: 'secret_detected', // terminal hard block (§15/§23)
};

/** Translate an adapter-result error category into the §10.1 queue routing category. */
export function queueCategoryForAdapterError(
  adapterCategory: keyof typeof ADAPTER_ERROR_TO_QUEUE_CATEGORY,
): ErrorCategory {
  return ADAPTER_ERROR_TO_QUEUE_CATEGORY[adapterCategory];
}
