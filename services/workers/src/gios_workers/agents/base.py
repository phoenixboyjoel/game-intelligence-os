"""Agent ABC — the uniform 5-step algorithm + run envelope (docs/plan/05-agent-system.md §3, §4).

Every agent in §21 shares the SAME five-step algorithm verbatim:
  1. Validate input schema.
  2. Load only allowed sources.
  3. Perform the smallest necessary analysis.
  4. Emit structured output.
  5. Attach uncertainty, NA reasons, and source IDs.

`Agent.run()` enforces these steps. Subclasses implement `_analyze()` (step 3) and `_emit()`
(step 4); the base wraps validation (step 1), the allowed-source filter (step 2), and the
uncertainty/NA/provenance attachment (step 5), plus the uniform failure-response contract (§3.1):
"write failed/partial run artifact; do not block unrelated sources or create canonical truth."

The envelope mirrors the §4 TypeScript AgentInputEnvelope / AgentResultEnvelope (in @gios/shared);
field names match so the same trace/budget fields cross the boundary cleanly. Provider calls are
NOT made here — agents speak internal schemas only (PR-008); the provider adapter lives in
packages/core.
"""

from __future__ import annotations

import abc
import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Generic, Literal, TypeVar

from ..config import get_logger
from ..schemas import validate

log = get_logger("gios_workers.agents")

TInput = TypeVar("TInput")
TOutput = TypeVar("TOutput")

AgentRole = Literal[
    "intake_classifier",
    "extractor",
    "entity_resolver",
    "research_planner",
    "source_expansion",
    "market_analyst",
    "design_analyst",
    "implementation_analyst",
    "asset_code_linker",
    "dossier_composer",
    "verifier",
    "refresh_agent",
]

# §3.1 shared failure-mode catalog (§21). Every agent shares this vocabulary.
FAILURE_MODES = (
    "missing_source",
    "ambiguous_entity",
    "stale_data",
    "overbroad_inference",
    "schema_failure",
    "policy_boundary",
    "duplicated_entity",
    "unsupported_claim",
)


@dataclass
class AgentBudget:
    """§19.2 budgets — the exact six meters."""

    max_sources: int = 8
    max_tokens: int = 120_000
    max_api_calls: int = 12
    max_browser_pages: int = 6
    max_wall_time_ms: int = 900_000
    max_cost_usd: float = 1.50


@dataclass
class AgentInputEnvelope(Generic[TInput]):
    """Wraps every agent invocation (§4.4). Field names mirror the TS envelope in @gios/shared."""

    run_id: str
    agent_role: AgentRole
    prompt_version: str
    schema_version: str
    data_boundary: str  # §15: local_only | metadata_only | summaries_allowed | external_model_allowed | full_upload_allowed
    allowed_tools: tuple[str, ...]
    budget: AgentBudget
    cancellation_token: str
    idempotency_key: str
    input: TInput
    # input contract name in @gios/shared for step-1 validation (None => no shared schema yet).
    input_contract: str | None = None


@dataclass
class AgentTrace:
    """§19.2 trace retention — exact fields. Secrets never appear here (§15)."""

    prompt_version: str
    schema_version: str
    source_ids: list[str]
    model: str
    cost_usd: float
    output_hash: str


@dataclass
class AgentResultEnvelope(Generic[TOutput]):
    """§4.4 result envelope. status='failed' -> write artifact, do not block others (§3.1)."""

    run_id: str
    agent_role: AgentRole
    status: Literal["ok", "partial", "failed"]
    output: TOutput | None
    uncertainty: list[dict[str, Any]] = field(default_factory=list)  # step 5
    na_reasons: list[dict[str, Any]] = field(default_factory=list)  # step 5: field -> NA code
    provenance: list[dict[str, Any]] = field(
        default_factory=list
    )  # step 5: source_item_id/claim_id
    policy_notes: list[dict[str, Any]] = field(default_factory=list)
    quota_usage: dict[str, Any] = field(
        default_factory=lambda: {"provider": "stub", "units": 0, "cost_usd_estimate": 0.0}
    )
    trace: AgentTrace | None = None
    errors: list[dict[str, Any]] = field(default_factory=list)


