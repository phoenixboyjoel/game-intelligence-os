/**
 * Source Item Store service — the PR-001 path: a source_item exists IMMEDIATELY.
 *
 * Source: 12-api-spec §3.1 (POST /sources behavior), 02-architecture component 1 ("Inbox ...
 * Never waits for research before preserving the input"), 04-source-adapters §2.4 #2
 * ("Source item exists first"), 15-job-queue §3.2/§9 (idempotency), 13-security §4.2 (default
 * boundary: local content -> local_only / metadata_only).
 *
 * This service is REAL-ISH: the insert-before-validate ordering, idempotency on
 * (content_hash / canonical_url), the privacy_mode default, and the immediate enqueue of the
 * intake_classify job are all implemented against the 09-data-model `source_items` table and the
 * cross-language `worker_jobs` dispatch. Hashing (Rust) and canonical-URL normalization are the
 * caller's inputs / TODOs as noted — the Rust core owns file hashing (02-architecture §3.2).
 */
import { createHash } from 'node:crypto';
import { pool } from '../db/pool.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../queue/dispatch.js';

/** Matches 12-api-spec §3.1 CreateSourceRequest. */
export type CreateSourceKind = 'url' | 'note' | 'file' | 'screenshot' | 'local_path';

export type PrivacyMode =
  | 'local_only'
  | 'metadata_only'
  | 'summaries_allowed'
  | 'external_model_allowed'
  | 'full_upload_allowed';

export interface CreateSourceRequest {
  kind: CreateSourceKind;
  url?: string; // kind=url
  text?: string; // kind=note
  fileRef?: string; // staged upload handle (file/screenshot)
  localPath?: string; // kind=local_path (read-only)
  /** Rust-computed content hash for file/screenshot/local_path (02-architecture §3.2). */
  contentHash?: string;
  projectId?: string;
  privacyMode?: PrivacyMode;
  tags?: string[];
  /** §19.2 priority lanes; default 'user' (interactive paste) -> 'manual' lane. */
  priority?: 'user' | 'normal';
  /** Override idempotency to force a fresh fetch (§19.2 carve-out). */
  requestNewSnapshot?: boolean;
  /** Audit principal (12-api-spec §2.1 / 13-security §8). */
  submittedBy: string;
}

export interface CreateSourceResult {
  id: string;
  state: string;
  sourceType: CreateSourceKind;
  canonicalUrl: string | null;
  contentHash: string | null;
  privacyMode: PrivacyMode;
  /** True when an existing source_item matched (idempotent re-submission). */
  idempotent: boolean;
  jobs: { id: string; type: string; lane: string; state: string }[];
}

/**
 * Pick the default privacy_mode when the caller does not specify one.
 * 13-security §4.2 + 09-data-model §3.2: local content (file/screenshot/local_path) defaults to
 * the local-only floor; URLs/notes get the conservative metadata_only non-uploading default
 * (12-api-spec §3.1 step 5). The effective boundary is later resolved (and may relax) via
 * data-boundary resolution, but the stored floor is conservative.
 */
function defaultPrivacyMode(kind: CreateSourceKind): PrivacyMode {
  switch (kind) {
    case 'file':
    case 'screenshot':
    case 'local_path':
      return 'local_only'; // local/private content — opt-in to upload (PR-005, 13-security §4.2)
    case 'url':
    case 'note':
    default:
      return 'metadata_only'; // most restrictive non-uploading default (12-api-spec §3.1 step 5)
  }
}

function mapKindToSourceType(kind: CreateSourceKind): string {
  // source_items.source_type is open TEXT (09-data-model §3.2). local_path becomes a generic
  // local source; the intake classifier refines platform/adapter downstream.
  return kind === 'local_path' ? 'local_project' : kind;
}

/**
 * Canonicalize a URL for idempotency + display. TODO: real normalization (lowercase host, strip
 * tracking params, resolve to canonical store URL) lives in the intake/normalize step
 * (05-source §5 URL workflow). For now returns the trimmed input so the row is never blank.
 */
function canonicalizeUrl(url: string): string {
  return url.trim();
}

/** sha256 hash used for URL idempotency when no file content hash is supplied (12-api-spec §3.1 step 2). */
function canonicalUrlHash(canonicalUrl: string): string {
  return createHash('sha256').update(canonicalUrl).digest('hex');
}

/**
 * Create a source. PR-001 ordering is strict:
 *   1. validate ONLY that the input is non-empty/safe to store (never reject a well-formed URL),
 *   2. compute the idempotency basis (content hash for files, canonical-URL hash for URLs),
 *   3. idempotency check — return existing item unless requestNewSnapshot,
 *   4. INSERT the source_item row synchronously (the immutable ID is assigned HERE),
 *   5. enqueue the intake_classify job (the smallest safe processing chain).
 * The fetch/validation/extraction all happen AFTER the row exists, in workers.
 */
