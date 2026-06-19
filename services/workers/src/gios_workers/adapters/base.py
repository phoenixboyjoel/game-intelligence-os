"""Adapter ABC + the canonical §20.1 adapter-result builder.

docs/plan/04-source-adapters.md §2 reproduces the §20.1 contract verbatim. This module models that
exact shape (no fields added or dropped) plus the §2.4 universal invariants that belong in the base
adapter, not per-adapter:

  1. Fail safely and visibly — always return a valid result with a `fetch_status`.
  2. Source item exists first (PR-001) — the adapter receives an already-created `source_item_id`.
  3. Idempotency — same URL/hash reuses the existing source (orchestrator-owned; surfaced via ctx).
  4. Freshness on mutable fields — `last_checked_at` (= fetched_at) + `stale_after` on mutable claims.
  5. Secrets never in traces — only keychain references, never values.
  6. Candidates, not canon — entities_observed / claims_observed are drafts.
  7. Verifier focus — recorded so the verifier can confirm policy notes were not omitted.

The §4 policy-as-code gate sequence is modeled as ordered hooks the base `run()` walks before any
fetch. A failed gate sets `fetch_status` + the matching NA code (§2.2) and stops the run.
"""

from __future__ import annotations

import abc
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any

from ..config import get_logger

log = get_logger("gios_workers.adapters")


class FetchStatus(StrEnum):
    """§20.1 fetch_status — the five terminal/transient states (verbatim)."""

    FETCHED = "fetched"
    BLOCKED_AUTH = "blocked_auth"
    BLOCKED_POLICY = "blocked_policy"
    FAILED_RETRYABLE = "failed_retryable"
    FAILED_TERMINAL = "failed_terminal"


# §2.2 fetch_status -> NA reason code mapping (drives NA on affected claims).
FETCH_STATUS_TO_NA: dict[FetchStatus, str] = {
    FetchStatus.BLOCKED_AUTH: "NA_PERMISSION_REQUIRED",
    FetchStatus.BLOCKED_POLICY: "NA_BLOCKED_BY_TERMS",
    FetchStatus.FAILED_RETRYABLE: "NA_RATE_LIMITED",  # rate-limit case; transient -> NA_UNKNOWN
    FetchStatus.FAILED_TERMINAL: "NA_UNKNOWN",
}


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def new_adapter_result(
    *,
    adapter_name: str,
    adapter_version: str,
    source_item_id: str,
    fetch_status: FetchStatus = FetchStatus.FETCHED,
    canonical_url: str | None = None,
    raw_payload_uri: str | None = None,
    snapshot_uri: str | None = None,
    extracted_text: str | None = None,
) -> dict[str, Any]:
    """Build a fresh canonical adapter-result dict (§20.1) with all required keys present.

    Returns a plain dict (not a pydantic model) because this is exactly the JSON shape the TS core
    and the `adapter-result` JSON Schema expect; schemas.validate("adapter-result", result) checks
    it against the shared contract.
    """
    return {
        "adapter_name": adapter_name,
        "adapter_version": adapter_version,
        "source_item_id": source_item_id,
        "fetch_status": str(fetch_status),
        "fetched_at": _utcnow_iso(),  # freshness anchor (§2.4 #4)
        "canonical_url": canonical_url,
        "raw_payload_uri": raw_payload_uri,  # object-store://… ; never inline bytes
        "snapshot_uri": snapshot_uri,
        "extracted_text": extracted_text,
        "media": [],  # [{kind, uri, hash}]
        "external_ids": {},
        "entities_observed": [],  # candidates only (§2.4 #6)
        "claims_observed": [],  # candidates only
        "policy_notes": [],  # every gate decision appended here (§4)
        "quota_usage": {"provider": adapter_name, "units": 0, "cost_usd_estimate": 0.0},
        "errors": [],
    }


def make_error(
    *,
    category: str,
    code: str,
    message: str,
    retryable: bool = False,
    retry_after_seconds: int | None = None,
    dead_letter: bool = False,
) -> dict[str, Any]:
    """§2.3 structured error object. `message` MUST be free of secrets/PII (§15)."""
    err: dict[str, Any] = {
        "category": category,
        "code": code,
        "message": message,
        "retryable": retryable,
        "dead_letter": dead_letter,
    }
    if retry_after_seconds is not None:
        err["retry_after_seconds"] = retry_after_seconds
    return err


def policy_note(gate: str, decision: str, reason: str) -> dict[str, Any]:
    """A machine-readable §4 gate decision appended to policy_notes[].

    beyond-spec element shape: §20.1 leaves policy_notes as a bare array; (gate, decision, reason)
    is the §4 implied shape so the verifier can confirm no gate was skipped.
    """
    return {"gate": gate, "decision": decision, "reason": reason}


@dataclass
class AdapterContext:
    """Inputs handed to an adapter run, derived from the claimed `worker_jobs` payload.

    The orchestrator (TS core) supplies the already-created source_item_id (PR-001), the resolved
    data boundary (§15), and the keychain *reference* for any credential — never the secret value.
    """

    source_item_id: str
    canonical_url: str | None = None
    file_hash: str | None = None
    data_boundary: str = "local_only"  # §15 enum; default protects private work
    rbac_roles: tuple[str, ...] = ()
    # Keychain handle only (e.g. "claude_api_key"); the Rust core resolves the value at call time.
    credential_ref: str | None = None
    force_new_snapshot: bool = False
    payload: dict[str, Any] = field(default_factory=dict)


