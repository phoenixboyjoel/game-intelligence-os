/**
 * pg-boss singleton: queue bootstrap, priority-lane registration, retry/backoff + DLQ config.
 *
 * Source: 15-job-queue-orchestration.md (whole doc) and 02-architecture §5.3 (why workers
 * consume from Postgres, not call the core directly). pg-boss is the LOCKED substitution for
 * BullMQ/Temporal (02-architecture table row "Jobs") — it preserves §19.2's durable jobs,
 * priority lanes, retries + jittered backoff, scheduling, idempotency, DLQ, cancellation, and
 * trace retention with no Redis dependency.
 *
 * NOTE ON CROSS-LANGUAGE DISPATCH: pg-boss is a TS-native producer/consumer. The Python worker
 * fleet does NOT speak pg-boss; it consumes a plain Postgres `worker_jobs` table via
 * SELECT ... FOR UPDATE SKIP LOCKED (see ./dispatch.ts). pg-boss here is used for (a) durable
 * scheduling/retries/DLQ of *TS-side* orchestration steps and (b) cron scheduling of the
 * scheduled_refresh lane. The two mechanisms share the same Postgres instance and the same
 * idempotency-key discipline. This split is beyond-spec and flagged in ./dispatch.ts.
 */
import PgBoss from 'pg-boss';
import { LANES, LANE_NAMES, RETRY_POLICY, type JobType, type Lane } from './lanes.js';

let bossInstance: PgBoss | null = null;

/**
 * Build the pg-boss instance. Reuses the same DATABASE_URL the pg Pool uses so queue tables
 * live in the same local Postgres (15-job-queue §2: "the only place that talks to pg-boss").
 */
function buildBoss(): PgBoss {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set; pg-boss cannot start (see db/pool.ts).');
  }
  return new PgBoss({
    connectionString,
    // pg-boss v10 dedicated schema; co-located in the same local Postgres as canonical truth
    // (02-architecture §5.1). supervise/migrate left at defaults (true) so start() bootstraps tables.
    schema: 'pgboss',
    application_name: 'gios-core-boss',
    // beyond-spec: run table maintenance daily (default). Completed/failed-job retention is set
    // PER JOB via deleteAfterSeconds in sendOptions() below, not as a constructor option (v10).
    maintenanceIntervalSeconds: 60 * 60 * 24,
    // DLQ: pg-boss dead-letter routing is configured per-queue on createQueue below; terminal
    // failures are ALSO projected into the app-owned `dead_letter` table (15-job-queue §10.2).
  });
}

/**
 * Start pg-boss and register the four priority lanes as distinct queues with a dead-letter
 * queue each. Idempotent: safe to call once at sidecar startup.
 */
export async function startQueue(): Promise<PgBoss> {
  if (bossInstance) return bossInstance;
  const boss = buildBoss();
  // TODO: route pg-boss internal logging through the redaction pipeline (13-security §2.2).
  boss.on('error', (err) => console.error('[gios-core] pg-boss error', err.message));
  await boss.start();

  // Register each lane as its own queue (15-job-queue §5: "separate queues", not just a
  // priority integer — a 5,000-item bulk import in `bulk_import` cannot starve a paste in
  // `manual`). Each lane gets a dedicated dead-letter queue for terminal failures.
  for (const lane of LANE_NAMES) {
    const { queue } = LANES[lane];
    await boss.createQueue(queue, {
      name: queue,
      // beyond-spec: per-queue dead-letter target; the DLQ payload retention requirement is
      // §19.2 ("payload, adapter, error category, next action") — mirrored in `dead_letter`.
      deadLetter: `${queue}__dlq`,
    });
    await boss.createQueue(`${queue}__dlq`, { name: `${queue}__dlq` });
  }

  bossInstance = boss;
  return boss;
}

export function getBoss(): PgBoss {
  if (!bossInstance) {
    throw new Error('pg-boss not started — call startQueue() at sidecar startup first.');
  }
  return bossInstance;
}

/**
 * Map a (lane, jobType) to the pg-boss send options that carry the retry policy + backoff.
 * Jittered backoff for 429 is layered in queue/rate-limiter (15-job-queue §7); pg-boss's
 * retryBackoff gives exponential, the rate-limiter adds the jitter + Retry-After respect.
 */
export function sendOptions(lane: Lane, jobType: JobType): PgBoss.SendOptions {
  const policy = RETRY_POLICY[jobType];
  return {
    retryLimit: policy.retryLimit,
    retryDelay: policy.retryDelaySec,
    retryBackoff: policy.retryBackoff,
    // priority within a lane (15-job-queue §5: "Within a lane we still use pg-boss priority").
    priority: 0,
    // beyond-spec: retention (keep completed/failed jobs ~30 days for regression-replay fixtures,
    // 15-job-queue §12) is configured on the queue policy at creation, NOT per-send — the pg-boss
    // v10 SendOptions type carries no retention field. TODO: set retention in createQueue/work opts.
  };
}

/** Graceful stop — drains workers, called on quit (02-architecture §9.2 step 7). */
export async function stopQueue(): Promise<void> {
  if (bossInstance) {
    await bossInstance.stop({ graceful: true });
    bossInstance = null;
  }
}
