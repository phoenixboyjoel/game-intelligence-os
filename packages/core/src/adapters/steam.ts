/**
 * Steam adapter (Phase 1, first concrete adapter — decisions-log D-001).
 *
 * Uses Steam's PUBLIC `appdetails` endpoint (no publisher key required), so the fetch path is real
 * and the failure modes map to the queue's error categories (15-job-queue §10.1). Network I/O is
 * injectable (`HttpGet`) so tests run hermetically against a fixture — no live network.
 *
 * Split of concerns (spec §6/§7): this module FETCHES (network) and PARSES Steam JSON into candidate
 * FACTS; the Extractor agent writes those facts into the claim ledger. Public store data is Tier 1
 * (official store) → identity facts may reach `confirmed` (D-003 tier ceiling). Own-app Steamworks
 * analytics (wishlists/UTM) are a SEPARATE authorized path and are NOT touched here (§10/§20).
 */
import type { ErrorCategory } from '../queue/lanes.js';
import type { Fetcher } from '../queue/worker.js';

export type HttpGet = (url: string) => Promise<{ status: number; text: string }>;

const defaultHttpGet: HttpGet = async (url) => {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  return { status: r.status, text: await r.text() };
};

/** A Steam fetch failure carrying the queue routing category (so the worker labels the source). */
export class SteamError extends Error {
  constructor(
    readonly category: ErrorCategory,
    message: string,
  ) {
    super(message);
    this.name = 'SteamError';
  }
}

/** Parse a Steam app id from a store URL, an appdetails URL, or a bare numeric id. */
export function parseSteamAppId(input: string): string | null {
  const fromPath = /\/app\/(\d+)/.exec(input);
  if (fromPath) return fromPath[1]!;
  const fromQuery = /[?&]appids?=(\d+)/.exec(input);
  if (fromQuery) return fromQuery[1]!;
  const trimmed = input.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

export function steamStoreUrl(appId: string): string {
  return `https://store.steampowered.com/app/${appId}/`;
}

/** The subset of the Steam `appdetails` `data` object the extractor reads. */
export interface SteamAppData {
  name?: string;
  steam_appid?: number;
  is_free?: boolean;
  short_description?: string;
  developers?: string[];
  publishers?: string[];
  website?: string | null;
  header_image?: string;
  release_date?: { coming_soon?: boolean; date?: string };
  platforms?: { windows?: boolean; mac?: boolean; linux?: boolean };
  genres?: Array<{ id?: string; description?: string }>;
  categories?: Array<{ id?: number; description?: string }>;
  price_overview?: { currency?: string; final_formatted?: string };
}

export interface SteamFetch {
  appId: string;
  canonicalUrl: string;
  rawJson: string;
  data: SteamAppData;
}

/** Fetch + validate the public appdetails payload. Throws SteamError (category-tagged) on failure. */
export async function fetchSteamAppDetails(
  appId: string,
  httpGet: HttpGet = defaultHttpGet,
): Promise<SteamFetch> {
  const url = `https://store.steampowered.com/api/appdetails?appids=${appId}`;
  let res: { status: number; text: string };
  try {
    res = await httpGet(url);
  } catch (e) {
    throw new SteamError('network_timeout', `Steam request failed: ${redact(e)}`);
  }
  if (res.status === 429) throw new SteamError('rate_limit', 'Steam appdetails rate-limited (429)');
  if (res.status >= 500) throw new SteamError('transient_service', `Steam ${res.status}`);
  if (res.status !== 200) throw new SteamError('gone_or_malformed', `Steam HTTP ${res.status}`);

  let parsed: Record<string, { success?: boolean; data?: SteamAppData }>;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new SteamError('parser_error', 'Steam returned invalid JSON');
  }
  const entry = parsed[appId];
  if (!entry || entry.success !== true || !entry.data) {
    throw new SteamError('gone_or_malformed', `Steam app ${appId} not found or unavailable`);
  }
  return { appId, canonicalUrl: steamStoreUrl(appId), rawJson: res.text, data: entry.data };
}

