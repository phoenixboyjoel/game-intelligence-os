"""Runtime configuration for the worker fleet.

Sources of truth (docs/plan/02-architecture.md §9.2, §10; §15 security):
  - In **dev**, config comes from the process environment or a local, never-committed `.env`.
  - In **prod**, the Rust core injects these at sidecar start; secrets come exclusively from the
    OS keychain and are NEVER read from a file or echoed into logs/traces (§15).

This module also installs the structlog configuration. The renderer is wired so secret-shaped
keys are redacted before anything is emitted — the locked rule "secrets never in logs" (§15).
"""

from __future__ import annotations

import os
from collections.abc import Mapping, MutableMapping
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

import structlog
from dotenv import load_dotenv

# Load .env once at import time. In prod the env is already populated by the Rust core, and a
# missing .env is fine (load_dotenv is a no-op then). We never *require* a file.
load_dotenv(override=False)


# ---------------------------------------------------------------------------
# Secret redaction (§15: "Never put them in prompts, traces, logs")
# ---------------------------------------------------------------------------

# beyond-spec: concrete substring set. The spec mandates redaction, not a specific list.
_SECRET_KEY_HINTS: tuple[str, ...] = (
    "secret",
    "token",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "key",
    "authorization",
    "auth",
    "credential",
    "cookie",
    "publisher_key",
    "bearer",
)

_REDACTED = "••••redacted••••"


def _looks_secret(key: str) -> bool:
    k = key.lower()
    return any(hint in k for hint in _SECRET_KEY_HINTS)


def redact_secrets(
    _logger: Any, _method_name: str, event_dict: MutableMapping[str, Any]
) -> MutableMapping[str, Any]:
    """structlog processor: redact secret-shaped keys anywhere in the event dict.

    Defensive: this is a backstop, not a license to log secrets. Adapters/agents must not place
    raw secrets in log context in the first place (§15).
    """

    def scrub(value: Any) -> Any:
        if isinstance(value, Mapping):
            return {k: (_REDACTED if _looks_secret(k) else scrub(v)) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return type(value)(scrub(v) for v in value)
        return value

    for key in list(event_dict.keys()):
        if _looks_secret(key):
            event_dict[key] = _REDACTED
        else:
            event_dict[key] = scrub(event_dict[key])
    return event_dict


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Settings:
    """Resolved worker configuration. Frozen so a run cannot mutate it mid-flight."""

    # Postgres wire connection on loopback (§5.1 boundary table). Never 0.0.0.0.
    # Example: postgresql://gameintel:gameintel_dev@127.0.0.1:5432/gameintel
    database_url: str

    # Local object store root (§3.1): snapshots / media / raw / thumbnails / transcripts.
    # Adapters write payloads here and store object-store:// URIs in results (never inline bytes).
    object_store_dir: Path

    # Path to the @gios/shared JSON Schema dist. The TS build emits here
    # (packages/shared/dist/schema/*.json). Validated payloads load from this dir (schemas.py).
    shared_schema_dir: Path

    # Logging.
    log_level: str = "INFO"
    log_json: bool = True  # JSON logs in prod; pretty console in dev when false

    # Queue polling cadence (queue.py). beyond-spec defaults; tune in Admin (§19.2).
    poll_interval_sec: float = 1.0
    claim_batch_size: int = 1
    worker_lanes: tuple[str, ...] = field(
        # §15 priority lanes — the Python fleet consumes all four by default.
        default=("manual", "verifier_blocking", "scheduled_refresh", "bulk_import"),
    )

    @property
    def raw_dir(self) -> Path:
        return self.object_store_dir / "raw"

    @property
    def snapshots_dir(self) -> Path:
        return self.object_store_dir / "snapshots"

    @property
    def media_dir(self) -> Path:
        return self.object_store_dir / "media"


def _env(name: str, default: str | None = None) -> str | None:
    val = os.environ.get(name, default)
    return val if val not in ("", None) else default


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Resolve settings from the environment.

    DATABASE_URL is required; everything else has a dev-friendly default. We deliberately do not
    print DATABASE_URL anywhere (it may carry a password).
    """
    database_url = _env("GIOS_DATABASE_URL") or _env("DATABASE_URL")
    if not database_url:
        # Honest failure, no fabrication. The Rust core injects this in prod.
        raise RuntimeError(
            "DATABASE_URL (or GIOS_DATABASE_URL) is not set. "
            "In dev, put it in services/workers/.env; in prod the Rust core injects it."
        )

    # Default object store under the OS app-data dir to match §3.1
    # (%APPDATA%/PhoenixFeather/GameIntelOS/objects on Windows). Overridable for dev.
    default_obj = _default_object_store_dir()
    object_store_dir = Path(_env("GIOS_OBJECT_STORE_DIR") or str(default_obj))

    # @gios/shared dist path. Default resolves relative to this file's monorepo location:
    # repo/services/workers/src/gios_workers/config.py — so the repo root is parents[4]
    # (gios_workers→src→workers→services→repo), then repo/packages/shared/dist/schema.
    default_schema = Path(__file__).resolve().parents[4] / "packages" / "shared" / "dist" / "schema"
    shared_schema_dir = Path(_env("GIOS_SHARED_SCHEMA_DIR") or str(default_schema))

    log_level = (_env("GIOS_LOG_LEVEL") or "INFO").upper()
    log_json = (_env("GIOS_LOG_JSON") or "true").lower() in ("1", "true", "yes")

    settings = Settings(
        database_url=database_url,
        object_store_dir=object_store_dir,
        shared_schema_dir=shared_schema_dir,
        log_level=log_level,
        log_json=log_json,
    )
    _configure_logging(settings)
    return settings


def _default_object_store_dir() -> Path:
    # beyond-spec: concrete per-OS resolution of §3.1's "%APPDATA%/PhoenixFeather/GameIntelOS".
    appdata = os.environ.get("APPDATA")  # Windows
    if appdata:
        return Path(appdata) / "PhoenixFeather" / "GameIntelOS" / "objects"
    # POSIX dev fallback.
    return Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))) / (
        "PhoenixFeather/GameIntelOS/objects"
    )


def _configure_logging(settings: Settings) -> None:
    """Install structlog with secret redaction always on (§15)."""
    renderer: Any = (
        structlog.processors.JSONRenderer()
        if settings.log_json
        else structlog.dev.ConsoleRenderer()
    )
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            redact_secrets,  # MUST run before the renderer
            structlog.processors.StackInfoRenderer(),
            renderer,
        ],
        wrapper_class=structlog.make_filtering_bound_logger(_level_to_int(settings.log_level)),
        cache_logger_on_first_use=True,
    )


def _level_to_int(level: str) -> int:
    import logging

    return getattr(logging, level.upper(), logging.INFO)


def get_logger(*args: Any, **kwargs: Any) -> Any:
    """Return a structlog logger (settings/logging are configured lazily on first use)."""
    get_settings()  # ensure logging is configured
    return structlog.get_logger(*args, **kwargs)
