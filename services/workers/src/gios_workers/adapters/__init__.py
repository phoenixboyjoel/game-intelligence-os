"""Source adapters — the first trust boundary after the inbox (docs/plan/04-source-adapters.md).

Every adapter emits the canonical §20.1 adapter-result shape (see adapters/base.py) and runs the
policy-as-code gate sequence (§4) before fetching. Adapters fail safely and visibly: they always
return a valid result with a `fetch_status`, never crash the pipeline, and convert missing access
into NA-with-reason, never fabricated data.
"""

from __future__ import annotations

from .base import Adapter, AdapterContext, FetchStatus, new_adapter_result

__all__ = ["Adapter", "AdapterContext", "FetchStatus", "new_adapter_result"]
