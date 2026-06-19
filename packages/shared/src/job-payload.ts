/**
 * @gios/shared — job-payload.ts
 *
 * The cross-language **job payload contract**. docs/plan/15-job-queue-orchestration.md
 * mandates this schema explicitly:
 *   - §2 (layout): "packages/shared/  # zod + JSON Schema for job-payload, dead-letter-entry,
 *     agent-trace".
 *   - §3.1 (the `job` table DDL): "payload  jsonb NOT NULL,  -- validated by packages/shared
 *     job-payload schema".
 *
 * Both sides of the TS<->Python hand-off bind THIS contract:
 *   - TS `packages/core/src/queue/dispatch.ts` zod-parses `DispatchInput.payload` before enqueue
 *     (12-api-spec §4: an output that fails schema validation triggers repair/retry).
 *   - The Python fleet (`services/workers`) loads the emitted JSON Schema and validates the claimed
 *     row's `payload` before dispatching to a handler (schemas.py / queue.py).
 *
 * It is a **discriminated union over `job_type`** (15-job-queue §3.1: the seven worker verbs). Each
 * variant carries exactly the inputs that verb needs — anchored to the §3.2 idempotency-key recipes
 * (the recipe parts ARE the load-bearing payload fields) plus the orchestration envelope every job
 * needs (data boundary, prompt/schema versions, allowed tools).
 *
 * Field provenance:
 *   - Discriminant `job_type` + the seven variant names: §3.1 / §3.2 (spec).
 *   - Per-variant idempotency parts (adapter_name, raw_payload_hash, plan_hash, …): §3.2 table.
 *   - The shared envelope (data_boundary, rbac_roles, prompt_version, …) and the loosely-typed
 *     `input`/`extra` bags: beyond-spec — the spec mandates "payload validated by job-payload
 *     schema" but does not enumerate every field; these are the fields the Python dispatcher
 *     (services/workers/.../main.py) actually reads, captured so the contract is real, not a
 *     rubber stamp.
 *
 * NOTE on `intake_classify`: it is in the TS `JOB_TYPES` (lanes.ts, beyond-spec) but NOT in the
 * §3.1 / §3.2 spec verb set. Its variant below is marked beyond-spec accordingly.
 */

import { z } from 'zod';
import { dataBoundaryLevel } from './source-item.js';

/* -------------------------------------------------------------------------- */
/* Job type discriminant (15-job-queue §3.1).                                 */
/* -------------------------------------------------------------------------- */

/**
 * The worker verbs. The seven spec verbs (§3.1) plus `intake_classify`
 * (beyond-spec; present in packages/core lanes.ts JOB_TYPES). Kept in lockstep
 * with `JOB_TYPES` in packages/core/src/queue/lanes.ts.
 */
export const jobType = z.enum([
  'intake_classify', // beyond-spec: not in §3.1 verb set; see lanes.ts JOB_TYPES
  'fetch',
  'extract',
  'resolve',
  'research',
  'synthesize',
  'verify',
  'index',
]);
export type JobType = z.infer<typeof jobType>;

/* -------------------------------------------------------------------------- */
/* Shared orchestration envelope.                                             */
/* -------------------------------------------------------------------------- */

/**
 * beyond-spec: the envelope fields every job variant shares. These are the
 * orchestration inputs the Python handlers read (services/workers main.py:
 * data_boundary, rbac_roles, credential_ref, prompt_version, schema_version,
 * allowed_tools, input). The §15 rule holds: NO secret material here — only an
 * OS-keychain handle (`credential_ref`), never the key itself.
 */
const jobEnvelope = {
  /** §15 effective data boundary for this job. Enforced before any model call. */
  data_boundary: dataBoundaryLevel.default('local_only'),
  /** §15 RBAC roles carried for the canonical-write gate (agents propose only). */
  rbac_roles: z.array(z.string()).default([]),
  /** OS-keychain HANDLE only (§15) — never the secret value. */
  credential_ref: z.string().nullable().default(null),
} as const;

/* -------------------------------------------------------------------------- */
/* Per-job-type payload variants (discriminant = job_type).                   */
/* -------------------------------------------------------------------------- */

/**
 * beyond-spec: `intake_classify` payload. Classifies a freshly-captured
 * source_item (PR-001). Idempotency parts (lanes.ts): sourceItemId + privacyMode.
 */
export const intakeClassifyPayload = z.object({
  job_type: z.literal('intake_classify'),
  source_item_id: z.string().uuid(),
  /** Privacy mode at capture; part of the idempotency key (lanes.ts recipe). */
  privacy_mode: dataBoundaryLevel.default('local_only'),
  ...jobEnvelope,
});
export type IntakeClassifyPayload = z.infer<typeof intakeClassifyPayload>;

/**
 * `fetch` payload. Idempotency parts (§3.2):
 *   adapter_name + adapter_version + canonical_url_or_file_hash + privacy_mode.
 */
export const fetchPayload = z.object({
  job_type: z.literal('fetch'),
  /** §3.2 / §6 adapter key (e.g. 'steam_store', 'web_article'). */
  adapter: z.string().min(1),
  /** §3.2 semver of the adapter, so parse regressions are testable. */
  adapter_version: z.string().default('0.0.0'),
  source_item_id: z.string().uuid(),
  /** §3.2 one of canonical_url / file_hash forms the key (URL adapters). */
  canonical_url: z.string().nullable().default(null),
  /** §3.2 file-hash form of the key (local document/file adapters). */
  file_hash: z.string().nullable().default(null),
  /** §3.2 carve-out: user-forced new snapshot appends snapshot_seq to the key. */
  force_new_snapshot: z.boolean().default(false),
  ...jobEnvelope,
});
export type FetchPayload = z.infer<typeof fetchPayload>;

