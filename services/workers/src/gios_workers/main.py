"""Worker entrypoint loop (docs/plan/02-architecture.md §3.1 Python sidecar; §15 consumer side).

The fleet:
  1. Resolves settings + logging (secrets redacted), pings Postgres.
  2. Polls the `worker_jobs` dispatch table with SELECT ... FOR UPDATE SKIP LOCKED (queue.claim_jobs).
  3. Dispatches each claimed job to its handler (adapter / agent / indexer).
  4. Reports the outcome: complete, retry/DLQ on failure, cancelled when the run was cancelled.
  5. Sleeps briefly when idle; shuts down gracefully on SIGINT/SIGTERM (the Rust core sends these
     on app quit — §9.2 first-run/shutdown lifecycle).

This is a polling consumer, not a pg-boss worker — the TS core owns pg-boss; the bridge is the
`worker_jobs` table (beyond-spec, see queue.py). Job-type -> handler routing covers the job types
in the §15 dispatch (`fetch`/`extract`/`resolve`/`research`/`synthesize`/`verify`/`index`); only the
stubbed handlers are wired so far, the rest return a clear "not implemented" failure (no fake work).
"""

from __future__ import annotations

import signal
import sys
import time
from types import FrameType
from typing import Any

from .adapters.document import DocumentFileAdapter
from .adapters.web_article import WebArticleAdapter
from .agents.extractor import ExtractorAgent
from .agents.verifier import VerifierAgent
from .config import get_logger, get_settings
from .db import connection, ping
from .indexers.base import ManifestEntry
from .indexers.godot import GodotIndexer
from .indexers.roblox import RobloxIndexer
from .indexers.unity import UnityIndexer
from .queue import (
    Cancelled,
    PayloadInvalid,
    WorkerJob,
    claim_jobs,
    complete_job,
    fail_job,
    mark_cancelled,
    require_valid_payload,
)

log = get_logger("gios_workers.main")

_shutdown = False


def _request_shutdown(signum: int, _frame: FrameType | None) -> None:
    global _shutdown
    _shutdown = True
    log.info("shutdown_requested", signal=signum)


# Adapter registry keyed by adapter_name (job.payload.adapter). Only stubs exist so far.
_ADAPTERS = {
    WebArticleAdapter.name: WebArticleAdapter,
    DocumentFileAdapter.name: DocumentFileAdapter,
}

# Engine indexer registry keyed by engine (job.payload.engine).
_INDEXERS = {
    GodotIndexer.engine: GodotIndexer,
    UnityIndexer.engine: UnityIndexer,
    RobloxIndexer.engine: RobloxIndexer,
}


class JobNotImplemented(Exception):
    """A claimed job type/handler is not yet implemented — fail honestly, never fake success."""


def dispatch(conn: Any, job: WorkerJob) -> dict[str, Any]:
    """Route a claimed job to its handler and return a result dict.

    Cancellation is checked at the start (the cheap step boundary before any expensive work, §13).
    The payload is then validated against the shared `job-payload` contract (15-job-queue §2/§3.1),
    mirroring the TS enqueue parse — a real violation is a terminal §10.1 schema_violation (DLQ).
    Handlers raise on failure; the loop classifies and routes via queue.fail_job.
    """
    from .queue import checkpoint  # local import to keep the module graph flat

    checkpoint(conn, job)  # §13: do not even start if the run was cancelled
    require_valid_payload(job)  # cross-language job-payload contract; deferred if dist/ not built

    job_type = job.job_type
    if job_type in ("fetch", "extract") and job.payload.get("adapter") in _ADAPTERS:
        return _handle_adapter(job)
    if job_type == "index":
        return _handle_index(job)
    if job_type == "verify":
        return _handle_verify(job)
    if job_type == "extract":  # extractor agent path (no adapter on payload)
        return _handle_extract_agent(job)

    # research / resolve / synthesize and any unstubbed path: honest not-implemented.
    raise JobNotImplemented(f"no handler for job_type={job_type!r}")


def _handle_adapter(job: WorkerJob) -> dict[str, Any]:
    from .adapters.base import AdapterContext

    adapter_cls = _ADAPTERS[job.payload["adapter"]]
    ctx = AdapterContext(
        source_item_id=job.source_item_id or "",
        canonical_url=job.payload.get("canonical_url"),
        file_hash=job.payload.get("file_hash"),
        data_boundary=job.payload.get("data_boundary", "local_only"),
        rbac_roles=tuple(job.payload.get("rbac_roles", ())),
        credential_ref=job.payload.get("credential_ref"),
        force_new_snapshot=bool(job.payload.get("force_new_snapshot", False)),
        payload=job.payload,
    )
    return adapter_cls().run(ctx)  # canonical §20.1 adapter-result dict


