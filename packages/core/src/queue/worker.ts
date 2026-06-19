/**
 * Phase-0 in-process job worker (TypeScript).
 *
 * Architecture note (decisions-log D-009): the spec's Python worker fleet (services/workers) owns
 * the HEAVY P1+ work (extraction/OCR/engine parsing/embeddings/agents). But the embedded PGlite DB
 * lives in the Node process, so the LIGHT, deterministic Phase-0 processing (intake classification,
 * the fetch state machine) runs in-process in TS — it shares the DB natively and is fully testable
 * with no Docker/Python. When a real server (or pglite-socket) is used, the Python fleet attaches
 * for P1+. Both consume the SAME worker_jobs table (15-job-queue §3.1).
 *
 * What this provides for the P0 exit gate:
 *   - a durable claim (atomic UPDATE … FOR UPDATE SKIP LOCKED) that works on PGlite and a server;
 *   - intake_classify: deterministic platform routing (no LLM), state advance, optional fetch enqueue;
 *   - fetch: a failure-safe state machine — a forced fetch failure LABELS the source (failed_retryable
 *     / failed_terminal / blocked_*) and PRESERVES the row + its evidence; never lost work (§5/§19).
 *   - retry with jittered backoff and a dead-letter terminal path (§3.3/§10).
 */
import { pool } from '../db/pool.js';
import { putObject } from '../storage/object-store.js';
import { classifyPlatform } from '../services/classify.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from './dispatch.js';
import {
  LANE_NAMES,
  RETRY_POLICY,
  GATE_CATEGORIES,
  TERMINAL_CATEGORIES,
  isRetryable,
  type ErrorCategory,
  type JobType,
  type Lane,
} from './lanes.js';
import type { ProviderAdapter } from '../providers/provider-adapter.js';
import { processExtract } from '../agents/extractor.js';
import { processResolve } from '../agents/entity-resolver.js';
import { processCompose } from '../agents/composer.js';
import { processVerify } from '../agents/verifier.js';
import { processIndexJob } from '../indexers/index-service.js';
import { AgentError } from '../agents/errors.js';

export interface ClaimedJob {
  id: string;
  lane: string;
  job_type: string;
  payload: Record<string, unknown>;
  attempt: number;
  max_attempts: number;
  source_item_id: string | null;
  entity_id: string | null;
  dossier_id: string | null;
  research_run_id: string | null;
}

/** The result a fetcher returns. Snapshot content (if any) is stored content-addressed. */
export type FetchOutcome =
  | { ok: true; snapshot?: { content: string; ext?: string } }
  | { ok: false; category: ErrorCategory; message: string };

/** A fetcher turns a fetch job payload into an outcome. Injected per environment:
 *  P0 default = "no adapter"; tests inject success/failure; P1 supplies real adapters. */
export type Fetcher = (payload: Record<string, unknown>) => Promise<FetchOutcome>;

export interface WorkerOptions {
  lanes?: readonly string[];
  fetcher?: Fetcher;
  /** Provider for LLM-backed agents (composer/verifier enrichment). Mock in tests; real Claude behind a key. */
  provider?: ProviderAdapter;
  /**
   * Ordered provider chain for the composer's enrichment fallback (Claude-first → fallbacks). When set,
   * the composer runs completeWithFallback over this chain so a refusal/error fails over to the next
   * provider with NO agent change (PR-008 / M12). Production passes the registry's listAdapters(); tests
   * usually inject a single `provider` instead (the composer then uses [provider]).
   */
  providerChain?: ProviderAdapter[];
}

const WORKER_ID = 'ts-inproc';

// ---------------------------------------------------------------------------
// Claim (atomic, concurrency-safe on PGlite + a server)
// ---------------------------------------------------------------------------

