/**
 * IGDB adapter (Phase 2 — 04-source-adapters.md §3.8). Structured game metadata used as an
 * ENTITY-RESOLUTION AID, not sole truth (§3.8 guardrail: "cross-check against official store pages").
 * Tier 2 (platform-derived). Auth is via Twitch (Client-ID + bearer token, S22) — absent credentials
 * the fetch fails safely as `blocked_auth` → NA_PERMISSION_REQUIRED, never fabricated data.
 *
 * IGDB has no public store URL, so it is reached by the Source Expansion agent (§3.6 of this phase),
 * which sets the fetch payload's `canonical_url` to the convention `igdb://game?name=<title>` (search)
 * or `igdb://game?id=<igdb_id>`. The fetcher parses that, queries the IGDB REST API (APICalypse), and
 * stores the JSON snapshot; parseIgdb() turns it into Tier-2 candidate facts.
 */
import type { Fetcher } from '../queue/worker.js';
import {
  AdapterError,
  categoryForHttpStatus,
  computeStaleAfter as _computeStaleAfter,
  defaultHttpGet,
  redact,
  type AdapterFact,
  type HttpGet,
} from './adapter-base.js';

const IGDB_GAMES_URL = 'https://api.igdb.com/v4/games';

export interface IgdbCredentials {
  clientId?: string | undefined;
  accessToken?: string | undefined;
}

/** Parse the `igdb://game?...` expansion convention into a search name or an igdb id. */
export function parseIgdbQuery(canonicalUrl: string): { name?: string; id?: string } | null {
  const m = /^igdb:\/\/game\?(.+)$/.exec(canonicalUrl.trim());
  if (!m) return null;
  const params = new URLSearchParams(m[1]);
  const name = params.get('name') ?? undefined;
  const id = params.get('id') ?? undefined;
  if (!name && !id) return null;
  return { ...(name ? { name } : {}), ...(id ? { id } : {}) };
}

/** The subset of an IGDB `games` record the parser reads (expanded fields). */
export interface IgdbGame {
  id?: number;
  name?: string;
  first_release_date?: number; // unix seconds
  genres?: Array<{ name?: string }>;
  themes?: Array<{ name?: string }>;
  platforms?: Array<{ name?: string }>;
  involved_companies?: Array<{
    company?: { name?: string };
    developer?: boolean;
    publisher?: boolean;
  }>;
  url?: string;
}

/**
 * Fetch one IGDB game record (the best match). Throws a category-tagged AdapterError on failure.
 * The APICalypse body requests the expanded fields parseIgdb() consumes.
 */
