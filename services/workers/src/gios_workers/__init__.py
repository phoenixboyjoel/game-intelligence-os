"""gios-workers — Phoenix Feather Game Intelligence OS Python worker fleet.

A queue-consumer sidecar (see docs/plan/02-architecture.md §7-§8). It executes
fetch / extract / resolve / research / synthesize / verify / index work and writes
*proposals* back to Postgres — never canonical truth (agents propose; humans approve).

Public surface is intentionally small at scaffold stage; submodules are imported on use.
"""

from __future__ import annotations

__all__ = ["__version__"]

# Keep in sync with pyproject.toml [project].version and adapter/agent versions used in traces.
__version__ = "0.1.0"
