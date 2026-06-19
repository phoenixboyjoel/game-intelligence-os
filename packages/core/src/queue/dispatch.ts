/**
 * Cross-language job dispatch: TS core -> Python worker fleet.
 *
 * THE CONTRACT (from the locked cross-package contracts):
 *   "TS core uses pg-boss for durable scheduling/retries; cross-language dispatch is a Postgres
 *    `worker_jobs` table consumed with SELECT ... FOR UPDATE SKIP LOCKED by Python."
 *
 * 15-job-queue-orchestration.md specifies the durable `job` projection (§3.1), idempotency-key
 * recipes (§3.2), priority lanes (§5), and the DLQ (§10) but does NOT name a cross-language
 * hand-off table — pg-boss is TS-native and the spec assumed one runtime. The `worker_jobs`
 * table below is therefore the beyond-spec bridge that lets the Python fleet (which does not
 * import pg-boss) pull work durably. It carries the §19.2 properties the spec DOES mandate:
 * priority lanes, idempotency keys, retry/attempt accounting, cancellation token, and a
 * dead-letter terminal status.
 *
 * @gios/db owns the migration that creates `worker_jobs`; this module only enqueues. The shape
 * assumed here (column names) MUST match that migration. Expected DDL (beyond-spec, for @gios/db):
 *
 *   CREATE TABLE worker_jobs (
 *     id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 *     lane            job_lane     NOT NULL,            -- 15-job-queue §3.1 job_lane enum
 *     job_type        text         NOT NULL,            -- JOB_TYPES
 *     idempotency_key text         NOT NULL,            -- §3.2; UNIQUE per (job_type, key)
 *     status          text         NOT NULL DEFAULT 'queued',  -- queued|active|completed|failed_retryable|dead_letter|cancelled
 *     priority        int          NOT NULL DEFAULT 0,
 *     attempt         int          NOT NULL DEFAULT 0,
 *     max_attempts    int          NOT NULL,
 *     payload         jsonb        NOT NULL,            -- validated by @gios/shared `jobPayload` (job-payload.ts) before enqueue
 *     cancel_token    uuid         NOT NULL DEFAULT gen_random_uuid(),  -- §13 cancellation
 *     not_before      timestamptz,                      -- rate-limit cooldown / scheduled start (§7)
 *     source_item_id  uuid, entity_id uuid, dossier_id uuid, research_run_id uuid, -- §3.1 relations
 *     last_error      jsonb,
 *     created_at      timestamptz  NOT NULL DEFAULT now(),
 *     updated_at      timestamptz  NOT NULL DEFAULT now()
 *   );
 *   CREATE UNIQUE INDEX worker_jobs_idem_uq ON worker_jobs (job_type, idempotency_key);
 *   -- Both workers pull with: SELECT ... FROM worker_jobs
 *   --   WHERE status IN ('queued','failed_retryable')  -- failed_retryable re-claimed past its cooldown
 *   --   AND (not_before IS NULL OR not_before <= now()) AND lane = ANY($lanes)
 *   --   ORDER BY priority DESC, created_at ASC FOR UPDATE SKIP LOCKED LIMIT $n;
 */
import { createHash } from 'node:crypto';
import { jobPayload, type JobPayload } from '@gios/shared';
import { pool } from '../db/pool.js';
import { RETRY_POLICY, type JobType, type Lane } from './lanes.js';

/** Deterministic, content-derived idempotency key (15-job-queue §3.2). */
export function idempotencyKey(jobType: JobType, parts: Array<string | undefined>): string {
  // Record-indexed recipe parts may be `undefined` under noUncheckedIndexedAccess; join() renders
  // an absent component as "", which is the intended behavior for a missing idempotency part.
  return createHash('sha256')
    .update([jobType, ...parts].join(':'))
    .digest('hex');
}

/**
 * Per-job-type idempotency-key recipes (15-job-queue §3.2 table). Callers pass the raw parts;
 * this keeps the recipe in one place so "same URL finds existing source" and "prevents
 * duplicate research" are the same mechanism (§3.2).
 */
export const IDEMPOTENCY_RECIPE: Record<JobType, (p: Record<string, string>) => string> = {
  intake_classify: (p) => idempotencyKey('intake_classify', [p.sourceItemId, p.privacyMode ?? '']),
  fetch: (p) =>
    idempotencyKey('fetch', [
      p.adapterName,
      p.adapterVersion,
      p.canonicalUrlOrFileHash,
      p.privacyMode ?? '',
      p.snapshotSeq ?? '', // bumped only when user forces a new snapshot (§3.2 carve-out)
    ]),
  extract: (p) => idempotencyKey('extract', [p.sourceItemId, p.rawPayloadHash, p.extractorVersion]),
  resolve: (p) =>
    idempotencyKey('resolve', [p.candidateEntityFingerprint, p.entityRegistryVersion]),
  research: (p) => idempotencyKey('research', [p.researchRunId, p.planHash]),
  synthesize: (p) =>
    idempotencyKey('synthesize', [p.dossierId, p.claimLedgerHash, p.promptVersion]),
  verify: (p) => idempotencyKey('verify', [p.dossierVersionId, p.verifierPromptVersion]),
  index: (p) => idempotencyKey('index', [p.absolutePath, p.contentHash]),
};

