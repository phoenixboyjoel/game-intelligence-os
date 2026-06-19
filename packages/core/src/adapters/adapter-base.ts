/**
 * Shared adapter foundation (Phase 2). Every concrete source adapter (steam, youtube, x_twitter,
 * igdb, web_article, document_file, …) builds on these types + helpers so the fleet is consistent:
 * one fact shape, one error/category mapping, one freshness computation, one policy-gate vocabulary.
 *
 * Source: 04-source-adapters.md — the §20.1 adapter-result contract, §2.2 fetch_status↔NA mapping,
 * §2.4 universal invariants ("fail safely and visibly", "candidates not canon", freshness on mutable
 * fields), §4 policy-as-code gate sequence, and §5 Appendix-C freshness matrix. The deterministic
 * FETCH+PARSE split mirrors steam.ts: an adapter FETCHES (network, injectable) and PARSES a snapshot
 * into candidate FACTS; the Extractor agent writes those into the claim ledger.
 */
import type { ErrorCategory } from '../queue/lanes.js';
import type { ClaimClass, DbSourceTier, NaReasonCode, ScoredConfidenceLabel } from '@gios/shared';

/* -------------------------------------------------------------------------- */
/* HTTP seam (injectable so adapters test hermetically against fixtures).      */
/* -------------------------------------------------------------------------- */

export interface HttpResponse {
  status: number;
  text: string;
}
export type HttpGet = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<HttpResponse>;

/** Default real HTTP GET. Adapters accept an injected HttpGet so tests never touch the network. */
export const defaultHttpGet: HttpGet = async (url, init) => {
  const r = await fetch(url, { headers: { accept: 'application/json', ...(init?.headers ?? {}) } });
  return { status: r.status, text: await r.text() };
};

/* -------------------------------------------------------------------------- */
/* Errors + status→category mapping (15-job-queue §10.1 routing categories).    */
/* -------------------------------------------------------------------------- */

/** An adapter fetch failure carrying the queue routing category (so the worker labels the source). */
export class AdapterError extends Error {
  constructor(
    readonly category: ErrorCategory,
    message: string,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

/** Map an HTTP status to a queue ErrorCategory, shared across all adapters (04 §2.2). */
export function categoryForHttpStatus(status: number): ErrorCategory {
  if (status === 401 || status === 403) return 'blocked_auth';
  if (status === 429) return 'rate_limit';
  if (status === 404 || status === 410) return 'gone_or_malformed';
  if (status >= 500) return 'transient_service';
  if (status >= 400) return 'gone_or_malformed';
  return 'gone_or_malformed';
}

/** Never surface secrets/PII in an error message (13-security §2). Keep it short + generic. */
export function redact(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/* -------------------------------------------------------------------------- */
/* The candidate fact shape every adapter parser emits.                        */
/* -------------------------------------------------------------------------- */

/**
 * A candidate claim parsed from an adapter snapshot (the Extractor turns these into ledger rows).
 * Generalizes steam.ts's ExtractedFact with an explicit per-fact source tier (YouTube=tier_2, a blog
 * via web_article=tier_3, …) and a freshness window (volatile metrics expire; identity facts don't).
 */
export interface AdapterFact {
  /** Semantic claim key (claims.claim_type), e.g. 'identity.developer'. */
  claimType: string;
  /**
   * Dossier field this fact backs (claims.field_path). Often equals claimType. NULL for ledger-only
   * facts that don't map to a dossier cell (e.g. volatile attention signals → market_signals/P5).
   */
  fieldPath: string | null;
  value: unknown;
  claimText: string;
  /** Exact quote / locator into the snapshot (claim_sources.quote_or_pointer). */
  quote: string;
  /** Scored label (never 'NA' — a fact the adapter HAS is scored; NA is the absence path). */
  confidence: ScoredConfidenceLabel;
  /** §2 taxonomy. Defaults to 'factual'; engagement/attention metrics stay 'factual' but volatile. */
  claimClass?: ClaimClass;
  /** Tier as judged at link time (claim_sources.source_tier), DB casing 'tier_1'… (§2). */
  sourceTier: DbSourceTier;
  /** Appendix-C volatility window in days; null/undefined = immutable (no routine expiry). */
  staleAfterDays?: number | null;
}

/** A parser turns a stored snapshot's text into candidate facts (deterministic; no LLM). */
export type SnapshotParser = (snapshotText: string) => AdapterFact[];

/** Compute an absolute stale_after from a fetch time + an Appendix-C volatility window (days). */
export function computeStaleAfter(fetchedAt: Date, days: number | null | undefined): Date | null {
  if (days == null) return null;
  return new Date(fetchedAt.getTime() + days * 24 * 60 * 60 * 1000);
}

/* -------------------------------------------------------------------------- */
/* Appendix-C freshness windows (days), shared so adapters agree (04 §5).      */
/* -------------------------------------------------------------------------- */

/** Conservative (near-launch) ends of the Appendix-C matrix, in days. null = immutable. */
export const FRESHNESS_DAYS = {
  current_players: 1,
  review_count: 7,
  price: 1,
  tags: 30,
  release_date_before_launch: 7,
  release_date_after_launch: null,
  youtube_stats: 1,
  x_engagement: 1,
  legal_or_api_docs: 30,
  steamworks_players: 1,
  steamworks_wishlists: 7,
  immutable: null,
} as const satisfies Record<string, number | null>;

/* -------------------------------------------------------------------------- */
/* Policy-as-code gate vocabulary (04 §4) — recorded into policy_notes.         */
/* -------------------------------------------------------------------------- */

/** One machine-readable policy decision an adapter made (04 §4 — appended to policy_notes[]). */
export interface PolicyNote {
  gate: string;
  decision: 'pass' | 'block' | 'skip' | 'note';
  reason: string;
}

/**
 * The fetch_status→NA reason-code mapping (04 §2.2). When an adapter cannot collect a field it
 * records the matching NA code on the affected claim rather than inventing a value.
 */
export const CATEGORY_TO_NA_REASON: Partial<Record<ErrorCategory, NaReasonCode>> = {
  blocked_auth: 'NA_PERMISSION_REQUIRED',
  blocked_policy: 'NA_BLOCKED_BY_TERMS',
  rate_limit: 'NA_RATE_LIMITED',
  gone_or_malformed: 'NA_UNKNOWN',
};