export async function fetchIgdbGame(
  query: { name?: string; id?: string },
  creds: IgdbCredentials,
  httpGet: HttpGet = defaultHttpGet,
): Promise<string> {
  if (!creds.clientId || !creds.accessToken) {
    throw new AdapterError('blocked_auth', 'IGDB requires a Twitch Client-ID + access token (S22)');
  }
  const fields =
    'fields name,first_release_date,url,genres.name,themes.name,platforms.name,' +
    'involved_companies.company.name,involved_companies.developer,involved_companies.publisher;';
  // Sanitize the search term to a safe APICalypse string literal: drop quotes/semicolons/backslashes/
  // newlines/braces (any of which could break or inject into the query body), and cap the length.
  const safeName = (query.name ?? '')
    .replace(/["';\\{}\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const where = query.id ? `where id = ${Number(query.id)};` : `search "${safeName}";`;
  const body = `${fields} ${where} limit 1;`;

  let res;
  try {
    res = await postIgdb(IGDB_GAMES_URL, body, creds, httpGet);
  } catch (e) {
    if (e instanceof AdapterError) throw e;
    throw new AdapterError('network_timeout', `IGDB request failed: ${redact(e)}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new AdapterError('blocked_auth', 'IGDB auth rejected (check Twitch token scope)');
  }
  if (res.status === 429) throw new AdapterError('rate_limit', 'IGDB rate-limited (429)');
  if (res.status >= 500) throw new AdapterError('transient_service', `IGDB ${res.status}`);
  if (res.status !== 200)
    throw new AdapterError(categoryForHttpStatus(res.status), `IGDB HTTP ${res.status}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new AdapterError('parser_error', 'IGDB returned invalid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new AdapterError('gone_or_malformed', 'IGDB returned no matching game');
  }
  return res.text;
}

/** POST to IGDB with the auth headers. Separated so the HttpGet seam stays GET-shaped for tests. */
async function postIgdb(
  url: string,
  body: string,
  creds: IgdbCredentials,
  httpGet: HttpGet,
): Promise<{ status: number; text: string }> {
  // The injectable HttpGet is used in tests (fixtures); production uses fetch with POST.
  // We encode the body into the URL fragment for the fixture seam so tests can match on it.
  if (httpGet !== defaultHttpGet) {
    return httpGet(`${url}#${encodeURIComponent(body)}`, {
      headers: {
        'Client-ID': creds.clientId ?? '',
        Authorization: `Bearer ${creds.accessToken ?? ''}`,
      },
    });
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Client-ID': creds.clientId ?? '',
      Authorization: `Bearer ${creds.accessToken ?? ''}`,
      Accept: 'application/json',
      'Content-Type': 'text/plain',
    },
    body,
  });
  return { status: r.status, text: await r.text() };
}

/** A worker Fetcher backed by IGDB. Credentials come from env (production) or opts (tests). */
export function makeIgdbFetcher(
  httpGet: HttpGet = defaultHttpGet,
  opts: IgdbCredentials = {},
): Fetcher {
  const creds: IgdbCredentials = {
    clientId: opts.clientId ?? process.env.IGDB_CLIENT_ID,
    accessToken: opts.accessToken ?? process.env.IGDB_ACCESS_TOKEN,
  };
  return async (payload) => {
    const url = (payload.canonical_url as string | undefined) ?? '';
    const query = parseIgdbQuery(url);
    if (!query) {
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: 'not a recognizable igdb:// query',
      };
    }
    try {
      const json = await fetchIgdbGame(query, creds, httpGet);
      return { ok: true, snapshot: { content: json, ext: 'json' } };
    } catch (e) {
      if (e instanceof AdapterError) return { ok: false, category: e.category, message: e.message };
      return { ok: false, category: 'transient_service', message: redact(e) };
    }
  };
}

/**
 * Parse an IGDB games-array snapshot into Tier-2 candidate facts. IGDB facts are 'very_likely' at
 * best (platform-derived, cross-check needed — §3.8 verifier focus), never 'confirmed'.
 */
export function parseIgdb(snapshotText: string): AdapterFact[] {
  let arr: IgdbGame[];
  try {
    const parsed = JSON.parse(snapshotText);
    arr = Array.isArray(parsed) ? (parsed as IgdbGame[]) : [];
  } catch {
    return [];
  }
  const game = arr[0];
  if (!game) return [];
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
      confidence: 'very_likely',
      sourceTier: 'tier_2',
      staleAfterDays,
    });

  if (game.name) push('identity.title', 'identity.title', game.name, `IGDB title: ${game.name}`);

  const developers = (game.involved_companies ?? [])
    .filter((c) => c.developer && c.company?.name)
    .map((c) => c.company!.name!);
  if (developers.length) {
    push(
      'identity.developer',
      'identity.developer',
      developers,
      `IGDB developer(s): ${developers.join(', ')}`,
    );
  }
  const publishers = (game.involved_companies ?? [])
    .filter((c) => c.publisher && c.company?.name)
    .map((c) => c.company!.name!);
  if (publishers.length) {
    push(
      'identity.publisher',
      'identity.publisher',
      publishers,
      `IGDB publisher(s): ${publishers.join(', ')}`,
    );
  }
  if (typeof game.first_release_date === 'number') {
    const iso = new Date(game.first_release_date * 1000).toISOString().slice(0, 10);
    // release-date-before-launch volatility window; after-launch never expires (handled by composer freshness).
    push(
      'identity.release_date',
      'identity.release_date',
      iso,
      `IGDB first release date: ${iso}`,
      30,
    );
  }
  const platforms = (game.platforms ?? []).map((p) => p.name).filter(Boolean) as string[];
  if (platforms.length) {
    push(
      'identity.platforms',
      'identity.platforms',
      platforms,
      `IGDB platforms: ${platforms.join(', ')}`,
    );
  }
  const genres = (game.genres ?? []).map((g) => g.name).filter(Boolean) as string[];
  if (genres[0]) {
    push(
      'classification.primary_genre',
      'classification.primary_genre',
      genres[0],
      `IGDB primary genre: ${genres[0]}`,
      30,
    );
  }
  const tags = [...genres, ...((game.themes ?? []).map((t) => t.name).filter(Boolean) as string[])];
  if (tags.length) {
    push(
      'classification.tags',
      'classification.tags',
      tags,
      `IGDB genres/themes: ${tags.join(', ')}`,
      30,
    );
  }
  return facts;
}

/** Re-export for callers that compute stale_after directly. */
export const computeStaleAfter = _computeStaleAfter;