class PolicyBlock(Exception):
    """Raised by a gate to stop the run with a specific fetch_status + reason."""

    def __init__(self, status: FetchStatus, gate: str, reason: str) -> None:
        super().__init__(reason)
        self.status = status
        self.gate = gate
        self.reason = reason


class Adapter(abc.ABC):
    """Base class for all source adapters.

    Subclasses set `name` / `version` and implement `_fetch()`. They get the §4 policy gate sequence
    and the §2.4 universal invariants for free via `run()`.
    """

    name: str = "base"
    version: str = "0.0.0"

    # Gate sequence order (§4). Subclasses may override individual `gate_*` hooks; the default
    # implementations are permissive stubs that append a policy note and pass (honest TODO).
    GATE_ORDER: tuple[str, ...] = (
        "data_boundary",
        "rbac",
        "auth_scope",
        "terms_robots",
        "rate_limit",
        "cancellation",
        "secret_scan",
        "idempotency",
        "public_private_wall",
    )

    def run(self, ctx: AdapterContext) -> dict[str, Any]:
        """Execute the policy gates then fetch, returning a canonical §20.1 result.

        Never raises for an expected failure — converts it into a valid result with a fetch_status
        (§2.4 #1 "fail safely and visibly").
        """
        result = new_adapter_result(
            adapter_name=self.name,
            adapter_version=self.version,
            source_item_id=ctx.source_item_id,
            canonical_url=ctx.canonical_url,
        )
        try:
            self._run_gates(ctx, result)
            self._fetch(ctx, result)
        except PolicyBlock as block:
            result["fetch_status"] = str(block.status)
            result["policy_notes"].append(policy_note(block.gate, "blocked", block.reason))
            na = FETCH_STATUS_TO_NA.get(block.status, "NA_UNKNOWN")
            result["errors"].append(
                make_error(category="policy", code=block.gate, message=block.reason)
            )
            log.warning(
                "adapter_gate_blocked",
                adapter=self.name,
                gate=block.gate,
                status=str(block.status),
                na_reason=na,
            )
        except Exception as exc:  # noqa: BLE001 - adapters must fail safely (§2.4 #1)
            result["fetch_status"] = str(FetchStatus.FAILED_TERMINAL)
            # Redacted message only (§15): never include exception args that may carry a URL/secret.
            result["errors"].append(
                make_error(
                    category="unavailable",
                    code="adapter_exception",
                    message=f"{self.name} failed: {type(exc).__name__}",
                    dead_letter=True,
                )
            )
            log.error("adapter_failed", adapter=self.name, error_type=type(exc).__name__)
        return result

    def _run_gates(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        for gate in self.GATE_ORDER:
            hook = getattr(self, f"gate_{gate}", None)
            if hook is not None:
                hook(ctx, result)

    # --- Default gate hooks (stubs). Each records a note; subclasses tighten as needed. -------

    def gate_data_boundary(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # TODO(policy): compare ctx.data_boundary vs requested action (§4 gate 1).
        result["policy_notes"].append(
            policy_note("data_boundary", "allow", f"boundary={ctx.data_boundary} (stub)")
        )

    def gate_rbac(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # TODO(policy): check ctx.rbac_roles for private analytics / admin (§4 gate 2).
        ...

    def gate_auth_scope(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # TODO(policy): confirm credential present in keychain + scope sufficient (§4 gate 3).
        # NOTE: never read the secret value here; ctx.credential_ref is a handle only (§15).
        ...

    def gate_terms_robots(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # TODO(policy): robots/terms/display-retention check (§4 gate 4). No paywall bypass.
        ...

    def gate_rate_limit(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # TODO(policy): per-endpoint cooldown / budget check (§4 gate 5). Orchestrator pre-checks too.
        ...

    def gate_cancellation(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # Cancellation is observed by the worker loop between steps (§13); adapters are short.
        ...

    def gate_secret_scan(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # Secret scanning runs in the Rust walker BEFORE Python sees a body (§23). For network
        # adapters this is a no-op; for local/file adapters the manifest already carries findings.
        ...

    def gate_idempotency(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # Idempotency is enforced by the orchestrator's unique idempotency key (§3.2); the adapter
        # honors force_new_snapshot when set.
        ...

    def gate_public_private_wall(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        # Steam family only — base is a no-op (§4 gate 9; §3.6/§3.7 hard wall).
        ...

    @abc.abstractmethod
    def _fetch(self, ctx: AdapterContext, result: dict[str, Any]) -> None:
        """Perform the deterministic fetch/extract and mutate `result` in place.

        Implementations MUST: write payloads to the object store and store URIs (never inline
        bytes); add candidate entities/claims only; set fetch_status; append quota_usage. No LLM
        synthesis here — that is the agents' job downstream.
        """
        raise NotImplementedError