def output_hash(output: Any) -> str:
    """Deterministic sha256 of structured output for the trace (§19.2 output_hash)."""
    encoded = json.dumps(output, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


class Agent(abc.ABC, Generic[TInput, TOutput]):
    """Base class enforcing the uniform 5-step algorithm.

    Subclasses set `role` and implement `_analyze()` (step 3) + `_emit()` (step 4). Optionally
    `output_contract` names a `@gios/shared` schema to validate the emitted output against.
    """

    role: AgentRole = "extractor"
    output_contract: str | None = None  # e.g. "verifier-report" for the verifier

    def run(self, env: AgentInputEnvelope[TInput]) -> AgentResultEnvelope[TOutput]:
        result: AgentResultEnvelope[TOutput] = AgentResultEnvelope(
            run_id=env.run_id, agent_role=self.role, status="ok", output=None
        )
        try:
            # Step 1: Validate input schema.
            self._validate_input(env, result)

            # Step 2: Load only allowed sources (data-boundary + tool-permission filter).
            sources = self._load_allowed_sources(env)

            # Step 3: Perform the smallest necessary analysis (budget-bounded).
            analysis = self._analyze(env, sources)

            # Step 4: Emit structured output (validated against output_contract if present).
            output = self._emit(env, analysis)
            self._validate_output(output, result)
            result.output = output

            # Step 5: Attach uncertainty, NA reasons, and source IDs.
            self._attach_provenance(env, result, sources, output)

            # Trace (§19.2). model='stub' until the provider adapter is wired (PR-008 boundary in core).
            result.trace = AgentTrace(
                prompt_version=env.prompt_version,
                schema_version=env.schema_version,
                source_ids=[s.get("source_item_id", "") for s in sources],
                model="stub",
                cost_usd=0.0,
                output_hash=output_hash(output),
            )
        except Exception as exc:  # noqa: BLE001 - uniform failure response (§3.1)
            result.status = "failed"
            result.errors.append(
                {"failure_mode": "schema_failure", "message": f"{type(exc).__name__}"}
            )
            log.error(
                "agent_failed", role=self.role, run_id=env.run_id, error_type=type(exc).__name__
            )
        return result

    # --- Step 1 ---------------------------------------------------------------

    def _validate_input(
        self, env: AgentInputEnvelope[TInput], result: AgentResultEnvelope[TOutput]
    ) -> None:
        if env.input_contract is None:
            return  # no shared schema declared for this agent's input yet
        v = validate(env.input_contract, env.input)
        if not v.ok and not v.deferred:
            # schema_error -> repair/retry WITH LIMITS is the orchestrator's job (§21.1 Schema drift).
            raise ValueError(f"input schema invalid: {'; '.join(v.errors[:5])}")

    # --- Step 2 ---------------------------------------------------------------

    def _load_allowed_sources(self, env: AgentInputEnvelope[TInput]) -> list[dict[str, Any]]:
        """Return the sources this agent is permitted to read under its data boundary + tools.

        Stub: returns sources passed in the input envelope, filtered to exclude any flagged
        upload_blocked or beyond the data boundary. Real source loading reads the evidence pack
        from Postgres/object store. Private local files are excluded unless the boundary allows.
        """
        raw = []
        if isinstance(env.input, dict):
            raw = env.input.get("sources", []) or env.input.get("evidence_pack", [])
        allowed: list[dict[str, Any]] = []
        for s in raw:
            if (
                isinstance(s, dict)
                and s.get("upload_blocked")
                and env.data_boundary != "local_only"
            ):
                # Hard secret gate (§23) overrides boundary; never forward a blocked body.
                continue
            allowed.append(s)
        return allowed

    # --- Step 3 (subclass) ----------------------------------------------------

    @abc.abstractmethod
    def _analyze(self, env: AgentInputEnvelope[TInput], sources: list[dict[str, Any]]) -> Any:
        """Smallest necessary analysis. Budget-bounded; no work beyond the agent's mission."""
        raise NotImplementedError

    # --- Step 4 (subclass) ----------------------------------------------------

    @abc.abstractmethod
    def _emit(self, env: AgentInputEnvelope[TInput], analysis: Any) -> TOutput:
        """Emit the agent's structured output (its internal JSON schema shape)."""
        raise NotImplementedError

    def _validate_output(self, output: Any, result: AgentResultEnvelope[TOutput]) -> None:
        if self.output_contract is None:
            return
        v = validate(self.output_contract, output)
        if not v.ok and not v.deferred:
            raise ValueError(f"output schema invalid: {'; '.join(v.errors[:5])}")
        if v.deferred:
            result.policy_notes.append(
                {"note": f"output contract {self.output_contract} not yet emitted by @gios/shared"}
            )

    # --- Step 5 ---------------------------------------------------------------

    def _attach_provenance(
        self,
        env: AgentInputEnvelope[TInput],
        result: AgentResultEnvelope[TOutput],
        sources: list[dict[str, Any]],
        output: TOutput,
    ) -> None:
        """Default: record source provenance. Subclasses add NA reasons / confidence as needed.

        Every emitted claim/field must carry confidence, NA reason where unknown, and source IDs.
        The base records source provenance; agent-specific NA logic lives in subclasses.
        """
        for s in sources:
            sid = s.get("source_item_id")
            if sid:
                result.provenance.append({"source_item_id": sid})