export async function createSource(req: CreateSourceRequest): Promise<CreateSourceResult> {
  // (1) Minimal safety validation only — "Never reject at paste time unless empty/unsafe to store"
  // (12-api-spec §3.1 step 1; 15-job-queue §1).
  assertStorable(req);

  const sourceType = mapKindToSourceType(req.kind);
  const canonicalUrl = req.url ? canonicalizeUrl(req.url) : null;
  const privacyMode = req.privacyMode ?? defaultPrivacyMode(req.kind);

  // (2) Idempotency basis: file/screenshot/local_path -> Rust content hash; url -> canonical-URL hash.
  // beyond-spec: notes have neither; we hash the text so duplicate identical notes coalesce.
  const contentHash =
    req.contentHash ??
    (canonicalUrl
      ? `urlsha256:${canonicalUrlHash(canonicalUrl)}`
      : req.text
        ? `notesha256:${createHash('sha256').update(req.text).digest('hex')}`
        : null);

  // §19.2: same (canonical_url / content_hash) finds the existing source unless a new snapshot
  // is explicitly requested. We key the source_items idempotency_key off the stable basis.
  const idemBasis = contentHash ?? canonicalUrl ?? req.fileRef ?? req.localPath ?? '';
  const sourceIdemKey = createHash('sha256')
    .update(`source:${sourceType}:${idemBasis}:${privacyMode}`)
    .digest('hex');

  // (3) Idempotency check (unless forcing a new snapshot).
  if (!req.requestNewSnapshot) {
    const existing = await pool.query<{ id: string; state: string }>(
      `SELECT id, state FROM source_items WHERE idempotency_key = $1 LIMIT 1`,
      [sourceIdemKey],
    );
    const row = existing.rows[0];
    if (row) {
      // No duplicate created — surface the existing item (12-api-spec §3.1 step 3; §9).
      return {
        id: row.id,
        state: row.state,
        sourceType: req.kind,
        canonicalUrl,
        contentHash,
        privacyMode,
        idempotent: true,
        jobs: [],
      };
    }
  }

  // (4) Insert the source_item synchronously — the immutable ID is assigned here (PR-001).
  // State 'submitted' is the first §5/§19 intake state. data_boundary/privacy_mode persisted now.
  // TODO: write an audit_log row (action 'canonical_change' is not right here — source capture is
  //       not canonical truth; use a dedicated 'source_created' note or skip per 13-security §8.2).
  const inserted = await pool.query<{ id: string; state: string }>(
    `INSERT INTO source_items
       (source_type, original_url, canonical_url, content_hash, state, privacy_mode,
        project_id, idempotency_key, submitted_by, raw_text)
     VALUES ($1, $2, $3, $4, 'submitted', $5, $6, $7, $8, $9)
     RETURNING id, state`,
    [
      sourceType,
      req.url ?? null,
      canonicalUrl,
      contentHash,
      privacyMode,
      req.projectId ?? null,
      // when forcing a new snapshot, append a monotonic marker so the unique index permits it
      // (15-job-queue §3.2 carve-out: a new snapshot never erases the old observation).
      req.requestNewSnapshot ? `${sourceIdemKey}:${Date.now()}` : sourceIdemKey,
      req.submittedBy,
      req.text ?? null,
    ],
  );
  const insertedRow = inserted.rows[0];
  if (!insertedRow) throw new Error('source_items insert returned no row.');
  const sourceItemId = insertedRow.id;

  // (5) Enqueue the smallest safe processing chain: intake_classify on the right lane.
  // local_path routes to the read-only engine indexer path downstream, NOT external fetch
  // (12-api-spec §3.1 step 6); the classifier decides adapters/next_jobs (05-agent-system §5.1).
  const lane = req.priority === 'normal' ? 'bulk_import' : 'manual';
  const dispatch = await dispatchWorkerJob({
    lane,
    jobType: 'intake_classify',
    idempotencyKey: IDEMPOTENCY_RECIPE.intake_classify({ sourceItemId, privacyMode }),
    // Payload MUST match the @gios/shared `intakeClassifyPayload` variant: discriminated on
    // job_type, snake_case fields. dispatchWorkerJob zod-parses this before enqueue, so the shape
    // is the cross-language contract — not an ad-hoc bag. (kind is not part of that contract.)
    payload: {
      job_type: 'intake_classify',
      source_item_id: sourceItemId,
      privacy_mode: privacyMode,
    },
    relations: { sourceItemId },
  });

  return {
    id: sourceItemId,
    state: insertedRow.state,
    sourceType: req.kind,
    canonicalUrl,
    contentHash,
    privacyMode,
    idempotent: false,
    jobs: [{ id: dispatch.jobId, type: 'intake_classify', lane, state: 'queued' }],
  };
}

/**
 * Minimal storability check (PR-001): reject ONLY empty/unsafe input. A well-formed URL is always
 * stored. This is deliberately permissive — preserving the input is the whole point of the Inbox.
 */
function assertStorable(req: CreateSourceRequest): void {
  switch (req.kind) {
    case 'url':
      if (!req.url || req.url.trim().length === 0) throw new Error('VALIDATION: url is empty.');
      // TODO: reject only clearly-unsafe schemes (javascript:, data: with executable) — not http(s).
      break;
    case 'note':
      if (!req.text || req.text.trim().length === 0)
        throw new Error('VALIDATION: note text is empty.');
      break;
    case 'file':
    case 'screenshot':
      if (!req.fileRef) throw new Error('VALIDATION: file_ref (staged upload handle) is required.');
      break;
    case 'local_path':
      if (!req.localPath) throw new Error('VALIDATION: local_path is required.');
      break;
    default:
      throw new Error(`VALIDATION: unknown source kind '${String(req.kind)}'.`);
  }
}