def _handle_index(job: WorkerJob) -> dict[str, Any]:
    engine = job.payload.get("engine", "")
    indexer_cls = _INDEXERS.get(engine)
    if indexer_cls is None:
        raise JobNotImplemented(f"no indexer for engine={engine!r}")
    manifest = [ManifestEntry.from_row(r) for r in job.payload.get("manifest", [])]
    result = indexer_cls().index(job.payload.get("project_id", ""), manifest)
    return {
        "engine": result.engine,
        "project_id": result.project_id,
        "assets": result.assets,
        "code_blocks": result.code_blocks,
        "dependency_edges": result.dependency_edges,
        "parse_errors": result.parse_errors,
    }


def _handle_verify(job: WorkerJob) -> dict[str, Any]:
    env = _agent_env(job, role="verifier")
    return _result_to_dict(VerifierAgent().run(env))


def _handle_extract_agent(job: WorkerJob) -> dict[str, Any]:
    env = _agent_env(job, role="extractor")
    return _result_to_dict(ExtractorAgent().run(env))


def _agent_env(job: WorkerJob, *, role: str) -> Any:
    from .agents.base import AgentBudget, AgentInputEnvelope

    return AgentInputEnvelope(
        run_id=job.research_run_id or job.id,
        agent_role=role,  # type: ignore[arg-type]
        prompt_version=job.payload.get("prompt_version", "v0"),
        schema_version=job.payload.get("schema_version", "v0"),
        data_boundary=job.payload.get("data_boundary", "local_only"),
        allowed_tools=tuple(job.payload.get("allowed_tools", ())),
        budget=AgentBudget(),
        cancellation_token=job.cancel_token or "",
        idempotency_key=job.idempotency_key or "",
        input=job.payload.get("input", job.payload),
    )


def _result_to_dict(env: Any) -> dict[str, Any]:
    # Flatten an AgentResultEnvelope to a JSON-storable dict for worker_jobs.result.
    return {
        "run_id": env.run_id,
        "agent_role": env.agent_role,
        "status": env.status,
        "output": env.output,
        "uncertainty": env.uncertainty,
        "na_reasons": env.na_reasons,
        "provenance": env.provenance,
        "policy_notes": env.policy_notes,
        "errors": env.errors,
    }


def run_once(conn: Any) -> int:
    """Claim and process one batch. Returns the number of jobs handled."""
    jobs = claim_jobs(conn)
    for job in jobs:
        try:
            result = dispatch(conn, job)
            complete_job(conn, job, result)
        except Cancelled:
            mark_cancelled(conn, job)
        except PayloadInvalid as exc:
            # §10.1 schema_violation — terminal. The TS orchestrator produced a payload that does
            # not match the shared job-payload contract: route to the eval harness / Admin DLQ.
            fail_job(
                conn,
                job,
                error_category="schema_violation",
                message=str(
                    exc
                ),  # already secret-free (jsonschema paths/messages, no payload echo)
                adapter=job.payload.get("adapter"),
                next_action="route to eval harness + Admin",
            )
        except JobNotImplemented as exc:
            fail_job(
                conn,
                job,
                error_category="schema_violation",  # terminal: route to Admin/eval (no fake work)
                message=str(exc),
                adapter=job.payload.get("adapter"),
                next_action="implement handler",
            )
        except Exception as exc:  # noqa: BLE001 - never crash the loop on one job
            # Default to retryable transient; the handler/adapter classifies precisely when it can.
            fail_job(
                conn,
                job,
                error_category="transient_service",
                message=f"{type(exc).__name__}",  # redacted; no args (may carry URLs/secrets)
                adapter=job.payload.get("adapter"),
            )
    return len(jobs)


def main() -> int:
    """Entrypoint: configure, verify DB, then poll-and-dispatch until shutdown."""
    signal.signal(signal.SIGINT, _request_shutdown)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _request_shutdown)

    settings = get_settings()
    log.info(
        "worker_starting",
        lanes=list(settings.worker_lanes),
        poll_interval_sec=settings.poll_interval_sec,
        # DATABASE_URL deliberately not logged (may carry a password).
        object_store_dir=str(settings.object_store_dir),
        shared_schema_dir=str(settings.shared_schema_dir),
    )

    if not ping():
        log.error("db_unavailable_at_startup")
        return 1

    log.info("worker_ready")
    while not _shutdown:
        try:
            with connection() as conn:
                handled = run_once(conn)
        except Exception as exc:  # noqa: BLE001 - loop resilience; a DB blip must not kill the fleet
            log.error("poll_cycle_error", error_type=type(exc).__name__)
            handled = 0
        if handled == 0:
            time.sleep(settings.poll_interval_sec)  # idle backoff

    log.info("worker_stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
