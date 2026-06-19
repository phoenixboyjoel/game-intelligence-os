"""`web_article` adapter — generic web / article (docs/plan/04-source-adapters.md §3.13, S41/S42).

HTML fetch, safe page snapshot, article-body extraction (Readability), metadata, screenshot
(Playwright), outbound links. Policy: **no paywall bypass**; Readability/Playwright only when
robots/terms permit; snapshot only what was accessible — never fabricate body text for a blocked
page (-> blocked_policy / NA_BLOCKED_BY_TERMS).

> Honest stub: no real fetch yet. Returns a well-formed §20.1 result with TODO markers. When the
> robots/terms gate would block, it sets blocked_policy rather than inventing text.
"""

from __future__ import annotations

from .base import Adapter, AdapterContext, FetchStatus, policy_note


class WebArticleAdapter(Adapter):
    name = "web_article"
    version = "0.1.0"

    def gate_terms_robots(self, ctx: AdapterContext, result: dict) -> None:
        # TODO(policy): consult the per-domain policy table (Admin Settings) + robots.txt before any
        # Playwright/Readability run (§4 gate 4; open question #7 in the adapters doc). When the
        # domain disallows automated collection, raise PolicyBlock(blocked_policy, ...) here so the
        # base run() converts it to blocked_policy + NA_BLOCKED_BY_TERMS.
        result["policy_notes"].append(
            policy_note("terms_robots", "allow", "per-domain policy table not yet wired (stub)")
        )

    def _fetch(self, ctx: AdapterContext, result: dict) -> None:
        # TODO(fetch): httpx GET (official, polite UA) -> raw HTML to object store (raw_payload_uri).
        # TODO(snapshot): Playwright render -> snapshot_uri (only if policy allows; optional dep).
        # TODO(extract): Mozilla Readability port / readability-lxml -> extracted_text + metadata.
        # TODO(links): collect outbound links into claims_observed / external_ids.
        # Tier is publisher-dependent (§3.13): official site=Tier 1, press=Tier 3, forum/wiki=Tier 4.
        result["canonical_url"] = ctx.canonical_url
        result["fetch_status"] = str(FetchStatus.FETCHED)
        result["policy_notes"].append(
            policy_note("fetch", "stub", "web_article fetch not implemented; no body fabricated")
        )
        # No extracted_text invented: a stub must not pretend it read the page.
        result["extracted_text"] = None
