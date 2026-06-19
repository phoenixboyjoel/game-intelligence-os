/**
 * @gios/shared — source-item.ts
 *
 * The evidence ledger record (PR-001 "a source_item exists immediately").
 * Mirrors the `source_items` table in docs/plan/09-data-model.md §3.2
 * (lines 184-218). This is the canonical TS/JSON contract for an evidence item;
 * the DB migration in @gios/db is the authoritative DDL and may add NOT NULL /
 * CHECK constraints beyond what the prose requires.
 *
 * Principle anchors:
 *   - P1 Evidence before synthesis: the source_item is persisted BEFORE any
 *     adapter or agent runs (§19.1 "store source_item before validation").
 *   - P7 Private data protected: privacy_mode defaults to 'local_only'.
 *   - Secrets never in traces: no key material ever lives on this record.
 */

import { z } from 'zod';
import { fetchStatus, sourceItemState, sourceTierKey } from './enums.js';

/** ISO-8601 UTC timestamp string. */
const isoTimestamp = z.string().datetime({ offset: true });

/** object-store://… pointer or null (bytes never inlined; §20.1). */
const objectStoreUri = z.string().nullable();

/**
 * beyond-spec: §15 data-boundary level (DB `data_boundary_level` ENUM,
 * 09-data-model.md lines 125-127). Surfaced here because `source_items.privacy_mode`
 * is required at capture (§19.1) and defaults to the local-only posture (§1/§15).
 */
export const dataBoundaryLevel = z.enum([
  'local_only',
  'metadata_only',
  'summaries_allowed',
  'external_model_allowed',
  'full_upload_allowed',
]);
export type DataBoundaryLevel = z.infer<typeof dataBoundaryLevel>;

/**
 * source_type — kept as an OPEN string set (the DB models this as TEXT + CHECK,
 * not a closed ENUM, so new adapters do not require a migration; 09-data-model.md
 * line 186 + §2 conventions). The list below documents the values the spec names;
 * z.string() keeps it extensible.
 *
 * Documented values (09-data-model.md line 186):
 *   url | screenshot | youtube | x | steam | itch | roblox | godot_local |
 *   unity_local | web | document | note
 */
export const sourceType = z.string().min(1);
export type SourceType = z.infer<typeof sourceType>;

/**
 * Normalized media reference (mirrors `source_media`, 09-data-model.md §3.3,
 * and the §20.1 adapter `media[]` shape). Bytes live only in the object store.
 */
export const sourceMedia = z.object({
  /** Stable id (uuid) once persisted; optional on freshly-observed candidates. */
  id: z.string().uuid().optional(),
  kind: z.enum(['image', 'video', 'thumbnail', 'audio', 'document']),
  uri: z.string(), // object-store://…
  content_hash: z.string().nullable().optional(),
  width: z.number().int().nonnegative().nullable().optional(),
  height: z.number().int().nonnegative().nullable().optional(),
  duration_s: z.number().nonnegative().nullable().optional(),
  /** §6 document/file adapter OCR confidence (0..1). */
  ocr_confidence: z.number().min(0).max(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type SourceMedia = z.infer<typeof sourceMedia>;

/**
 * The evidence ledger record. Field comments cite the originating DDL column.
 */
export const sourceItem = z.object({
  id: z.string().uuid(),

  /** §3.2: url|screenshot|youtube|x|steam|itch|roblox|godot_local|unity_local|web|document|note */
  source_type: sourceType,

  original_url: z.string().nullable().default(null),
  canonical_url: z.string().nullable().default(null),
  platform: z.string().nullable().default(null),
  title: z.string().nullable().default(null),

  /** Deterministic text extraction (LLM synthesis happens downstream). */
  raw_text: z.string().nullable().default(null),

  /** object-store://… raw API/HTML payload (§20.1 raw_payload_uri). */
  raw_json_uri: objectStoreUri.default(null),
  /** object-store://… HTML/screenshot snapshot. */
  snapshot_uri: objectStoreUri.default(null),

  /** Rust-computed content hash; idempotency + change detection (§19.2). */
  content_hash: z.string().nullable().default(null),

  /** §20.1 fetch_status; persisted into source_items.access_status. */
  access_status: fetchStatus.nullable().default(null),

  /** §5/§19 ingestion state machine. */
  state: sourceItemState.default('submitted'),

  /** §2 tier classification (string-key form; e.g. 'tier1'). */
  source_tier: sourceTierKey.nullable().default(null),

  /** Which adapter handled it (§20.1). */
  adapter_name: z.string().nullable().default(null),
  adapter_version: z.string().nullable().default(null),

  submitted_by: z.string().nullable().default(null),

  /**
   * §19.1 privacy_mode; defaults to the §1/§15 local-only floor (P7).
   * Effective boundary may be relaxed above this floor via data_boundaries.
   */
  privacy_mode: dataBoundaryLevel.default('local_only'),

  /** §20.1 policy_notes — machine-readable record of every policy decision. */
  policy_notes: z.array(z.unknown()).default([]),

  /** §20.1 external_ids — {steam_appid, video_id, igdb_id, universe_id, ...}. */
  external_ids: z.record(z.string(), z.string()).default({}),

  /** §20.1 quota_usage — {provider, units, cost_usd_estimate}. Nullable for local sources. */
  quota_usage: z
    .object({
      provider: z.string(),
      units: z.number().int().nonnegative(),
      cost_usd_estimate: z.number().nonnegative(),
    })
    .nullable()
    .default(null),

  /** Error category + message for retryable/terminal (no secrets/PII). */
  last_error: z.unknown().nullable().default(null),

  /** §19.2 idempotency key (same URL/hash finds existing item). */
  idempotency_key: z.string().nullable().default(null),

  /** Local-file sources link to a registered project (PR-005). */
  project_id: z.string().uuid().nullable().default(null),

  /** Normalized media references (child of source_media). */
  media: z.array(sourceMedia).default([]),

  submitted_at: isoTimestamp,
  fetched_at: isoTimestamp.nullable().default(null),
  created_at: isoTimestamp,
  updated_at: isoTimestamp,
});
export type SourceItem = z.infer<typeof sourceItem>;
