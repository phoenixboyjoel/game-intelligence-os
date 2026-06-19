"""Cross-language job dispatch: the Python consumer side of `worker_jobs`.

## Why this exists (beyond-spec bridge)

docs/plan/15-job-queue-orchestration.md locks the queue onto **pg-boss**, which is TypeScript-only.
The monorepo cross-package contract adds a Postgres **`worker_jobs`** table so the TS core can hand
durable work to the Python fleet across the language boundary. The TS core (pg-boss producer) writes
rows; this module consumes them with::

    SELECT ... FROM worker_jobs
     WHERE status IN ('queued','failed_retryable') AND lane = ANY(%s)
       AND (not_before IS NULL OR not_before <= now())
     ORDER BY priority DESC, created_at ASC
     FOR UPDATE SKIP LOCKED
     LIMIT %s

`FOR UPDATE SKIP LOCKED` is the standard Postgres pattern for safe concurrent claiming: each poller
locks only the rows it claims and skips rows another worker already holds, so N workers never double-
process a job. The whole table shape here is **beyond-spec** (the plan never names `worker_jobs`);
column names mirror the §15 `job` projection and the §9 enums so packages/db can converge on them.

## Semantics implemented (mapped to §15 concerns)

- **Validate**  — the shared `job-payload` contract: a claimed row's `payload` is validated against
                  the @gios/shared JSON Schema (15-job-queue §2/§3.1) before dispatch, mirroring the
                  TS enqueue parse. A real violation is a terminal §10.1 `schema_violation` (DLQ).
- **Claim**     — §3 job identity; lock + flip `queued -> active`, stamp `claimed_at` / `worker_id`.
- **Complete**  — §4 lifecycle; `active -> completed`, store result envelope.
- **Fail**      — §3.3 retry policy + §10 DLQ: retryable & attempts left -> `failed_retryable`
                  with `not_before = now() + jittered_backoff`; else -> `failed_terminal` and a
                  `dead_letter` row (payload, adapter, error_category, next_action).
- **Cancellation** — §13: between expensive steps a worker calls `is_cancelled(run_id)`; a set flag
                  raises `Cancelled`, the job goes `cancelled`, partial work is preserved.

The orchestrator (TS) remains the source of truth for lanes/budgets/traces; this module only
advances `worker_jobs` rows it has claimed. It never writes canonical truth (§6).
"""

from __future__ import annotations

import os
import random
import socket
from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from .config import get_logger, get_settings
from .db import transaction
from .schemas import ValidationResult, validate

log = get_logger("gios_workers.queue")

# The shared job-payload contract (15-job-queue §2/§3.1). The TS enqueue
# (packages/core dispatch.ts) parses the SAME `jobPayload` union before insert; we
# validate the claimed row's payload against the emitted JSON Schema before dispatch.
JOB_PAYLOAD_CONTRACT = "job-payload"


class PayloadInvalid(Exception):
    """Raised when a claimed job's payload fails the shared job-payload contract (§10.1).

    This is a §10.1 `schema_violation` — terminal: the orchestrator (TS) is the producer, so a
    payload that does not match the shared contract is a contract breach, not transient. The
    worker loop routes it to the DLQ without consuming retries.
    """


# ---------------------------------------------------------------------------
# Retry policy (beyond-spec defaults; mirrors §3.3 RETRY_POLICY in packages/core/lanes.ts).
# Keep these in sync with the TS side so behavior is symmetric across the boundary.
# ---------------------------------------------------------------------------

RETRY_POLICY: dict[str, dict[str, Any]] = {
    "fetch": {"retry_limit": 5, "base_delay_sec": 4},
    "extract": {"retry_limit": 3, "base_delay_sec": 2},
    "resolve": {"retry_limit": 2, "base_delay_sec": 2},
    "research": {"retry_limit": 2, "base_delay_sec": 8},
    "synthesize": {"retry_limit": 2, "base_delay_sec": 8},
    "verify": {"retry_limit": 2, "base_delay_sec": 8},
    "index": {"retry_limit": 3, "base_delay_sec": 1},
}

