"""Pipeline agents — a controlled workflow, not a swarm (docs/plan/05-agent-system.md §1).

Every agent: named role, input schema, output schema, tool permissions, budget, trace, evals.
Agents read evidence packs and propose structured patches; they never overwrite canonical truth
(agents propose; humans approve). All agents share the uniform 5-step algorithm in agents/base.py.

Provider independence (PR-008): agents emit/consume only the internal JSON schemas in
`@gios/shared`; they never import a provider SDK. Provider calls go through the core adapter layer.
"""

from __future__ import annotations

from .base import Agent, AgentInputEnvelope, AgentResultEnvelope

__all__ = ["Agent", "AgentInputEnvelope", "AgentResultEnvelope"]