export interface DispatchInput {
  lane: Lane;
  jobType: JobType;
  /**
   * The job payload. Parsed against the @gios/shared `jobPayload` discriminated
   * union (job-payload.ts) inside dispatchWorkerJob() before enqueue — the SAME
   * contract the Python consumer validates (schemas.py 'job-payload'). Accepts an
   * unparsed bag here; the parse below narrows it to the correct JobType variant
   * (and applies the schema defaults that are stored).
   */
  payload: Record<string, unknown>;
  /** Precomputed idempotency key (use idempotencyKey()/IDEMPOTENCY_RECIPE). */
  idempotencyKey: string;
  priority?: number;
  /** Rate-limit cooldown / scheduled start (15-job-queue §7). */
  notBefore?: Date;
  /** Spec-mandated relations (15-job-queue §3.1) for inspectability + UI routing. */
  relations?: {
    sourceItemId?: string;
    entityId?: string;
    dossierId?: string;
    researchRunId?: string;
  };
}

export interface DispatchResult {
  jobId: string;
  /** True when an existing job covered this idempotency key — no new row created (§9). */
  idempotent: boolean;
}

/**
 * Enqueue a Python job into `worker_jobs` with the idempotency guarantee from §3.2/§9:
 * INSERT ... ON CONFLICT (job_type, idempotency_key) DO NOTHING RETURNING id. If nothing is
 * returned, the existing job is the answer and is surfaced to the user (no duplicate).
 *
 * Payload validation: input.payload is parsed against the @gios/shared `jobPayload` discriminated
 * union (job-payload.ts) BEFORE insert. The same contract is emitted to JSON Schema and validated
 * by the Python consumer (schemas.py 'job-payload'), so the cross-language hand-off binds one
 * source of truth (02-architecture §8; 15-job-queue §2/§3.1). The PARSED payload (schema defaults
 * applied) is what gets stored, so the row the worker claims already satisfies the contract.
 */
export async function dispatchWorkerJob(input: DispatchInput): Promise<DispatchResult> {
  // Validate input.payload against the shared job-payload contract before insert
  // (12-api-spec §4: "an output that fails schema validation triggers repair/retry"). Enqueue-time
  // failure is a hard stop — a malformed payload is a programming error, never enqueued.
  const parsed: JobPayload = jobPayload.parse(input.payload);
  // The discriminant MUST agree with the lane/type the caller picked (§3.1 single job_type).
  if (parsed.job_type !== input.jobType) {
    throw new Error(
      `dispatchWorkerJob: payload.job_type='${parsed.job_type}' != input.jobType='${input.jobType}'`,
    );
  }
  const maxAttempts = RETRY_POLICY[input.jobType].retryLimit;

  const insert = await pool.query<{ id: string }>(
    `INSERT INTO worker_jobs
       (lane, job_type, idempotency_key, status, priority, attempt, max_attempts,
        payload, not_before, source_item_id, entity_id, dossier_id, research_run_id)
     VALUES ($1, $2, $3, 'queued', $4, 0, $5, $6::jsonb, $7, $8, $9, $10, $11)
     ON CONFLICT (job_type, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      input.lane,
      input.jobType,
      input.idempotencyKey,
      input.priority ?? 0,
      maxAttempts,
      JSON.stringify(parsed),
      input.notBefore ?? null,
      input.relations?.sourceItemId ?? null,
      input.relations?.entityId ?? null,
      input.relations?.dossierId ?? null,
      input.relations?.researchRunId ?? null,
    ],
  );

  const created = insert.rows[0];
  if (created) {
    return { jobId: created.id, idempotent: false };
  }

  // Conflict: an existing job already occupies this idempotency key (in-flight or done).
  // Return it so the caller can surface the existing source/run (§9 "Prevents catalog pollution").
  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM worker_jobs WHERE job_type = $1 AND idempotency_key = $2 LIMIT 1`,
    [input.jobType, input.idempotencyKey],
  );
  return { jobId: existing.rows[0]?.id ?? '', idempotent: true };
}

/**
 * Request cancellation of a research run's jobs (15-job-queue §13). Workers poll the
 * cancel flag BETWEEN expensive steps, never mid-write, so state is never corrupted.
 */
export async function requestCancellation(
  researchRunId: string,
  requestedBy: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO cancellation (research_run_id, requested_by)
     VALUES ($1, $2)
     ON CONFLICT (research_run_id) DO NOTHING`,
    [researchRunId, requestedBy],
  );
  // beyond-spec: also mark still-queued jobs cancelled so they are never picked up.
  await pool.query(
    `UPDATE worker_jobs SET status = 'cancelled', updated_at = now()
     WHERE research_run_id = $1 AND status = 'queued'`,
    [researchRunId],
  );
}