# §10.1 error categories. Terminal categories short-circuit to the DLQ without consuming retries.
RETRYABLE_CATEGORIES: frozenset[str] = frozenset(
    {"rate_limit", "network_timeout", "transient_service", "parser_error"}
)
TERMINAL_CATEGORIES: frozenset[str] = frozenset(
    {
        "schema_violation",
        "gone_or_malformed",
        "secret_detected",  # §15/§23: never retried; hard block
    }
)
# These are pause-and-explain states (§11 human gates), not DLQ failures — handled by the
# orchestrator, but recognized here so we don't mis-route them as retryable.
GATE_CATEGORIES: frozenset[str] = frozenset({"blocked_auth", "blocked_policy", "budget_exceeded"})

# Bridge: adapter-FETCH failure category (the §20.1 adapter-result `errors[].category` in
# @gios/shared) -> queue ROUTING category (above). Two intentionally distinct namespaces — the
# adapter layer reports *why a fetch failed*; the queue layer decides *how the job failure routes*.
# They overlap only on rate_limit / secret_detected, so a worker failing a job from an adapter-result
# error MUST translate through this map before calling `fail_job(error_category=...)`. Keep in sync
# with ADAPTER_ERROR_TO_QUEUE_CATEGORY in packages/core/src/queue/lanes.ts.
ADAPTER_TO_QUEUE_CATEGORY: dict[str, str] = {
    "auth": "blocked_auth",
    "rate_limit": "rate_limit",
    "quota": "budget_exceeded",
    "parse": "parser_error",
    "policy": "blocked_policy",
    "unavailable": "gone_or_malformed",
    "schema": "schema_violation",
    "cost_ceiling": "budget_exceeded",
    "secret_detected": "secret_detected",
}


def queue_category_for_adapter_error(adapter_category: str) -> str:
    """Translate an adapter-result error category into the §10.1 queue routing category.

    Callers that fail a job from an adapter-result error pass the result of this into
    `fail_job(error_category=...)` so the disjoint namespaces are bridged explicitly. An unknown
    category defaults to the retryable `transient_service` rather than silently mis-routing.
    """
    return ADAPTER_TO_QUEUE_CATEGORY.get(adapter_category, "transient_service")


_BACKOFF_CAP_SEC = 300  # §7 full-jitter cap


class Cancelled(Exception):
    """Raised by a worker checkpoint when a run-level cancellation is observed (§13)."""


@dataclass(frozen=True)
class WorkerJob:
    """A claimed row from `worker_jobs`. Mirrors the §15 `job` projection columns we depend on."""

    id: str
    lane: str
    job_type: str
    # The job payload. Shape is the @gios/shared `job-payload` discriminated union (keyed on
    # `job_type`); validate via `validate_payload(job)` / `require_valid_payload(job)` before
    # dispatch. Kept as a dict here (jsonb round-trips as a dict) — the JSON Schema is the contract.
    payload: dict[str, Any]
    attempt: int
    max_attempts: int
    cancel_token: str | None
    source_item_id: str | None
    research_run_id: str | None
    idempotency_key: str | None

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> WorkerJob:
        payload = row.get("payload") or {}
        if isinstance(payload, str):  # defensive: jsonb may arrive as text in some drivers
            import json

            payload = json.loads(payload)
        return cls(
            id=str(row["id"]),
            lane=row["lane"],
            job_type=row["job_type"],
            payload=payload,
            attempt=int(row.get("attempt", 0)),
            max_attempts=int(row.get("max_attempts", _default_max_attempts(row["job_type"]))),
            cancel_token=_opt_str(row.get("cancel_token")),
            source_item_id=_opt_str(row.get("source_item_id")),
            research_run_id=_opt_str(row.get("research_run_id")),
            idempotency_key=_opt_str(row.get("idempotency_key")),
        )


def _opt_str(v: Any) -> str | None:
    return None if v is None else str(v)


def _default_max_attempts(job_type: str) -> int:
    return RETRY_POLICY.get(job_type, {"retry_limit": 1})["retry_limit"]


def _worker_id() -> str:
    # Stable-ish identity for observability (which poller holds a job). Not a secret.
    return f"{socket.gethostname()}#{os.getpid()}"


# ---------------------------------------------------------------------------
# Payload validation (cross-language job-payload contract)
# ---------------------------------------------------------------------------


