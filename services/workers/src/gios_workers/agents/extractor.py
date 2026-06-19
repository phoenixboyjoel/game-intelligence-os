"""Extractor agent (docs/plan/05-agent-system.md §5.2).

Mission: convert fetched payloads into metadata, text, candidate entities, candidate claims, visual
observations. Guardrail: **observations and inferences must be separated**. Consumes the §20.1
adapter result (already fetched); makes NO new fetches and NO web search.

Eval criteria honored in the stub's structure:
  - §19.1 Screenshot capture: never identify private people; focus on interface/art/mechanics/text.
  - §21.1 Transcript unavailable: transcript-derived fields -> NA_PERMISSION_REQUIRED.
  - observations vs inferences live in distinct `kind` buckets.
"""

from __future__ import annotations

from typing import Any

from .base import Agent, AgentInputEnvelope


class ExtractorAgent(Agent[dict[str, Any], dict[str, Any]]):
    role = "extractor"
    # TODO(shared): set output_contract once an `extractor-output` schema exists in @gios/shared.

    def _analyze(
        self, env: AgentInputEnvelope[dict[str, Any]], sources: list[dict[str, Any]]
    ) -> dict[str, Any]:
        # TODO(extract): deterministic parsers (Unstructured for docs/OCR; HTML/Readability); vision
        # via the provider adapter for screenshots. Work only on already-fetched payloads (the
        # adapter result), never new fetches. Separate observations from inferences (guardrail).
        adapter_result = env.input.get("adapter_result", {}) if isinstance(env.input, dict) else {}
        return {
            "extracted_text": adapter_result.get("extracted_text"),  # may be None — not fabricated
            "media": adapter_result.get("media", []),
            "external_ids": adapter_result.get("external_ids", {}),
        }

    def _emit(
        self, env: AgentInputEnvelope[dict[str, Any]], analysis: dict[str, Any]
    ) -> dict[str, Any]:
        # §5.2 output shape. Candidates only — never canon.
        return {
            "extracted_artifacts": {
                "text": analysis.get("extracted_text"),
                "metadata": {},
                "media_refs": analysis.get("media", []),
            },
            "candidate_entities": [],  # TODO: NER over text; kind in {game,studio,person,mechanic,engine}
            "candidate_claims": [],  # TODO: each {claim_type, kind: observation|inference, na_reason}
            "visual_observations": [],  # TODO: from vision; kind observation|inference; no private people
        }
