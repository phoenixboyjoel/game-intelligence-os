/**
 * @gios/shared — adapter-result.ts
 *
 * The §20.1 "Adapter Output Contract" — the canonical shape EVERY source adapter
 * MUST emit (docs/plan/04-source-adapters.md §2 + §7, reproduced from spec p.34).
 * This is the literal translation of §20.1; fields are NOT added or dropped
 * without a spec change.
 *
 * `entities_observed` and `claims_observed` are candidate drafts only — never
 * resolved/merged (Entity Resolver owns merges) and never canonical (humans
 * approve). They reference the separately-defined source-item / claim schemas;
 * to avoid forking those definitions here they are typed loosely (the spec's
 * §20.1 keeps them as bare arrays), with the canonical shapes available via
 * the `claim` / `sourceItem` schemas from this same package.
 */

import { z } from 'zod';
import { adapterKey, fetchStatus } from './enums.js';

/** §20.1 media[] element: {kind, uri, hash}. */
export const adapterMediaItem = z.object({
  kind: z.enum(['image', 'video', 'thumbnail']),
  uri: z.string(),
  /** Content hash (Rust hasher) for dedup/idempotency (§19.2). */
  hash: z.string(),
});
export type AdapterMediaItem = z.infer<typeof adapterMediaItem>;

/** §20.1 quota_usage: {provider, units, cost_usd_estimate}. Drives §19.2 budgets. */
export const quotaUsage = z.object({
  provider: z.string(),
  units: z.number().int().nonnegative(),
  cost_usd_estimate: z.number().nonnegative(),
});
export type QuotaUsage = z.infer<typeof quotaUsage>;

/**
 * beyond-spec: structured shape for §20.1's open `errors: []` (04-source-adapters.md
 * §2.3). The array itself and the top-level field name are spec; the element
 * shape is an implementation choice so the contract is buildable. `category` is the
 * ADAPTER-FETCH failure reason — a DISTINCT namespace from the queue's §10.1 routing
 * categories. packages/core bridges them explicitly (ADAPTER_ERROR_TO_QUEUE_CATEGORY in
 * queue/lanes.ts) rather than assuming the two sets are equal. `secret_detected` is a
 * terminal block per §15/§23.
 */
export const adapterError = z.object({
  category: z.enum([
    'auth',
    'rate_limit',
    'quota',
    'parse',
    'policy',
    'unavailable',
    'schema',
    'cost_ceiling',
    'secret_detected',
  ]),
  code: z.string(),
  /** MUST be free of secrets/PII (§15). */
  message: z.string(),
  retryable: z.boolean(),
  retry_after_seconds: z.number().int().nonnegative().optional(),
  dead_letter: z.boolean().default(false),
});
export type AdapterError = z.infer<typeof adapterError>;

/**
 * beyond-spec: structured shape for §20.1's open `policy_notes: []`
 * (04-source-adapters.md §4 — the policy-as-code gate sequence). The array and
 * field name are spec; the element shape records each gate decision so the
 * verifier can confirm none were skipped ("did not omit source policy notes").
 */
export const policyNote = z.object({
  /** Which §4 gate produced this note (1..9) or a named gate. */
  gate: z.string(),
  decision: z.enum(['allowed', 'blocked', 'skipped', 'noted']),
  /** Why; what was NOT collected and the reason. No secrets/PII. */
  reason: z.string().optional(),
  /** Scope/credential family used (never the value). */
  scope: z.string().optional(),
});
export type PolicyNote = z.infer<typeof policyNote>;

/**
 * The §20.1 canonical adapter result.
 *
 * Field order and names are reproduced from the §20.1 JSON example verbatim:
 *   adapter_name, adapter_version, source_item_id, fetch_status, fetched_at,
 *   canonical_url, raw_payload_uri, snapshot_uri, extracted_text, media,
 *   external_ids, entities_observed, claims_observed, policy_notes,
 *   quota_usage, errors.
 */
export const adapterResult = z.object({
  /**
   * Stable adapter key (the §6 set). Typed against the canonical adapterKey
   * registry; the §20.1 example uses string values like "steam_store".
   */
  adapter_name: adapterKey,

  /** semver — versioned so prompt/parse regressions are testable (§19.2). */
  adapter_version: z.string(),

  /** FK to source_items.id — the source_item is created BEFORE the adapter runs. */
  source_item_id: z.string().uuid(),

  /** The five terminal/transient states (§20.1). */
  fetch_status: fetchStatus,

  /** ISO-8601 UTC; freshness anchor (= last_checked_at). */
  fetched_at: z.string().datetime({ offset: true }),

  /** Normalized URL after intake canonicalization; null for local/provider adapters. */
  canonical_url: z.string().nullable(),

  /** object-store://… immutable raw payload pointer; never inline the payload. */
  raw_payload_uri: z.string().nullable(),

  /** object-store://… HTML/page snapshot or rendered capture. */
  snapshot_uri: z.string().nullable(),

  /** Deterministic text extraction only; LLM synthesis happens downstream. */
  extracted_text: z.string().nullable(),

  media: z.array(adapterMediaItem).default([]),

  /** Platform IDs (steam_appid, igdb_id, video_id, universe_id, …). */
  external_ids: z.record(z.string(), z.string()).default({}),

  /**
   * Candidate entities only — never resolved/merged here (§7 Entity Resolver,
   * "prefer ambiguity over wrong merges"). Loose-typed per §20.1's bare array;
   * downstream resolves against the entity schema.
   */
  entities_observed: z.array(z.unknown()).default([]),

  /**
   * Candidate claims only — drafts, not canonical. Each carries provenance for
   * the claim ledger. Loose-typed per §20.1's bare array; downstream validates
   * against the `claim` schema (with NA + confidence).
   */
  claims_observed: z.array(z.unknown()).default([]),

  /** beyond-spec element shape (policyNote); array + name are spec. */
  policy_notes: z.array(policyNote).default([]),

  quota_usage: quotaUsage,

  /** beyond-spec element shape (adapterError); array + name are spec. */
  errors: z.array(adapterError).default([]),
});
export type AdapterResult = z.infer<typeof adapterResult>;