def validate_payload(job: WorkerJob) -> ValidationResult:
    """Validate a claimed job's payload against the shared `job-payload` contract.

    Mirrors the TS enqueue parse (packages/core dispatch.ts `jobPayload.parse`). The JSON Schema is
    a discriminated union on `job_type`; jsonschema's `oneOf`/`const` matching selects the variant
    for `job.job_type`, so a `fetch` payload missing `adapter`, etc., fails here.

    Returns the ValidationResult; callers decide routing. When the emitted dist/schema/ is absent
    (TS build:schema not yet run), validation is *deferred* (ok=False, deferred=True) — honest, not
    a fake pass. `require_valid_payload` is the hard-stop variant used before dispatch.
    """
    return validate(JOB_PAYLOAD_CONTRACT, job.payload)


def require_valid_payload(job: WorkerJob) -> None:
    """Hard-stop on a real (non-deferred) job-payload contract violation (§10.1 schema_violation).

    Raises PayloadInvalid so the worker loop routes the job to the DLQ as a terminal
    schema_violation. Deferred validation (schema not emitted yet) does NOT raise — it is logged by
    `validate()` — so the scaffold runs end-to-end before the TS build has produced dist/schema/.
    """
    result = validate_payload(job)
    if not result.ok and not result.deferred:
        raise PayloadInvalid(
            f"job {job.id} ({job.job_type}) failed job-payload contract: "
            + "; ".join(result.errors[:10])
        )


# ---------------------------------------------------------------------------
# Claim
# ---------------------------------------------------------------------------


def claim_jobs(
    conn: psycopg.Connection[dict[str, Any]],
    *,
    lanes: tuple[str, ...] | None = None,
    batch_size: int | None = None,
) -> list[WorkerJob]:
    """Atomically claim up to `batch_size` queued jobs from the given lanes.

    Uses SELECT ... FOR UPDATE SKIP LOCKED inside a transaction, then flips the claimed rows to
    'active'. Returns the claimed jobs (possibly empty). The transaction commits on exit so the
    'active' flip and lock release are durable before the worker starts the (possibly long) job.
    """
    settings = get_settings()
    lanes = lanes or settings.worker_lanes
    batch_size = batch_size or settings.claim_batch_size
    worker = _worker_id()

    claimed: list[WorkerJob] = []
    with transaction(conn) as cur:
        cur.execute(
            """
            SELECT id, lane, job_type, payload, attempt, max_attempts,
                   cancel_token, source_item_id, research_run_id, idempotency_key
              FROM worker_jobs
             -- 'failed_retryable' is re-claimed once its backoff cooldown (not_before) elapses; that is
             -- what makes the §3.3 retry policy live (the fail path parks the job here behind a delay).
             WHERE status IN ('queued', 'failed_retryable')
               AND lane = ANY(%(lanes)s)
               AND (not_before IS NULL OR not_before <= now())
             ORDER BY priority DESC, created_at ASC
             FOR UPDATE SKIP LOCKED
             LIMIT %(batch)s
            """,
            {"lanes": list(lanes), "batch": batch_size},
        )
        rows = cur.fetchall()
        for row in rows:
            cur.execute(
                """
                UPDATE worker_jobs
                   SET status = 'active',
                       attempt = attempt + 1,
                       worker_id = %(worker)s,
                       claimed_at = now(),
                       updated_at = now()
                 WHERE id = %(id)s
                """,
                {"worker": worker, "id": row["id"]},
            )
            claimed.append(WorkerJob.from_row(row))

    for job in claimed:
        log.info(
            "job_claimed",
            job_id=job.id,
            lane=job.lane,
            job_type=job.job_type,
            attempt=job.attempt + 1,
            worker=worker,
        )
    return claimed


# ---------------------------------------------------------------------------
# Complete
# ---------------------------------------------------------------------------


