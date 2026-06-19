"""Pytest fixtures for the worker fleet.

Schema-validation tests need no database — but importing the package resolves Settings (which require
DATABASE_URL). Set a dummy URL so imports succeed; no connection is ever made here. Real queue tests
(claim/complete against worker_jobs) require an actual Postgres and are out of scope for this unit
suite (D-009: the fleet runs against a server, not the embedded PGlite).
"""

import os

os.environ.setdefault("DATABASE_URL", "postgres://gios:gios@localhost:5432/gios")
