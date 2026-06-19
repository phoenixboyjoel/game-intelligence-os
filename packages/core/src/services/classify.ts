/**
 * Deterministic intake classification (Phase 0 — NO LLM). The intake_classify worker uses this to
 * resolve a source's platform, the adapter that will fetch it, and a conservative source tier from
 * the canonical URL + source type (05-agent-system Intake Classifier; §2 source tiers).
 *
 * This is intentionally rule-based: Phase 0 forbids LLM calls (the spec's "ledger first"), and
 * platform routing from a URL host is a fact, not an inference. The LLM-backed Intake Classifier
 * (richer policy-risk / entity hints) arrives in P1 behind the provider adapter.
 */

export interface Classification {
  /** Coarse platform label stored on source_items.platform. */
  platform: string | null;
  /** The adapter that would fetch this source (null = nothing to fetch: note/local). */
  adapter: string | null;
  /** Conservative source-tier guess (source_items.source_tier ∈ source_tier enum). */
  sourceTier: string | null;
}

export function classifyPlatform(input: {
  canonicalUrl?: string | null;
  sourceType?: string;
}): Classification {
  const type = input.sourceType ?? '';
  if (type === 'note') return { platform: 'note', adapter: null, sourceTier: 'tier_0' };
  if (type === 'local_project' || type === 'local_path') {
    return { platform: 'local', adapter: null, sourceTier: 'tier_0' };
  }

  const url = (input.canonicalUrl ?? '').toLowerCase();
  if (/(?:store\.steampowered\.com|steamcommunity\.com)/.test(url)) {
    return { platform: 'steam', adapter: 'steam_store', sourceTier: 'tier_1' };
  }
  if (/itch\.io/.test(url)) return { platform: 'itch', adapter: 'itch_io', sourceTier: 'tier_1' };
  if (/(?:youtube\.com|youtu\.be)/.test(url)) {
    return { platform: 'youtube', adapter: 'youtube', sourceTier: 'tier_2' };
  }
  if (/(?:^|\/\/)(?:[a-z0-9.-]*\.)?(?:x|twitter)\.com/.test(url)) {
    return { platform: 'x', adapter: 'x_twitter', sourceTier: 'tier_2' };
  }
  if (/roblox\.com/.test(url))
    return { platform: 'roblox', adapter: 'roblox', sourceTier: 'tier_1' };
  if (url) return { platform: 'web', adapter: 'web_article', sourceTier: 'tier_3' };
  return { platform: null, adapter: null, sourceTier: null };
}