def complete_job(
    conn: psycopg.Connection[dict[str, Any]],
    job: WorkerJob,
    result: dict[str, Any] | None = None,
) -> None:
    """Mark a claimed job completed and store its result envelope.

    `result` is expected to be a schema-validated structure (e.g. an adapter-result dict for fetch,
    a verifier-report for verify). Validation is the caller's responsibility (schemas.py).
    """
    with transaction(conn) as cur:
        cur.execute(
            """
            UPDATE worker_jobs
               SET status = 'completed',
                   result = %(result)s,
                   finished_at = now(),
                   updated_at = now()
             WHERE id = %(id)s
            """,
            {"result": Jsonb(result or {}), "id": job.id},
        )
    log.info("job_completed", job_id=job.id, job_type=job.job_type)


# ---------------------------------------------------------------------------
# Fail (retry + DLQ)
# ---------------------------------------------------------------------------


def fail_job(
    conn: psycopg.Connection[dict[str, Any]],
    job: WorkerJob,
    *,
    error_category: str,
    message: str,
    adapter: str | None = None,
    retry_after_sec: float | None = None,
    next_action: str | None = None,
) -> str:
    """Classify a failure and route it: retry, dead-letter, or hand off to the gate handler.

    Returns the new status string. Implements §3.3 (retry policy) and §10 (DLQ) symmetric with the
    TS side. `message` MUST be free of secrets/PII (§15) — callers pass redacted text only.
    """
    last_error = {
        "category": error_category,
        "message": message,  # caller guarantees no secrets/PII
        "retryable": error_category in RETRYABLE_CATEGORIES,
        "occurred_at": "now",  # DB stamps real time; this is a marker
    }

    # Gate categories are pause-and-explain (§11), not failures. The orchestrator owns the gate UI;
    # here we just park the job and let TS pick it up. We do not DLQ these.
    if error_category in GATE_CATEGORIES:
        with transaction(conn) as cur:
            cur.execute(
                """
                UPDATE worker_jobs
                   SET status = 'paused_gate',
                       last_error = %(err)s,
                       updated_at = now()
                 WHERE id = %(id)s
                """,
                {"err": Jsonb(last_error), "id": job.id},
            )
        log.warning("job_paused_gate", job_id=job.id, category=error_category)
        return "paused_gate"

    attempts_used = job.attempt + 1  # claim_jobs already incremented in DB; mirror it here
    retryable = error_category in RETRYABLE_CATEGORIES and error_category not in TERMINAL_CATEGORIES
    has_attempts_left = attempts_used < job.max_attempts

    if retryable and has_attempts_left:
        delay = (
            retry_after_sec
            if retry_after_sec is not None
            else _backoff_delay_sec(job.job_type, attempts_used)
        )
        with transaction(conn) as cur:
            # Park the job 'failed_retryable' behind a `not_before` cooldown. claim_jobs re-claims this
            # status once the cooldown elapses (it selects status IN ('queued','failed_retryable')), so
            # the backoff is live — leaving it 'failed_retryable' while the claim query only looked at
            # 'queued' meant retryable jobs were never re-run. attempt is re-incremented on re-claim.
            cur.execute(
                """
                UPDATE worker_jobs
                   SET status = 'failed_retryable',
                       last_error = %(err)s,
                       not_before = now() + (%(delay)s || ' seconds')::interval,
                       updated_at = now()
                 WHERE id = %(id)s
                """,
                {"err": Jsonb(last_error), "delay": str(delay), "id": job.id},
            )
        log.warning(
            "job_retry_scheduled",
            job_id=job.id,
            category=error_category,
            delay_sec=round(delay, 2),
            attempt=attempts_used,
            max=job.max_attempts,
        )
        return "failed_retryable"

    # Terminal: route to the dead-letter queue (§10) and keep the source_item intact.
    return _dead_letter(
        conn,
        job,
        error_category=error_category,
        last_error=last_error,
        adapter=adapter,
        next_action=next_action or _default_next_action(error_category),
    )


