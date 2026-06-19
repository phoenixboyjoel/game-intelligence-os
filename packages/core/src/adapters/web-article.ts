/**
 * Generic web/article adapter (Phase 2 — 04-source-adapters.md §3.13). HTML fetch + deterministic
 * extraction (JSON-LD + OpenGraph + <title>) — NO LLM at the adapter layer. Tier depends on the
 * publisher (§2 / §3.13): official site/press kit = Tier 1, games press/interviews = Tier 3,
 * forums/wikis/comments = Tier 4. Guardrails: NO paywall bypass; snapshot only what was accessible;
 * a robots/terms block → `blocked_policy` (NA_BLOCKED_BY_TERMS), never fabricated body text.
 */
import type { Fetcher } from '../queue/worker.js';
import {
  AdapterError,
  categoryForHttpStatus,
  defaultHttpGet,
  redact,
  type AdapterFact,
  type HttpGet,
} from './adapter-base.js';
import type { DbSourceTier } from '@gios/shared';

/** Host heuristic for the §2 tier: community pages are weaker for fact than reputable press. */
export function webArticleTier(canonicalUrl: string): DbSourceTier {
  const host = safeHost(canonicalUrl);
  // First-party indie storefronts (itch.io / GameJolt) are the DEVELOPER'S OWN store page — a §2
  // Tier-1 PRIMARY source, exactly like a Steam store page (04-source-adapters §itch.io). Without
  // this they fell through to the tier_3 default, capping confidence on legitimately primary indie
  // facts (and disagreeing with classify.ts, which already tiers itch.io tier_1).
  if (/(?:itch\.io|gamejolt\.com)/.test(host)) return 'tier_1';
  if (/(?:reddit\.com|fandom\.com|\.wiki|wikipedia\.org|forum|gamefaqs)/.test(host))
    return 'tier_4';
  return 'tier_3';
}

function safeHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

/** Crude paywall/robots-block detection on a fetched body (fail-closed, never bypass — §3.13). */
function looksBlocked(html: string): boolean {
  return /(?:this content is for subscribers|subscribe to (?:read|continue)|paywall|metered-content|noindex,\s*nofollow)/i.test(
    html.slice(0, 4000),
  );
}

/** Fetch an article's HTML. Throws a category-tagged AdapterError on failure (incl. policy blocks). */
export async function fetchWebArticle(
  url: string,
  httpGet: HttpGet = defaultHttpGet,
): Promise<string> {
  let res;
  try {
    res = await httpGet(url, { headers: { accept: 'text/html,application/xhtml+xml' } });
  } catch (e) {
    throw new AdapterError('network_timeout', `web fetch failed: ${redact(e)}`);
  }
  if (res.status === 401 || res.status === 402 || res.status === 403) {
    // Auth/paywall wall — do not attempt to bypass (§3.13). Treat as a policy block.
    throw new AdapterError(
      'blocked_policy',
      `web page not accessible (HTTP ${res.status}); no bypass`,
    );
  }
  if (res.status === 429) throw new AdapterError('rate_limit', 'web page rate-limited (429)');
  if (res.status >= 500) throw new AdapterError('transient_service', `web ${res.status}`);
  if (res.status !== 200)
    throw new AdapterError(categoryForHttpStatus(res.status), `web HTTP ${res.status}`);
  if (looksBlocked(res.text)) {
    throw new AdapterError(
      'blocked_policy',
      'page is paywalled/noindex; captured nothing (no bypass)',
    );
  }
  return res.text;
}

/** A worker Fetcher backed by the generic web adapter. */
export function makeWebArticleFetcher(httpGet: HttpGet = defaultHttpGet): Fetcher {
  return async (payload) => {
    const url = (payload.canonical_url as string | undefined) ?? '';
    if (!url)
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: 'no canonical_url for web fetch',
      };
    try {
      const html = await fetchWebArticle(url, httpGet);
      return { ok: true, snapshot: { content: html, ext: 'html' } };
    } catch (e) {
      if (e instanceof AdapterError) return { ok: false, category: e.category, message: e.message };
      return { ok: false, category: 'transient_service', message: redact(e) };
    }
  };
}

interface JsonLd {
  '@type'?: string | string[];
  name?: string;
  datePublished?: string;
  genre?: string | string[];
  author?: { name?: string } | string;
  description?: string;
  publisher?: { name?: string } | string;
}

