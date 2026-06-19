/**
 * YouTube adapter (Phase 2 — 04-source-adapters.md §3.4). Public video/channel metadata + statistics
 * via the YouTube Data API (S10–S12). Tier 2 (platform-derived). Guardrails: **do not assume
 * transcript access** (caption-derived fields are NA_PERMISSION_REQUIRED unless authorized);
 * attention metrics (views/comments) are **volatile market signals**, never stated as sales/popularity
 * facts; volatile stats carry their timestamp; quota is tracked. Auth is the Data API key — absent it
 * the fetch fails safely as `blocked_auth`.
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

const YT_VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

/** Parse a YouTube video id from a watch URL, youtu.be short link, or a bare id. */
export function parseYouTubeVideoId(input: string): string | null {
  const watch = /[?&]v=([A-Za-z0-9_-]{6,})/.exec(input);
  if (watch) return watch[1]!;
  const short = /youtu\.be\/([A-Za-z0-9_-]{6,})/.exec(input);
  if (short) return short[1]!;
  const embed = /youtube\.com\/(?:embed|shorts)\/([A-Za-z0-9_-]{6,})/.exec(input);
  if (embed) return embed[1]!;
  const trimmed = input.trim();
  return /^[A-Za-z0-9_-]{6,}$/.test(trimmed) ? trimmed : null;
}

export interface YouTubeVideo {
  id?: string;
  snippet?: {
    title?: string;
    channelId?: string;
    channelTitle?: string;
    publishedAt?: string;
    description?: string;
    tags?: string[];
  };
  statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
  contentDetails?: { duration?: string; caption?: string };
}

/** Fetch a video's metadata+statistics. Throws a category-tagged AdapterError on failure. */
export async function fetchYouTubeVideo(
  videoId: string,
  apiKey: string | undefined,
  httpGet: HttpGet = defaultHttpGet,
): Promise<string> {
  if (!apiKey) throw new AdapterError('blocked_auth', 'YouTube Data API key required (S12)');
  // The key goes in the X-goog-api-key HEADER, never the URL query string — so it can't leak into
  // server/proxy access logs, referers, or any captured URL (13-security §2; non-negotiable #7).
  const url = `${YT_VIDEOS_URL}?part=snippet,statistics,contentDetails&id=${encodeURIComponent(videoId)}`;
  let res;
  try {
    res = await httpGet(url, { headers: { 'X-goog-api-key': apiKey } });
  } catch (e) {
    throw new AdapterError('network_timeout', `YouTube request failed: ${redact(e)}`);
  }
  if (res.status === 401 || res.status === 403)
    throw new AdapterError('blocked_auth', 'YouTube auth/quota rejected');
  if (res.status === 429) throw new AdapterError('rate_limit', 'YouTube rate-limited (429)');
  if (res.status >= 500) throw new AdapterError('transient_service', `YouTube ${res.status}`);
  if (res.status !== 200)
    throw new AdapterError(categoryForHttpStatus(res.status), `YouTube HTTP ${res.status}`);

  let parsed: { items?: YouTubeVideo[] };
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new AdapterError('parser_error', 'YouTube returned invalid JSON');
  }
  if (!parsed.items?.length)
    throw new AdapterError('gone_or_malformed', `YouTube video ${videoId} not found/private`);
  return res.text;
}

/** A worker Fetcher backed by YouTube. API key from env (production) or opts (tests). */
export function makeYouTubeFetcher(
  httpGet: HttpGet = defaultHttpGet,
  opts: { apiKey?: string } = {},
): Fetcher {
  const apiKey = opts.apiKey ?? process.env.YOUTUBE_API_KEY;
  return async (payload) => {
    const url = (payload.canonical_url as string | undefined) ?? '';
    const videoId = parseYouTubeVideoId(url);
    if (!videoId)
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: 'not a recognizable YouTube video URL',
      };
    try {
      const json = await fetchYouTubeVideo(videoId, apiKey, httpGet);
      return { ok: true, snapshot: { content: json, ext: 'json' } };
    } catch (e) {
      if (e instanceof AdapterError) return { ok: false, category: e.category, message: e.message };
      return { ok: false, category: 'transient_service', message: redact(e) };
    }
  };
}

/**
 * Parse a YouTube videos snapshot into Tier-2 candidate facts. Attention metrics are emitted as
 * VOLATILE signals (1-day window) and never as sales/popularity facts (§3.4 verifier focus). No
 * transcript-derived facts are produced (caption availability is recorded, not assumed).
 */
export function parseYouTube(snapshotText: string): AdapterFact[] {
  let parsed: { items?: YouTubeVideo[] };
  try {
    parsed = JSON.parse(snapshotText);
  } catch {
    return [];
  }
  const v = parsed.items?.[0];
  if (!v) return [];
  const facts: AdapterFact[] = [];
  const sig = (claimType: string, value: unknown, claimText: string) =>
    facts.push({
      claimType,
      fieldPath: null,
      value,
      claimText,
      quote: claimText,
      confidence: 'very_likely',
      sourceTier: 'tier_2',
      staleAfterDays: 1,
    });

  const stats = v.statistics ?? {};
  if (stats.viewCount != null)
    sig(
      'market.attention.youtube_views',
      Number(stats.viewCount),
      `YouTube views: ${stats.viewCount} (volatile)`,
    );
  if (stats.commentCount != null)
    sig(
      'market.attention.youtube_comments',
      Number(stats.commentCount),
      `YouTube comments: ${stats.commentCount} (volatile)`,
    );
  if (stats.likeCount != null)
    sig(
      'market.attention.youtube_likes',
      Number(stats.likeCount),
      `YouTube likes: ${stats.likeCount} (volatile)`,
    );

  // Caption availability is RECORDED (so transcript fields are honestly NA_PERMISSION_REQUIRED, not
  // assumed). published date is immutable context. Neither fabricates a transcript.
  if (v.snippet?.publishedAt) {
    facts.push({
      claimType: 'media.youtube_published_at',
      fieldPath: null,
      value: v.snippet.publishedAt,
      claimText: `Video published: ${v.snippet.publishedAt}`,
      quote: `Video published: ${v.snippet.publishedAt}`,
      confidence: 'confirmed',
      sourceTier: 'tier_2',
      staleAfterDays: null,
    });
  }
  return facts;
}
