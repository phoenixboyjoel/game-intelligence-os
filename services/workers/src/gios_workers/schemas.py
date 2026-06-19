"""Shared-contract loading and validation.

The cross-language contract (locked architecture §8): `@gios/shared` defines zod schemas in
TypeScript and emits the **same** contracts as JSON Schema to::

    packages/shared/dist/schema/*.json

so the Python fleet validates against the identical shapes the TS core binds. This module loads
those JSON Schemas and validates payloads, so "schema validation passes" (PR-003) holds across the
language boundary.

The canonical contracts (per the monorepo task spec + 15-job-queue §2/§3.1):
  - source-item       (§5 / §11)
  - claim             (§2 / §11)
  - adapter-result    (§20.1 canonical adapter output shape)
  - dossier           (§8 / §22)
  - verifier-report   (Appendix B)
  - job-payload       (the TS<->Python job hand-off contract; 15-job-queue §2/§3.1)

> Loader path is **stubbed-but-real**: it resolves `Settings.shared_schema_dir` and reads the files
> if present. Until the TS `build:schema` has run (dist/ is empty at scaffold time), validation is
> *deferred*: `validate()` records that no schema was available rather than passing silently or
> fabricating one. This keeps the stub honest (TODO markers, not fake "valid").
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from .config import get_logger, get_settings

log = get_logger("gios_workers.schemas")


# Canonical contract name -> emitted JSON Schema filename (kebab-case, per locked file conventions).
# Must match what packages/shared/src/emit-json-schema.ts writes into dist/schema/.
SCHEMA_FILES: dict[str, str] = {
    "source-item": "source-item.schema.json",
    "claim": "claim.schema.json",
    "adapter-result": "adapter-result.schema.json",
    "dossier": "dossier.schema.json",
    "verifier-report": "verifier-report.schema.json",
    # The TS<->Python job hand-off contract (15-job-queue §2/§3.1). The TS enqueue
    # (packages/core dispatch.ts) parses the same `jobPayload` union before insert.
    "job-payload": "job-payload.schema.json",
}


class SchemaUnavailable(RuntimeError):
    """Raised when a contract is referenced before @gios/shared has emitted its JSON Schema."""


@dataclass(frozen=True)
class ValidationResult:
    """Outcome of validating a payload against a shared contract.

    `validated` is False (with `deferred=True`) when the schema file does not exist yet — we do not
    pretend a payload is valid against a schema we never loaded.
    """

    contract: str
    ok: bool
    deferred: bool = False
    errors: tuple[str, ...] = ()

    @property
    def validated(self) -> bool:
        return self.ok and not self.deferred


def schema_path(contract: str) -> Path:
    """Resolve the on-disk path for a contract's JSON Schema (does not require it to exist)."""
    try:
        filename = SCHEMA_FILES[contract]
    except KeyError as exc:
        raise SchemaUnavailable(
            f"Unknown contract {contract!r}. Known: {sorted(SCHEMA_FILES)}"
        ) from exc
    return get_settings().shared_schema_dir / filename


@lru_cache(maxsize=len(SCHEMA_FILES))
def load_schema(contract: str) -> dict[str, Any]:
    """Load and cache a JSON Schema emitted by @gios/shared.

    Raises SchemaUnavailable if the dist file is missing (i.e. `pnpm --filter @gios/shared build`
    has not run). Callers that want graceful degradation should use `validate()` instead.
    """
    path = schema_path(contract)
    if not path.exists():
        raise SchemaUnavailable(
            f"Schema for {contract!r} not found at {path}. "
            "Run the @gios/shared schema emit (build:schema) to populate dist/schema/."
        )
    with path.open(encoding="utf-8") as fh:
        data: dict[str, Any] = json.load(fh)
    return data


def available_contracts() -> dict[str, bool]:
    """Map each contract to whether its JSON Schema is currently on disk (for health checks)."""
    return {name: schema_path(name).exists() for name in SCHEMA_FILES}


def validate(contract: str, payload: Any) -> ValidationResult:
    """Validate `payload` against a shared contract.

    Behavior:
      - Schema present + jsonschema installed -> real validation (ok/errors).
      - Schema absent (dist not built yet)     -> deferred (ok=False, deferred=True), logged once.
      - jsonschema not importable              -> deferred with a clear note.

    We never return ok=True for a schema we could not load — that would be fabricating correctness.
    """
    try:
        schema = load_schema(contract)
    except SchemaUnavailable as exc:
        log.warning("schema_deferred", contract=contract, reason=str(exc))
        return ValidationResult(contract=contract, ok=False, deferred=True, errors=(str(exc),))

    try:
        # Imported lazily; declared in deps but guarded for the light stub case.
        from jsonschema import Draft202012Validator
    except ImportError:  # pragma: no cover - defensive
        log.warning("jsonschema_missing", contract=contract)
        return ValidationResult(
            contract=contract,
            ok=False,
            deferred=True,
            errors=("jsonschema not installed; validation deferred",),
        )

    validator = Draft202012Validator(schema)
    errors = tuple(
        f"{'/'.join(str(p) for p in e.path) or '<root>'}: {e.message}"
        for e in sorted(validator.iter_errors(payload), key=lambda e: list(e.path))
    )
    if errors:
        # §10.1 schema_violation -> terminal (route to eval harness). Caller decides routing.
        log.warning("schema_invalid", contract=contract, error_count=len(errors))
        return ValidationResult(contract=contract, ok=False, errors=errors)
    return ValidationResult(contract=contract, ok=True)


def require_valid(contract: str, payload: Any) -> None:
    """Validate and raise on a real (non-deferred) failure.

    Used where a violation must hard-stop (e.g. before persisting a result). Deferred validation
    (schema not yet emitted) does NOT raise — it logs — so the scaffold runs end-to-end before the
    TS build has produced dist/schema/.
    """
    result = validate(contract, payload)
    if not result.ok and not result.deferred:
        raise SchemaUnavailable(
            f"Payload failed {contract} contract: " + "; ".join(result.errors[:10])
        )
