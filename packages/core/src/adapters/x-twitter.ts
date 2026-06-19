/**
 * X / Twitter adapter (Phase 2 — 04-source-adapters.md §3.5). Posts/users/public metrics via the X
 * API per access tier (S13–S16). Tier 2 (platform-derived). Guardrails: engagement is a **volatile
 * signal** (1-day window), never extrapolated to reach/sales; 429 → jittered backoff (the queue lane
 * handles retry); deleted/protected/private posts fail safely (→ blocked_policy) and the source keeps
 * a **manual-note path**; display/retention rules are recorded in policy_notes. Auth is the bearer
 * token — absent it the fetch fails as `blocked_auth`.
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

const X_TWEETS_URL = 'https://api.twitter.com/2/tweets';

/** Parse a post (tweet) id from an x.com/twitter.com status URL or a bare id. */
export function parseTweetId(input: string): string | null {
  const m = /(?:x|twitter)\.com\/[^/]+\/status\/(\d+)/.exec(input);
  if (m) return m[1]!;
  const trimmed = input.trim();
  return /^\d{5,}$/.test(trimmed) ? trimmed : null;
}

export interface XTweet {
  id?: string;
  author_id?: string;
  created_at?: string;
  text?: string;
  public_metrics?: {
    retweet_count?: number;
    reply_count?: number;
    like_count?: number;
    quote_count?: number;
    impression_count?: number;
  };
}

/** Fetch a single tweet with public metrics. Throws a category-tagged AdapterError on failure. */
export async function fetchTweet(
  tweetId: string,
  bearerToken: string | undefined,
  httpGet: HttpGet = defaultHttpGet,
): Promise<string> {
  if (!bearerToken) throw new AdapterError('blocked_auth', 'X API bearer token required (S15/S16)');
  const url = `${X_TWEETS_URL}/${encodeURIComponent(tweetId)}?tweet.fields=created_at,public_metrics,author_id,text`;
  let res;
  try {
    res = await httpGet(url, { headers: { Authorization: `Bearer ${bearerToken}` } });
  } catch (e) {
    throw new AdapterError('network_timeout', `X request failed: ${redact(e)}`);
  }
  if (res.status === 401) throw new AdapterError('blocked_auth', 'X auth rejected (token/tier)');
  if (res.status === 403)
    throw new AdapterError('blocked_policy', 'X post protected/forbidden (use manual note)');
  if (res.status === 429) throw new AdapterError('rate_limit', 'X rate-limited (429 → backoff)');
  if (res.status >= 500) throw new AdapterError('transient_service', `X ${res.status}`);
  if (res.status === 404) throw new AdapterError('gone_or_malformed', 'X post deleted/unavailable');
  if (res.status !== 200)
    throw new AdapterError(categoryForHttpStatus(res.status), `X HTTP ${res.status}`);

  let parsed: { data?: XTweet; errors?: unknown[] };
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new AdapterError('parser_error', 'X returned invalid JSON');
  }
  if (!parsed.data)
    throw new AdapterError('gone_or_malformed', 'X post not accessible (protected/deleted)');
  return res.text;
}

/** A worker Fetcher backed by X. Bearer token from env (production) or opts (tests). */
export function makeXTwitterFetcher(
  httpGet: HttpGet = defaultHttpGet,
  opts: { bearerToken?: string } = {},
): Fetcher {
  const bearerToken = opts.bearerToken ?? process.env.X_BEARER_TOKEN;
  return async (payload) => {
    const url = (payload.canonical_url as string | undefined) ?? '';
    const tweetId = parseTweetId(url);
    if (!tweetId)
      return { ok: false, category: 'gone_or_malformed', message: 'not a recognizable X post URL' };
    try {
      const json = await fetchTweet(tweetId, bearerToken, httpGet);
      return { ok: true, snapshot: { content: json, ext: 'json' } };
    } catch (e) {
      if (e instanceof AdapterError) return { ok: false, category: e.category, message: e.message };
      return { ok: false, category: 'transient_service', message: redact(e) };
    }
  };
}

/**
 * Parse an X tweet snapshot into Tier-2 candidate facts. Engagement is emitted as VOLATILE signals
 * (1-day window) and labeled volatile; never extrapolated to reach/sales (§3.5 verifier focus).
 */
export function parseXTwitter(snapshotText: string): AdapterFact[] {
  let parsed: { data?: XTweet };
  try {
    parsed = JSON.parse(snapshotText);
  } catch {
    return [];
  }
  const t = parsed.data;
  if (!t) return [];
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

  const m = t.public_metrics ?? {};
  if (m.like_count != null)
    sig('market.attention.x_likes', m.like_count, `X likes: ${m.like_count} (volatile)`);
  if (m.retweet_count != null)
    sig('market.attention.x_reposts', m.retweet_count, `X reposts: ${m.retweet_count} (volatile)`);
  if (m.reply_count != null)
    sig('market.attention.x_replies', m.reply_count, `X replies: ${m.reply_count} (volatile)`);
  if (m.impression_count != null)
    sig(
      'market.attention.x_impressions',
      m.impression_count,
      `X impressions: ${m.impression_count} (volatile)`,
    );
  if (t.created_at) {
    facts.push({
      claimType: 'media.x_posted_at',
      fieldPath: null,
      value: t.created_at,
      claimText: `Post created: ${t.created_at}`,
      quote: `Post created: ${t.created_at}`,
      confidence: 'confirmed',
      sourceTier: 'tier_2',
      staleAfterDays: null,
    });
  }
  return facts;
}