function collectJsonLd(html: string): JsonLd[] {
  const out: JsonLd[] = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const parsed = JSON.parse(m[1]!.trim());
      if (Array.isArray(parsed)) out.push(...(parsed as JsonLd[]));
      else if (parsed && typeof parsed === 'object') out.push(parsed as JsonLd);
    } catch {
      /* skip malformed JSON-LD block */
    }
  }
  return out;
}

function metaContent(html: string, key: string): string | null {
  // Capture the content with a BACKREFERENCE to the opening quote (\\2), so an apostrophe inside a
  // double-quoted value — e.g. content="Baldur's Gate" — is preserved instead of truncating at the
  // first quote (review MED). Then HTML-unescape the result (&amp; &#39; etc.).
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]+content=(["'])([\\s\\S]*?)\\1`,
    'i',
  );
  const raw = re.exec(html)?.[2];
  return raw != null ? unescapeHtml(raw).trim() : null;
}

/** Decode the small set of HTML entities that appear in meta/title attributes. */
function unescapeHtml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;|&#x0*27;/gi, "'")
    .replace(/&#(\d+);/g, (m: string, d: string) => codePoint(Number(d), m))
    .replace(/&#x([0-9a-f]+);/gi, (m: string, h: string) => codePoint(parseInt(h, 16), m));
}

/** Safe fromCodePoint: an out-of-range/garbage entity (e.g. &#999999999999;) returns the literal
 *  entity unchanged instead of throwing RangeError and aborting the whole page's extraction (review). */
function codePoint(n: number, original: string): string {
  if (!Number.isInteger(n) || n < 0 || n > 0x10ffff) return original;
  try {
    return String.fromCodePoint(n);
  } catch {
    return original;
  }
}

function typeIncludes(t: JsonLd['@type'], wanted: string): boolean {
  if (!t) return false;
  return Array.isArray(t) ? t.includes(wanted) : t === wanted;
}

/**
 * Parse article HTML into candidate facts. We only emit facts we can read structurally (JSON-LD /
 * OpenGraph), never inferred body claims — interpretation is the Composer's job (§2.4 #6).
 */
export function parseWebArticle(snapshotText: string, canonicalUrl = ''): AdapterFact[] {
  const tier = webArticleTier(canonicalUrl);
  const facts: AdapterFact[] = [];
  const push = (
    claimType: string,
    fieldPath: string,
    value: unknown,
    claimText: string,
    staleAfterDays: number | null = null,
  ) =>
    facts.push({
      claimType,
      fieldPath,
      value,
      claimText,
      quote: claimText,
      confidence: 'likely',
      sourceTier: tier,
      staleAfterDays,
    });

  const lds = collectJsonLd(snapshotText);
  const game = lds.find(
    (l) => typeIncludes(l['@type'], 'VideoGame') || typeIncludes(l['@type'], 'Game'),
  );

  // Title: prefer a VideoGame JSON-LD name, else OpenGraph title, else <title>.
  const title =
    game?.name ??
    metaContent(snapshotText, 'og:title') ??
    /<title[^>]*>([^<]+)<\/title>/i.exec(snapshotText)?.[1]?.trim() ??
    null;
  if (title) push('identity.title', 'identity.title', title, `Article/page title: ${title}`);

  // Structured game facts only when the page declares a VideoGame/Game.
  if (game) {
    if (game.datePublished) {
      push(
        'identity.release_date',
        'identity.release_date',
        game.datePublished,
        `Release date (JSON-LD): ${game.datePublished}`,
        30,
      );
    }
    const genres = Array.isArray(game.genre) ? game.genre : game.genre ? [game.genre] : [];
    if (genres[0]) {
      push(
        'classification.primary_genre',
        'classification.primary_genre',
        genres[0],
        `Genre (JSON-LD): ${genres[0]}`,
        30,
      );
    }
    if (genres.length)
      push(
        'classification.tags',
        'classification.tags',
        genres,
        `Genres (JSON-LD): ${genres.join(', ')}`,
        30,
      );
    const dev = typeof game.publisher === 'object' ? game.publisher?.name : game.publisher;
    if (dev) push('identity.publisher', 'identity.publisher', [dev], `Publisher (JSON-LD): ${dev}`);
  }

  // One-line description from OpenGraph (immutable-ish context; tier-appropriate confidence).
  const desc = game?.description ?? metaContent(snapshotText, 'og:description');
  if (desc) push('truth.one_sentence', 'truth.one_sentence', desc, `Page description: ${desc}`);

  return facts;
}
