"""Verifier agent — adversarial (docs/plan/05-agent-system.md §5.11; Appendix B schema).

Mission: adversarially check citations, NA, contradictions, stale data, policy risks, and
overconfidence. Guardrail: **prefer unsupported/NA over plausible unsupported text**. The verifier
is rewarded for blocking false confidence and can set `approval_blockers` that hard-stop human
approval (PR-004). It makes NO new external research — it verifies against the existing evidence
pack.

Output is the exact Appendix B Verifier Report Schema. `output_contract = "verifier-report"` so the
emitted report is validated against the shared JSON Schema once @gios/shared has emitted it.
"""

from __future__ import annotations

from typing import Any

from .base import Agent, AgentInputEnvelope


class VerifierAgent(Agent[dict[str, Any], dict[str, Any]]):
    role = "verifier"
    output_contract = "verifier-report"  # Appendix B; validated by schemas.validate

    def _analyze(
        self, env: AgentInputEnvelope[dict[str, Any]], sources: list[dict[str, Any]]
    ) -> dict[str, Any]:
        # TODO(verify): re-read each cited source and confirm it supports the claim. Detect:
        #   unsupported_claim (release date not in evidence), contradiction (Early Access vs Released),
        #   stale_data (past stale_after), policy_risk (omitted policy note), schema_error,
        #   source_mismatch (citation does not support claim). §21.1 fixtures drive the real logic.
        # Adversarial default: when in doubt, prefer mark_na over asserting support (guardrail).
        dossier = env.input.get("dossier_draft", {}) if isinstance(env.input, dict) else {}
        return {"dossier_seen": bool(dossier), "findings": []}

    def _emit(
        self, env: AgentInputEnvelope[dict[str, Any]], analysis: dict[str, Any]
    ) -> dict[str, Any]:
        # Exact Appendix B shape. A stub verifier returns needs_review (never a fabricated
        # "supported" verdict) so nothing passes review on the strength of an unimplemented check.
        return {
            "verdict": "needs_review",
            "summary": "verifier not yet implemented; routed to human review (stub)",
            "findings": list(analysis.get("findings", [])),
            "fields_forced_to_na": [],
            "confidence_changes": [],
            "recommended_additional_sources": [],
            "approval_blockers": [],
        }
