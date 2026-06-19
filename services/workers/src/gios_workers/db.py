"""Postgres connectivity for the worker fleet (psycopg 3).

The fleet talks to the single local Postgres over the wire protocol on loopback
(docs/plan/02-architecture.md §5.1). It is a *consumer* of the `worker_jobs` dispatch table and a
writer of *proposals* (claims / candidate entities / dossier drafts) — never canonical truth, which
only the TS core API may write (§6 canonical write rule).

This module intentionally keeps a thin surface: a context-managed connection and a tiny helper to
run a unit of work in a transaction. Higher-level claim/complete/fail logic lives in queue.py.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import psycopg
from psycopg.rows import dict_row

from .config import get_logger, get_settings

log = get_logger("gios_workers.db")


def connect() -> psycopg.Connection[dict[str, Any]]:
    """Open a new psycopg connection using the configured DATABASE_URL.

    - `row_factory=dict_row` so callers get dict rows (mirrors the JSON-ish payloads we pass around).
    - `autocommit=False` by default; use `transaction()` / explicit commits.
    Caller owns closing the connection (use `connection()` for a managed one).
    """
    settings = get_settings()
    # NOTE: DATABASE_URL may carry a password; never log it (handled by config redaction anyway).
    conn = psycopg.connect(settings.database_url, row_factory=dict_row, autocommit=False)
    return conn


@contextmanager
def connection() -> Iterator[psycopg.Connection[dict[str, Any]]]:
    """Context-managed connection that is always closed."""
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def transaction(
    conn: psycopg.Connection[dict[str, Any]],
) -> Iterator[psycopg.Cursor[dict[str, Any]]]:
    """Run a unit of work in a transaction, yielding a cursor.

    Commits on success, rolls back on exception. Used by the queue claim/complete/fail paths so a
    crash mid-step never half-applies a status change (§15 cancellation: "never mid-write").
    """
    with conn.transaction(), conn.cursor() as cur:
        yield cur


def ping() -> bool:
    """Cheap liveness check used by main.py before entering the consume loop."""
    try:
        with connection() as conn, conn.cursor() as cur:
            cur.execute("SELECT 1 AS ok")
            row = cur.fetchone()
            return bool(row and row.get("ok") == 1)
    except Exception as exc:  # noqa: BLE001 - liveness probe must not raise
        log.error("db_ping_failed", error=str(exc))
        return False


# TODO(db): packages/db now lands the worker_jobs migration (0007_ops.sql), so the queue
# claim/complete/fail path in queue.py resolves. Next: add typed helpers for the proposal-write
# tables (claims, candidate entities, dossier drafts, file_manifest/assets/code_blocks). Those
# writes MUST land in *_proposed / patches staging only — canonical promotion is a TS-core +
# human-approval path (§6). Do not add canonical INSERTs here.