def _dead_letter(
    conn: psycopg.Connection[dict[str, Any]],
    job: WorkerJob,
    *,
    error_category: str,
    last_error: dict[str, Any],
    adapter: str | None,
    next_action: str,
) -> str:
    with transaction(conn) as cur:
        cur.execute(
            """
            UPDATE worker_jobs
               SET status = 'failed_terminal',
                   last_error = %(err)s,
                   finished_at = now(),
                   updated_at = now()
             WHERE id = %(id)s
            """,
            {"err": Jsonb(last_error), "id": job.id},
        )
        # dead_letter table per §10.2. Preserves payload + adapter + error_category + next_action.
        cur.execute(
            """
            INSERT INTO dead_letter
                (job_id, lane, adapter, error_category, payload, error_detail, next_action,
                 source_item_id)
            VALUES
                (%(job_id)s, %(lane)s, %(adapter)s, %(category)s, %(payload)s, %(detail)s,
                 %(next_action)s, %(source_item_id)s)
            """,
            {
                "job_id": job.id,
                "lane": job.lane,
                "adapter": adapter,
                "category": error_category,
                "payload": Jsonb(job.payload),
                "detail": Jsonb(last_error),
                "next_action": next_action,
                "source_item_id": job.source_item_id,
            },
        )
    log.error(
        "job_dead_lettered",
        job_id=job.id,
        category=error_category,
        adapter=adapter,
        next_action=next_action,
    )
    return "failed_terminal"


def _backoff_delay_sec(job_type: str, attempt: int) -> float:
    """Full-jitter exponential backoff (§7). Mirrors backoffDelaySec in packages/core."""
    base = RETRY_POLICY.get(job_type, {"base_delay_sec": 2})["base_delay_sec"]
    exp = min(_BACKOFF_CAP_SEC, base * (2**attempt))
    return random.random() * exp  # full jitter in [0, exp)


def _default_next_action(error_category: str) -> str:
    # §10.1 "Default next action" column.
    return {
        "schema_violation": "route to eval harness + Admin",
        "gone_or_malformed": "mark unavailable; allow manual notes",
        "parser_error": "fall back to manual note / metadata-only",
        "secret_detected": "redact + block upload; rotate key (§15/§23)",
    }.get(error_category, "review in Admin DLQ")


# ---------------------------------------------------------------------------
# Cancellation (§13)
# ---------------------------------------------------------------------------


def is_cancelled(conn: psycopg.Connection[dict[str, Any]], research_run_id: str | None) -> bool:
    """Return True if a run-level cancellation has been requested (§13).

    Workers call this at step boundaries (never mid-write). The `cancellation` table is written by
    the TS core / UI when the user stops a run.
    """
    if not research_run_id:
        return False
    with conn.cursor() as cur:
        cur.execute(
            "SELECT 1 FROM cancellation WHERE research_run_id = %(rid)s LIMIT 1",
            {"rid": research_run_id},
        )
        return cur.fetchone() is not None


def checkpoint(conn: psycopg.Connection[dict[str, Any]], job: WorkerJob) -> None:
    """Cancellation checkpoint to call between expensive steps (§13).

    Raises Cancelled if the run was cancelled. The worker loop catches this, flushes partial work
    (which "can fail and still remain valuable", §15), and marks the job cancelled.
    """
    if is_cancelled(conn, job.research_run_id):
        raise Cancelled(f"run {job.research_run_id} cancelled")


def mark_cancelled(conn: psycopg.Connection[dict[str, Any]], job: WorkerJob) -> None:
    """Transition a claimed job to 'cancelled' (keeps trace; no canonical change — §13)."""
    with transaction(conn) as cur:
        cur.execute(
            """
            UPDATE worker_jobs
               SET status = 'cancelled', finished_at = now(), updated_at = now()
             WHERE id = %(id)s
            """,
            {"id": job.id},
        )
    log.info("job_cancelled", job_id=job.id, research_run_id=job.research_run_id)


# Expected `worker_jobs` columns (consumer contract — packages/db must provide a matching migration):
#   id uuid pk, lane text (CHECK), job_type text, idempotency_key text, status text (CHECK),
#   priority int, attempt int, max_attempts int, payload jsonb, result jsonb, last_error jsonb,
#   not_before timestamptz, cancel_token uuid, worker_id text, claimed_at timestamptz,
#   finished_at timestamptz, created_at timestamptz, updated_at timestamptz,
#   source_item_id uuid, entity_id uuid, dossier_id uuid, research_run_id uuid, parent_job_id uuid.
# (lane / status are TEXT + CHECK in packages/db/migrations/0007_ops.sql — NOT named enums; a new
#  lane/status never requires an ALTER TYPE. That migration is the authoritative column set.)