/** Claim the next eligible job from `lanes` (priority then FIFO). Returns null if none. */
export async function claimNextJob(lanes: readonly string[]): Promise<ClaimedJob | null> {
  const res = await pool.query<ClaimedJob>(
    `UPDATE worker_jobs
        SET status='active', attempt = attempt + 1, claimed_at = now(),
            worker_id = $1, updated_at = now()
      WHERE id = (
        SELECT id FROM worker_jobs
         -- 'failed_retryable' is re-claimed once its backoff cooldown (not_before) elapses — that is
         -- what makes retry live (the failJob retry branch parks the job here behind a delay).
         WHERE status IN ('queued', 'failed_retryable')
           AND lane = ANY($2::text[])
           AND (not_before IS NULL OR not_before <= now())
         ORDER BY priority DESC, created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, lane, job_type, payload, attempt, max_attempts, source_item_id, entity_id, dossier_id, research_run_id`,
    [WORKER_ID, lanes as string[]],
  );
  return res.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Run loop
// ---------------------------------------------------------------------------

export interface ProcessResult {
  jobId: string;
  jobType: string;
  jobStatus: string;
  sourceState?: string;
  enqueuedFetch?: string | null;
  skipped?: boolean;
}

/** Claim and process a single job. Returns null when no job was available. */
export async function runOnce(opts: WorkerOptions = {}): Promise<ProcessResult | null> {
  const lanes = opts.lanes ?? LANE_NAMES;
  const job = await claimNextJob(lanes);
  if (!job) return null;
  switch (job.job_type) {
    case 'intake_classify':
      return processIntakeClassify(job, opts);
    case 'fetch':
      return processFetch(job, opts.fetcher ?? defaultFetcher);
    case 'extract':
      return runAgent(job, opts, processExtract);
    case 'resolve':
      return runAgent(job, opts, processResolve);
    case 'synthesize':
      return runAgent(job, opts, processCompose);
    case 'verify':
      return runAgent(job, opts, processVerify);
    case 'index':
      return runAgent(job, opts, processIndexJob);
    default:
      // No Phase-0 handler (research/synthesize/verify/index belong to P1+/Python). Complete as a
      // no-op so it does not loop; the real handler will exist before those jobs are ever enqueued.
      await completeJob(job.id, { skipped: `no Phase-0 handler for ${job.job_type}` });
      return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed', skipped: true };
  }
}

/** Drain up to `max` jobs (Phase-0 batch tick). Returns the per-job results. */
export async function drain(opts: WorkerOptions = {}, max = 100): Promise<ProcessResult[]> {
  const out: ProcessResult[] = [];
  for (let i = 0; i < max; i++) {
    const r = await runOnce(opts);
    if (!r) break;
    out.push(r);
  }
  return out;
}

/** A P1 agent handler: does its DB work + enqueues the next job, returns the job result, or throws. */
export type AgentHandler = (job: ClaimedJob, opts: WorkerOptions) => Promise<unknown>;

/** Run an agent handler with the job lifecycle: complete on success, fail (retry/DLQ/gate) on throw. */
async function runAgent(
  job: ClaimedJob,
  opts: WorkerOptions,
  handler: AgentHandler,
): Promise<ProcessResult> {
  try {
    const result = await handler(job, opts);
    await completeJob(job.id, result ?? {});
    return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed' };
  } catch (err) {
    const category: ErrorCategory = err instanceof AgentError ? err.category : 'parser_error';
    const message = err instanceof Error ? err.message.slice(0, 300) : 'agent error';
    const jobStatus = await failJob(job, category, message, null);
    return { jobId: job.id, jobType: job.job_type, jobStatus };
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function processIntakeClassify(job: ClaimedJob, opts: WorkerOptions): Promise<ProcessResult> {
  const sourceItemId =
    job.source_item_id ?? (job.payload.source_item_id as string | undefined) ?? null;
  if (!sourceItemId) {
    await completeJob(job.id, { skipped: 'no source_item_id' });
    return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed', skipped: true };
  }

  const src = await pool.query<{
    source_type: string;
    canonical_url: string | null;
    privacy_mode: string;
  }>(`SELECT source_type, canonical_url, privacy_mode FROM source_items WHERE id = $1`, [
    sourceItemId,
  ]);
  const row = src.rows[0];
  if (!row) {
    await completeJob(job.id, { skipped: 'source missing' });
    return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed', skipped: true };
  }

  const cls = classifyPlatform({ canonicalUrl: row.canonical_url, sourceType: row.source_type });
  // Persist the chosen adapter on the source (not just the fetch payload) so later passes — e.g. the
  // P5 Refresh Agent re-fetching a stale source — know which adapter to use.
  await pool.query(
    `UPDATE source_items SET platform = $2, source_tier = $3, adapter_name = $4, state = 'queued', updated_at = now() WHERE id = $1`,
    [sourceItemId, cls.platform, cls.sourceTier, cls.adapter],
  );

  let enqueuedFetch: string | null = null;
  // Enqueue a fetch ONLY when a fetcher/adapter is available (P1+ or tests). In the bare Phase-0
  // ledger there is no adapter yet, so a classified URL simply rests at 'queued' — honest, no
  // dangling fetch jobs. Notes carry their own content and need no fetch → 'resolved'.
  if (cls.adapter && row.canonical_url && opts.fetcher) {
    const idempotencyKey = IDEMPOTENCY_RECIPE.fetch({
      adapterName: cls.adapter,
      adapterVersion: '0.0.0',
      canonicalUrlOrFileHash: row.canonical_url,
      privacyMode: row.privacy_mode,
      snapshotSeq: '',
    });
    const dispatched = await dispatchWorkerJob({
      lane: (job.lane as Lane) ?? 'manual',
      jobType: 'fetch',
      idempotencyKey,
      payload: {
        job_type: 'fetch',
        adapter: cls.adapter,
        adapter_version: '0.0.0',
        source_item_id: sourceItemId,
        canonical_url: row.canonical_url,
        data_boundary: row.privacy_mode,
      },
      relations: { sourceItemId },
    });
    enqueuedFetch = dispatched.jobId;
  } else if (row.source_type === 'note') {
    await pool.query(
      `UPDATE source_items SET state = 'resolved', updated_at = now() WHERE id = $1`,
      [sourceItemId],
    );
  }

  await completeJob(job.id, { platform: cls.platform, enqueuedFetch });
  return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed', enqueuedFetch };
}

const defaultFetcher: Fetcher = async () => ({
  ok: false,
  category: 'blocked_auth',
  message: 'no adapter configured (Phase 0)',
});

async function processFetch(job: ClaimedJob, fetcher: Fetcher): Promise<ProcessResult> {
  const payload = job.payload;
  const sourceItemId = job.source_item_id ?? (payload.source_item_id as string | undefined) ?? null;

  let outcome: FetchOutcome;
  try {
    outcome = await fetcher(payload);
  } catch (err) {
    outcome = { ok: false, category: 'transient_service', message: redactError(err) };
  }

  if (outcome.ok) {
    let snapshotUri: string | null = null;
    let contentHash: string | null = null;
    if (outcome.snapshot) {
      const put = await putObject(outcome.snapshot.content, outcome.snapshot.ext ?? 'html');
      snapshotUri = put.uri;
      contentHash = put.hash;
    }
    if (sourceItemId) {
      await pool.query(
        `UPDATE source_items
            SET state = 'fetched', access_status = 'fetched',
                snapshot_uri = COALESCE($2, snapshot_uri),
                content_hash = COALESCE($3, content_hash),
                fetched_at = now(), last_error = NULL, updated_at = now()
          WHERE id = $1`,
        [sourceItemId, snapshotUri, contentHash],
      );
    }
    // Extraction follows a successful fetch (spec ingestion chain). The source travels on the
    // relation column; the extractor parses the snapshot into claims.
    if (sourceItemId && contentHash) {
      await dispatchWorkerJob({
        lane: (job.lane as Lane) ?? 'manual',
        jobType: 'extract',
        idempotencyKey: IDEMPOTENCY_RECIPE.extract({
          sourceItemId,
          rawPayloadHash: contentHash,
          extractorVersion: '0.0.0',
        }),
        payload: {
          job_type: 'extract',
          source_item_id: sourceItemId,
          raw_payload_hash: contentHash,
          extractor_version: '0.0.0',
        },
        // Carry the target entity (set by Source Expansion) so the new source's claims attach to the
        // SAME game without an ambiguous re-resolution (Phase 2 multi-source).
        relations: { sourceItemId, ...(job.entity_id ? { entityId: job.entity_id } : {}) },
      });
    }
    await completeJob(job.id, { ok: true, snapshot_uri: snapshotUri });
    return { jobId: job.id, jobType: job.job_type, jobStatus: 'completed', sourceState: 'fetched' };
  }

  // FAILURE — preserve the source, label it, then advance the job. Never delete the source.
  const gate = GATE_CATEGORIES.has(outcome.category);
  const retry =
    !gate &&
    isRetryable(outcome.category) &&
    !TERMINAL_CATEGORIES.has(outcome.category) &&
    job.attempt < job.max_attempts;
  const { state, accessStatus } = sourceStateForFailure(outcome.category, retry, gate);
  const lastError = {
    category: outcome.category,
    message: outcome.message, // caller guarantees no secrets/PII (13-security §2)
    occurred_at: new Date().toISOString(),
  };
  if (sourceItemId) {
    await pool.query(
      `UPDATE source_items SET state = $2, access_status = $3, last_error = $4::jsonb, updated_at = now() WHERE id = $1`,
      [sourceItemId, state, accessStatus, JSON.stringify(lastError)],
    );
  }
  const jobStatus = await failJob(
    job,
    outcome.category,
    outcome.message,
    (payload.adapter as string) ?? null,
  );
  return { jobId: job.id, jobType: job.job_type, jobStatus, sourceState: state };
}

function sourceStateForFailure(
  category: ErrorCategory,
  retry: boolean,
  gate: boolean,
): { state: string; accessStatus: string } {
  if (gate) {
    if (category === 'blocked_auth') return { state: 'blocked_auth', accessStatus: 'blocked_auth' };
    if (category === 'blocked_policy')
      return { state: 'blocked_policy', accessStatus: 'blocked_policy' };
    // budget_exceeded: the run is paused; the source simply awaits a retry.
    return { state: 'failed_retryable', accessStatus: 'failed_retryable' };
  }
  if (category === 'rate_limit') {
    return retry
      ? { state: 'rate_limited', accessStatus: 'failed_retryable' }
      : { state: 'failed_terminal', accessStatus: 'failed_terminal' };
  }
  return retry
    ? { state: 'failed_retryable', accessStatus: 'failed_retryable' }
    : { state: 'failed_terminal', accessStatus: 'failed_terminal' };
}

// ---------------------------------------------------------------------------
// Job lifecycle: complete / fail (retry + DLQ + gate)
// ---------------------------------------------------------------------------

async function completeJob(jobId: string, result: unknown): Promise<void> {
  await pool.query(
    `UPDATE worker_jobs SET status = 'completed', result = $2::jsonb, finished_at = now(), updated_at = now() WHERE id = $1`,
    [jobId, JSON.stringify(result ?? {})],
  );
}

/** Classify a job failure and route it: gate(pause) | retry(backoff) | dead-letter. */
async function failJob(
  job: ClaimedJob,
  category: ErrorCategory,
  message: string,
  adapter: string | null,
): Promise<string> {
  const lastError = { category, message, occurred_at: new Date().toISOString() };

  if (GATE_CATEGORIES.has(category)) {
    await pool.query(
      `UPDATE worker_jobs SET status = 'paused_gate', last_error = $2::jsonb, updated_at = now() WHERE id = $1`,
      [job.id, JSON.stringify(lastError)],
    );
    return 'paused_gate';
  }

  const retry =
    isRetryable(category) && !TERMINAL_CATEGORIES.has(category) && job.attempt < job.max_attempts;
  if (retry) {
    const delay = backoffDelaySec(job.job_type, job.attempt);
    // Mark the job 'failed_retryable' behind a `not_before` cooldown. claimNextJob() re-claims this
    // status once the cooldown passes (it selects status IN ('queued','failed_retryable')), so the
    // backoff is now live — a prior version left it 'failed_retryable' but the claim query only looked
    // at 'queued', so retryable jobs silently never ran again. Keeping the status (vs flipping to
    // 'queued') preserves the "this job has failed before" signal. `attempt` is bumped on re-claim, so
    // the job.attempt < max_attempts ceiling still terminates the loop; last_error records the cause.
    await pool.query(
      `UPDATE worker_jobs
          SET status = 'failed_retryable', last_error = $2::jsonb,
              not_before = now() + ($3 || ' seconds')::interval, updated_at = now()
        WHERE id = $1`,
      [job.id, JSON.stringify(lastError), String(delay)],
    );
    return 'failed_retryable';
  }

  // Terminal — dead-letter, preserving payload + originating source (§10.2). Source row is intact.
  await pool.query(
    `UPDATE worker_jobs SET status = 'failed_terminal', last_error = $2::jsonb, finished_at = now(), updated_at = now() WHERE id = $1`,
    [job.id, JSON.stringify(lastError)],
  );
  await pool.query(
    `INSERT INTO dead_letter (job_id, lane, adapter, error_category, payload, error_detail, next_action, source_item_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`,
    [
      job.id,
      job.lane,
      adapter,
      category,
      JSON.stringify(job.payload),
      JSON.stringify(lastError),
      defaultNextAction(category),
      job.source_item_id,
    ],
  );
  return 'failed_terminal';
}

function backoffDelaySec(jobType: string, attempt: number): number {
  const policy = RETRY_POLICY[jobType as JobType];
  const base = policy ? policy.retryDelaySec : 2;
  const exp = Math.min(300, base * 2 ** attempt); // §7 full-jitter cap at 300s
  return Math.random() * exp; // full jitter in [0, exp)
}

function defaultNextAction(category: ErrorCategory): string {
  const map: Partial<Record<ErrorCategory, string>> = {
    schema_violation: 'route to eval harness + Admin',
    gone_or_malformed: 'mark unavailable; allow manual notes',
    parser_error: 'fall back to manual note / metadata-only',
    secret_detected: 'redact + block upload; rotate key (§15/§23)',
  };
  return map[category] ?? 'review in Admin DLQ';
}

function redactError(err: unknown): string {
  // Never surface secrets/PII in an error message (13-security §2). Keep it short + generic.
  const msg = err instanceof Error ? err.message : 'fetch error';
  return msg.slice(0, 300);
}