/** A worker Fetcher backed by Steam. Injected into the worker for steam sources (P1). */
export function makeSteamFetcher(httpGet: HttpGet = defaultHttpGet): Fetcher {
  return async (payload) => {
    const url = (payload.canonical_url as string | undefined) ?? '';
    const appId = parseSteamAppId(url);
    if (!appId) {
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: 'not a recognizable Steam app URL',
      };
    }
    try {
      const { rawJson } = await fetchSteamAppDetails(appId, httpGet);
      return { ok: true, snapshot: { content: rawJson, ext: 'json' } };
    } catch (e) {
      if (e instanceof SteamError) return { ok: false, category: e.category, message: e.message };
      return { ok: false, category: 'transient_service', message: redact(e) };
    }
  };
}

/** A candidate factual claim parsed from Steam data (the Extractor turns these into ledger rows). */
export interface ExtractedFact {
  /** Semantic claim key (claims.claim_type). */
  claimType: string;
  /** Dossier field this fact backs (claims.field_path), e.g. 'identity.developer'. */
  fieldPath: string;
  claimText: string;
  value: unknown;
  /** Tier-1 store facts reach 'confirmed'; softer (description/genre) → 'very_likely'. */
  confidence: 'confirmed' | 'very_likely';
  quote: string;
}

/** Parse Steam `data` into candidate factual claims (Tier 1). Only present fields produce facts. */
export function extractSteamFacts(data: SteamAppData): ExtractedFact[] {
  const facts: ExtractedFact[] = [];
  const push = (
    claimType: string,
    fieldPath: string,
    value: unknown,
    claimText: string,
    confidence: 'confirmed' | 'very_likely' = 'confirmed',
  ) => facts.push({ claimType, fieldPath, value, claimText, confidence, quote: claimText });

  if (data.name) push('identity.title', 'identity.title', data.name, `Title: ${data.name}`);
  if (data.developers?.length) {
    push(
      'identity.developer',
      'identity.developer',
      data.developers,
      `Developer: ${data.developers.join(', ')}`,
    );
  }
  if (data.publishers?.length) {
    push(
      'identity.publisher',
      'identity.publisher',
      data.publishers,
      `Publisher: ${data.publishers.join(', ')}`,
    );
  }
  if (data.release_date && !data.release_date.coming_soon && data.release_date.date) {
    push(
      'identity.release_date',
      'identity.release_date',
      data.release_date.date,
      `Release date: ${data.release_date.date}`,
    );
  }
  if (data.platforms) {
    const plats = Object.entries(data.platforms)
      .filter(([, on]) => on)
      .map(([k]) => k);
    if (plats.length)
      push('identity.platforms', 'identity.platforms', plats, `Platforms: ${plats.join(', ')}`);
  }
  push(
    'identity.store_links',
    'identity.store_links',
    data.steam_appid ? steamStoreUrl(String(data.steam_appid)) : null,
    `Steam store page`,
  );
  if (data.genres?.length) {
    const genres = data.genres.map((g) => g.description).filter(Boolean);
    if (genres[0])
      push(
        'classification.primary_genre',
        'classification.primary_genre',
        genres[0],
        `Primary genre: ${genres[0]}`,
        'very_likely',
      );
    if (genres.length)
      push(
        'classification.tags',
        'classification.tags',
        genres,
        `Store genres: ${genres.join(', ')}`,
        'very_likely',
      );
  }
  if (typeof data.is_free === 'boolean') {
    const mon = data.is_free ? 'free' : (data.price_overview?.final_formatted ?? 'premium');
    push('classification.monetization', 'classification.monetization', mon, `Monetization: ${mon}`);
  }
  if (data.short_description) {
    push(
      'truth.one_sentence',
      'truth.one_sentence',
      data.short_description,
      `Store description: ${data.short_description}`,
      'very_likely',
    );
  }
  return facts;
}

function redact(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}