/**
 * `extract` payload. Idempotency parts (§3.2):
 *   source_item_id + raw_payload_hash + extractor_version.
 * Two handler paths exist (main.py): adapter-backed extract (carries `adapter`)
 * and the extractor-agent path (carries `prompt_version`/`input`).
 */
export const extractPayload = z.object({
  job_type: z.literal('extract'),
  source_item_id: z.string().uuid(),
  /** §3.2 hash of the cached raw payload being extracted from. */
  raw_payload_hash: z.string(),
  /** §3.2 extractor version (deterministic parser or agent prompt set). */
  extractor_version: z.string().default('0.0.0'),
  /** Adapter-backed extract path (main.py routes on payload.adapter). */
  adapter: z.string().nullable().default(null),
  /** Extractor-AGENT path versions (beyond-spec envelope for §7 agent). */
  prompt_version: z.string().nullable().default(null),
  schema_version: z.string().nullable().default(null),
  allowed_tools: z.array(z.string()).default([]),
  /** Bounded agent input bundle (no secrets, §15). */
  input: z.unknown().optional(),
  ...jobEnvelope,
});
export type ExtractPayload = z.infer<typeof extractPayload>;

/**
 * `resolve` payload. Idempotency parts (§3.2):
 *   candidate_entity_fingerprint + entity_registry_version.
 */
export const resolvePayload = z.object({
  job_type: z.literal('resolve'),
  /** §3.2 fingerprint of the candidate entity to resolve/merge-or-keep-ambiguous. */
  candidate_entity_fingerprint: z.string(),
  /** §3.2 entity-registry version the fingerprint was computed against. */
  entity_registry_version: z.string().default('0.0.0'),
  ...jobEnvelope,
});
export type ResolvePayload = z.infer<typeof resolvePayload>;

/**
 * `research` payload. Idempotency parts (§3.2): research_run_id + plan_hash.
 */
export const researchPayload = z.object({
  job_type: z.literal('research'),
  research_run_id: z.string().uuid(),
  /** §3.2 hash of the bounded research plan (planner output, §7). */
  plan_hash: z.string(),
  ...jobEnvelope,
});
export type ResearchPayload = z.infer<typeof researchPayload>;

/**
 * `synthesize` payload. Idempotency parts (§3.2):
 *   dossier_id + claim_ledger_hash + prompt_version.
 */
export const synthesizePayload = z.object({
  job_type: z.literal('synthesize'),
  dossier_id: z.string().uuid(),
  /** §3.2 hash of the claim ledger snapshot the dossier is composed from. */
  claim_ledger_hash: z.string(),
  /** §3.2 composer prompt version. */
  prompt_version: z.string().default('v0'),
  schema_version: z.string().default('v0'),
  ...jobEnvelope,
});
export type SynthesizePayload = z.infer<typeof synthesizePayload>;

/**
 * `verify` payload. Idempotency parts (§3.2):
 *   dossier_version_id + verifier_prompt_version.
 */
export const verifyPayload = z.object({
  job_type: z.literal('verify'),
  /** §3.2 the dossier version under verification (Appendix B verifier run). */
  dossier_version_id: z.string().uuid(),
  /** §3.2 verifier prompt version. */
  prompt_version: z.string().default('v0'),
  schema_version: z.string().default('v0'),
  allowed_tools: z.array(z.string()).default([]),
  input: z.unknown().optional(),
  ...jobEnvelope,
});
export type VerifyPayload = z.infer<typeof verifyPayload>;

/** beyond-spec: one entry of an index job's read-only file manifest. */
export const indexManifestEntry = z.object({
  /** Absolute path of the scanned file (Rust file walker output). */
  absolute_path: z.string(),
  /** §3.2 Rust-supplied content hash; part of the index idempotency key. */
  content_hash: z.string(),
});
export type IndexManifestEntry = z.infer<typeof indexManifestEntry>;

/**
 * `index` payload. Idempotency parts (§3.2): absolute_path + content_hash.
 * The Rust file walker (apps/desktop/src-tauri) is the producer; PR-005 read-only.
 */
export const indexPayload = z.object({
  job_type: z.literal('index'),
  /** Which engine indexer (main.py routes on payload.engine). */
  engine: z.enum(['godot', 'unity', 'roblox']),
  project_id: z.string().uuid(),
  /** §3.2 the manifest carries the (absolute_path, content_hash) idempotency parts. */
  manifest: z.array(indexManifestEntry).default([]),
  ...jobEnvelope,
});
export type IndexPayload = z.infer<typeof indexPayload>;

/* -------------------------------------------------------------------------- */
/* The discriminated union — the cross-language job-payload contract.         */
/* -------------------------------------------------------------------------- */

/**
 * The job payload contract validated on enqueue (TS) and on consume (Python).
 * Discriminated on `job_type` so a payload is checked against EXACTLY the
 * variant its verb requires (§3.1).
 */
export const jobPayload = z.discriminatedUnion('job_type', [
  intakeClassifyPayload,
  fetchPayload,
  extractPayload,
  resolvePayload,
  researchPayload,
  synthesizePayload,
  verifyPayload,
  indexPayload,
]);
export type JobPayload = z.infer<typeof jobPayload>;
