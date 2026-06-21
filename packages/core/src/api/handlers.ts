/**
 * The 12 API endpoints (12-api-spec.md §3). The API "owns permissions and canonical write paths"
 * (02-architecture §3); every handler here is the chokepoint for RBAC, data-boundary checks,
 * audit, and patch-not-write (12-api-spec §2).
 *
 * Transport: these are the LOGICAL operations delivered over Tauri IPC ({method, path, body});
 * the same handlers can be re-exposed as HTTP later (12-api-spec §1). This module exports typed
 * handler functions + a shared response envelope. External behavior is STUBBED with TODOs except
 * POST /sources, which calls the real source-service (PR-001), and the data-boundary guard, which
 * is real.
 */
import { createSource, type CreateSourceRequest } from '../services/source-service.js';
import { pool } from '../db/pool.js';
import {
  getAssets as catalogGetAssets,
  getCodeBlocks as catalogGetCodeBlocks,
} from '../services/catalog.js';
import { indexProject } from '../indexers/index-service.js';
import { getMarketSignals as marketGetSignals } from '../services/market.js';
import { approveInspirationEdge, rejectInspirationEdge } from '../services/inspiration.js';
import { recordAudit } from '../services/audit.js';
import { enqueueSynthesize } from '../agents/entity-resolver.js';
import { planExpansion, enqueueExpansion } from '../agents/source-expansion.js';
import { refreshClaim } from '../agents/refresh.js';
import { runAssetCodeLinker } from '../agents/linker.js';

// ----------------------------------------------------------------------------
// Shared response envelope (12-api-spec §2.5). Mirror of the @gios/shared type.
// ----------------------------------------------------------------------------

export type NaReason =
  | 'NA_UNKNOWN'
  | 'NA_NOT_APPLICABLE'
  | 'NA_PERMISSION_REQUIRED'
  | 'NA_RATE_LIMITED'
  | 'NA_BLOCKED_BY_TERMS'
  | 'NA_SOURCE_CONFLICT'
  | 'NA_USER_PRIVATE';

export interface ApiError {
  code: string; // "RBAC_DENIED" | "POLICY_BLOCKED" | "NOT_FOUND" | "VALIDATION" | "NOT_IMPLEMENTED" | ...
  message: string;
  na_reason?: NaReason;
  retryable?: boolean;
  details?: unknown;
}

export interface ApiMeta {
  request_id: string;
  trace_id?: string;
  last_checked_at?: string;
  idempotent?: boolean;
  audit_id?: string;
}

export interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
  meta: ApiMeta;
}

/** Principal + scope context threaded into every handler (12-api-spec §2.1 RBAC). */
export interface RequestContext {
  principalId: string;
  /** Capability scopes held by the principal (13-security §3.1). */
  scopes: string[];
  requestId: string;
}

function ok<T>(data: T, meta: Partial<ApiMeta> = {}): ApiResponse<T> {
  return { ok: true, data, meta: { request_id: meta.request_id ?? crypto.randomUUID(), ...meta } };
}

function fail<T>(error: ApiError, requestId: string): ApiResponse<T> {
  return { ok: false, error, meta: { request_id: requestId } };
}

/**
 * Classify a thrown error into an API code + a CLIENT-SAFE message (13-security §2.2). VALIDATION
 * messages are caller-authored and safe to echo; an INTERNAL message can carry SQL/constraint/column
 * text, file paths, AND the submitted request body (the user's URL/raw_text) — so it is NEVER echoed:
 * the raw cause is logged server-side only (correlate by request_id) and the client gets a generic
 * line. Shared by every handler catch + the server top-level catch so the policy cannot drift (review
 * M1: postSources echoed the raw INTERNAL message). TODO: route the log through the redaction pipeline.
 */
export function sanitizeError(
  err: unknown,
  requestId: string,
): { code: 'VALIDATION' | 'INTERNAL'; message: string } {
  const real = err instanceof Error ? err.message : 'unknown error';
  if (real.startsWith('VALIDATION')) return { code: 'VALIDATION', message: real };
  console.error(`[gios-core] INTERNAL (request ${requestId}):`, real);
  return {
    code: 'INTERNAL',
    message: `Internal error (request ${requestId}). See server logs for details.`,
  };
}

/**
 * RBAC gate (12-api-spec §2.1, 13-security §3.3): deny -> audited 403 with a reason code, never a
 * silent skip. Returns an ApiResponse error when denied, or null when allowed.
 */
function requireScope<T>(ctx: RequestContext, scope: string): ApiResponse<T> | null {
  if (!ctx.scopes.includes(scope)) {
    // TODO: audit.record({ kind:'authz_denied', principal: ctx.principalId, scope }) (13-security §8).
    return fail<T>(
      {
        code: 'RBAC_DENIED',
        message: `Missing required scope '${scope}'.`,
        na_reason: 'NA_PERMISSION_REQUIRED',
      },
      ctx.requestId,
    );
  }
  return null;
}

// ----------------------------------------------------------------------------
// 1. POST /sources — REAL (PR-001 immediate capture). 12-api-spec §3.1.
// ----------------------------------------------------------------------------

export async function postSources(
  ctx: RequestContext,
  body: Omit<CreateSourceRequest, 'submittedBy'>,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'source:write');
  if (denied) return denied;
  try {
    const result = await createSource({ ...body, submittedBy: ctx.principalId });
    return ok(
      {
        id: result.id,
        state: result.state,
        source_type: result.sourceType,
        canonical_url: result.canonicalUrl,
        content_hash: result.contentHash,
        privacy_mode: result.privacyMode,
        selected_adapters: [], // filled once the intake classifier runs (05-agent-system §5.1)
        jobs: result.jobs,
        submitted_at: new Date().toISOString(),
      },
      { request_id: ctx.requestId, idempotent: result.idempotent },
    );
  } catch (err) {
    return fail(sanitizeError(err, ctx.requestId), ctx.requestId);
  }
}

// ----------------------------------------------------------------------------
// 2. GET /sources/{id} — source card + snapshots + artifacts + claims + jobs. §3.2.
// ----------------------------------------------------------------------------

interface SourceRow {
  id: string;
  source_type: string;
  original_url: string | null;
  canonical_url: string | null;
  content_hash: string | null;
  state: string;
  privacy_mode: string;
  submitted_by: string | null;
  submitted_at: string | Date | null;
  fetched_at: string | Date | null;
}
interface JobRow {
  id: string;
  job_type: string;
  lane: string;
  status: string;
  attempt: number;
  max_attempts: number;
}

export async function getSource(ctx: RequestContext, id: string): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'source:read');
  if (denied) return denied;
  // The source CARD: the ledger row + its durable jobs (PR-001 "show card instantly; show state").
  // Claims/adapter snapshots are added once those pipelines exist (P1/P2) — TODO §3.2.
  const src = await pool.query<SourceRow>(
    `SELECT id, source_type, original_url, canonical_url, content_hash, state, privacy_mode,
            submitted_by, submitted_at, fetched_at
       FROM source_items WHERE id = $1`,
    [id],
  );
  const row = src.rows[0];
  if (!row) {
    return fail({ code: 'NOT_FOUND', message: `No source_item with id '${id}'.` }, ctx.requestId);
  }
  const jobs = await pool.query<JobRow>(
    `SELECT id, job_type, lane, status, attempt, max_attempts
       FROM worker_jobs WHERE source_item_id = $1 ORDER BY created_at ASC`,
    [id],
  );
  return ok(
    {
      id: row.id,
      source_type: row.source_type,
      original_url: row.original_url,
      canonical_url: row.canonical_url,
      content_hash: row.content_hash,
      state: row.state,
      privacy_mode: row.privacy_mode,
      submitted_by: row.submitted_by,
      submitted_at: row.submitted_at,
      fetched_at: row.fetched_at,
      jobs: jobs.rows,
      // TODO (P1/P2): snapshots, extracted artifacts, candidate claims, policy notes (§3.2).
    },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 2b. GET /sources — recent source cards (the Evidence Library list). The spec lists
// GET /sources/{id}; this list view supports UI-spec §6.2 (beyond-spec, marked as such).
// ----------------------------------------------------------------------------

interface SourceListRow {
  id: string;
  source_type: string;
  platform: string | null;
  canonical_url: string | null;
  original_url: string | null;
  state: string;
  privacy_mode: string;
  source_tier: string | null;
  last_error: unknown;
  submitted_at: string | Date | null;
  job_count: string;
}

export async function getSourcesList(
  ctx: RequestContext,
  query: { limit?: number } = {},
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'source:read');
  if (denied) return denied;
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const rows = await pool.query<SourceListRow>(
    `SELECT s.id, s.source_type, s.platform, s.canonical_url, s.original_url, s.state,
            s.privacy_mode, s.source_tier, s.last_error, s.submitted_at,
            (SELECT count(*) FROM worker_jobs j WHERE j.source_item_id = s.id)::text AS job_count
       FROM source_items s
      ORDER BY s.submitted_at DESC
      LIMIT $1`,
    [limit],
  );
  return ok({ sources: rows.rows, count: rows.rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 3. POST /games/{id}/research — start/resume a bounded research run. §3.3.
// ----------------------------------------------------------------------------

export interface StartResearchBody {
  mode: 'start' | 'resume';
  run_id?: string;
  intent?: string;
  budgets?: Record<string, number>;
  source_tiers_allowed?: number[];
  require_plan_approval?: boolean;
}

export interface TrackGameBody {
  name: string;
}

/**
 * Track a game by NAME (PR-002). Normally a game entity is born when its first store/source link is
 * captured + resolved — but often a user just knows a game's NAME (saw it on a feed) and wants to
 * research it. This find-or-creates the game entity (idempotent on a case-insensitive name) so a
 * research run can expand sources by name. It invents NO facts — only the tracked subject; the dossier
 * stays NA-with-reason until real evidence lands.
 */
export async function postTrackGame(
  ctx: RequestContext,
  body: TrackGameBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'research:run');
  if (denied) return denied;
  const name = (body?.name ?? '').trim();
  if (!name) {
    return fail({ code: 'VALIDATION', message: 'A game name is required.' }, ctx.requestId);
  }
  const existing = (
    await pool.query<{ id: string; canonical_name: string }>(
      `SELECT id, canonical_name FROM entities
        WHERE entity_type = 'game' AND lower(canonical_name) = lower($1) LIMIT 1`,
      [name],
    )
  ).rows[0];
  if (existing) {
    return ok(
      { id: existing.id, name: existing.canonical_name, created: false },
      { request_id: ctx.requestId },
    );
  }
  const created = (
    await pool.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game', $1) RETURNING id`,
      [name],
    )
  ).rows[0]!;
  await recordAudit('canonical_change', ctx.principalId, {
    targetKind: 'entity',
    targetId: created.id,
    after: { entity_type: 'game', canonical_name: name },
    reason: 'tracked a game by name',
  });
  return ok({ id: created.id, name, created: true }, { request_id: ctx.requestId });
}

export async function postResearch(
  ctx: RequestContext,
  gameId: string,
  body: StartResearchBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'research:run');
  if (denied) return denied;

  // 'resume' (continue a paused run) is not implemented yet — there is no producer of a paused
  // research_run state in this build, so honestly REJECT it rather than silently start a new run.
  if (body.mode === 'resume') {
    return fail(
      {
        code: 'VALIDATION',
        message: "research mode 'resume' is not supported yet; start a new run with mode 'start'.",
      },
      ctx.requestId,
    );
  }

  // Research broadens a KNOWN game's evidence base and recomposes its dossier — it never invents a
  // game (the game is created by capturing its first source, PR-002). Refuse on an unknown entity.
  const ent = (
    await pool.query<{ id: string; canonical_name: string }>(
      `SELECT id, canonical_name FROM entities WHERE id = $1 AND entity_type = 'game'`,
      [gameId],
    )
  ).rows[0];
  if (!ent) {
    return fail({ code: 'NOT_FOUND', message: `No game entity '${gameId}'.` }, ctx.requestId);
  }

  // Record the bounded run (PR-007 / §19) for traceability + cancellation.
  const run = (
    await pool.query<{ id: string }>(
      `INSERT INTO research_runs (run_kind, subject_entity_id, state, budgets, requested_by, started_at)
       VALUES ('dossier', $1, 'running', $2::jsonb, $3, now())
       RETURNING id`,
      [gameId, JSON.stringify(body.budgets ?? {}), ctx.principalId],
    )
  ).rows[0]!;

  // Broaden sources official-first (best-effort breadth), then recompose from the full ledger. The
  // expansion fetches run async on the lane; synthesize is idempotent on the ledger hash, so it
  // recomposes only when the ledger actually changed (a new source landing) — never a no-op version.
  let enqueuedSources = 0;
  try {
    const plan = await planExpansion(gameId);
    if (plan.length > 0) {
      const res = await enqueueExpansion(gameId, plan, {
        lane: 'manual',
        submittedBy: ctx.principalId,
      });
      enqueuedSources = res.enqueued.length;
    }
  } catch {
    // breadth is opportunistic; a recompose of the existing ledger still proceeds below.
  }
  const synth = await enqueueSynthesize(gameId, 'manual', { researchRunId: run.id });

  // The synchronous request work (enqueue) is done; mark the run completed_draft so it never sits
  // orphaned in 'running'. The drafted dossier version(s) land async on the lane (a new version a
  // human then approves) — the run's job is the dispatch, not the compose.
  await pool.query(
    `UPDATE research_runs SET state = 'completed_draft', ended_at = now(), updated_at = now() WHERE id = $1`,
    [run.id],
  );

  return ok(
    {
      run_id: run.id,
      game_id: gameId,
      mode: body.mode,
      enqueued_sources: enqueuedSources,
      synthesize_job: synth.jobId,
    },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 4. GET /dossiers/{id} — versioned dossier (view over claims). §3.4.
// ----------------------------------------------------------------------------

export async function getDossier(
  ctx: RequestContext,
  id: string,
  _query?: { version?: number; include?: string[] },
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'dossier:read');
  if (denied) return denied;
  const row = (
    await pool.query(
      `SELECT id, game_id, version, status, dossier_json, verifier_report, approved_by, approved_at, generated_at
         FROM game_dossiers WHERE id = $1`,
      [id],
    )
  ).rows[0];
  if (!row) return fail({ code: 'NOT_FOUND', message: `No dossier '${id}'.` }, ctx.requestId);
  return ok(row, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 3b. GET /games — the tracked-game catalog (UI-spec §6.3). Each game carries its latest dossier's
// version/status (research state) + a claim count, so the UI can browse games → open the dossier or
// trigger research. beyond-spec (the spec lists per-game endpoints; this list view powers the UI).
// ----------------------------------------------------------------------------

export interface GamesQuery {
  q?: string;
  limit?: number;
}

export async function getGames(
  ctx: RequestContext,
  query: GamesQuery = {},
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'dossier:read');
  if (denied) return denied;
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
  const rows = (
    await pool.query(
      `SELECT e.id, e.canonical_name, e.external_ids, e.updated_at,
              (SELECT count(*) FROM claims c WHERE c.subject_entity_id = e.id)::text AS claim_count,
              gd.id AS dossier_id, gd.version AS dossier_version, gd.status AS dossier_status
         FROM entities e
         LEFT JOIN LATERAL (
           SELECT id, version, status FROM game_dossiers WHERE game_id = e.id ORDER BY version DESC LIMIT 1
         ) gd ON true
        WHERE e.entity_type = 'game'
          ${query.q ? "AND e.canonical_name ILIKE '%' || $2 || '%'" : ''}
        ORDER BY e.updated_at DESC
        LIMIT $1`,
      query.q ? [limit, query.q] : [limit],
    )
  ).rows;
  return ok({ games: rows, count: rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 4b. GET /games/{id}/dossier — the latest (or a specific version) dossier for a game. The Dossier
// View UI routes by game id; the spec's GET /dossiers/{id} is by the dossier row id. (beyond-spec.)
// ----------------------------------------------------------------------------

export async function getDossierForGame(
  ctx: RequestContext,
  gameId: string,
  query: { version?: number } = {},
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'dossier:read');
  if (denied) return denied;
  const row = (
    await pool.query(
      `SELECT id, game_id, version, status, dossier_json, verifier_report, approved_by, approved_at, generated_at
         FROM game_dossiers
        WHERE game_id = $1 ${query.version ? 'AND version = $2' : ''}
        ORDER BY version DESC
        LIMIT 1`,
      query.version ? [gameId, query.version] : [gameId],
    )
  ).rows[0];
  if (!row) {
    return fail({ code: 'NOT_FOUND', message: `No dossier for game '${gameId}'.` }, ctx.requestId);
  }
  return ok(row, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 5. POST /dossiers/{id}/approve — promote draft/version/fields to CANONICAL. §3.5. (canonical write)
// ----------------------------------------------------------------------------

export interface ApproveDossierBody {
  version: number;
  scope: 'whole_version' | 'fields';
  field_paths?: string[];
  rationale?: string;
  override_verifier_blockers?: { finding_ids: string[]; reason: string };
}

export async function postApproveDossier(
  ctx: RequestContext,
  id: string,
  body: ApproveDossierBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'dossier:approve');
  if (denied) return denied;
  const row = (
    await pool.query<{
      game_id: string;
      version: number;
      status: string;
      verifier_report: { approval_blockers?: unknown[] } | null;
    }>(`SELECT game_id, version, status, verifier_report FROM game_dossiers WHERE id = $1`, [id])
  ).rows[0];
  if (!row) return fail({ code: 'NOT_FOUND', message: `No dossier '${id}'.` }, ctx.requestId);

  // §3.5 #1: refuse approval while the verifier has open blockers, unless an explicit override.
  const blockers = row.verifier_report?.approval_blockers ?? [];
  const override = body.override_verifier_blockers;
  if (blockers.length > 0 && !override) {
    return fail(
      {
        code: 'POLICY_BLOCKED',
        message: `Verifier has ${blockers.length} open blocker(s); resolve them or override with a reason.`,
      },
      ctx.requestId,
    );
  }

  // Canonical write (§19.1): supersede the prior approved version, approve this one, audit, promote
  // its claims. TODO(P6): wrap in one DB transaction on the pg-server path; on the embedded single-
  // connection DB these run sequentially against the one connection.
  await pool.query(
    `UPDATE game_dossiers SET status = 'superseded', updated_at = now()
      WHERE game_id = $1 AND status = 'approved' AND id <> $2`,
    [row.game_id, id],
  );
  await pool.query(
    `UPDATE game_dossiers SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`,
    [id, ctx.principalId],
  );
  await pool.query(
    `INSERT INTO audit_log (action, actor, target_kind, target_id, after, reason)
     VALUES ('approval', $1, 'dossier', $2, $3::jsonb, $4)`,
    [
      ctx.principalId,
      id,
      JSON.stringify({ status: 'approved', version: row.version, overridden: !!override }),
      body.rationale ?? override?.reason ?? null,
    ],
  );
  // Promote the dossier's claims to canonical — but NEVER a claim that is on an OPEN contradiction edge.
  // Two sources that disagree on a value cannot both be canonical truth; even when the dossier is
  // approved via override (the human accepts the dossier despite the open blocker), the specific
  // contradicting claims stay 'proposed' until the human resolves the contradiction in claim/finding
  // review (non-negotiable #1/#4 — agents propose, humans approve the SPECIFIC resolution). Without this
  // exclusion a blanket approve blessed a contradicted claim into citeable canonical evidence (review HIGH).
  await pool.query(
    `UPDATE claims SET state = 'approved', last_verified_at = now(), updated_at = now()
      WHERE subject_entity_id = $1 AND state IN ('proposed', 'supported')
        AND id NOT IN (
          SELECT claim_id FROM claim_contradictions WHERE status = 'open'
          UNION
          SELECT contradicts_claim_id FROM claim_contradictions WHERE status = 'open'
        )`,
    [row.game_id],
  );

  return ok(
    { id, status: 'approved', version: row.version, overridden: !!override },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 6. POST /claims/{id}/review — approve/reject/mark_na/request_source/refresh. §3.6. (canonical write)
// ----------------------------------------------------------------------------

export interface ReviewClaimBody {
  action: 'approve' | 'reject' | 'mark_na' | 'request_source' | 'refresh';
  na_reason?: NaReason; // required when action='mark_na'
  reason?: string; // required for 'reject'
  source_query?: string; // hint for 'request_source'
}

/** Mark the open verifier findings that back a claim's (game, field) as resolved after a human review. */
async function resolveFindingsForClaim(
  entityId: string | null,
  fieldPath: string | null,
): Promise<number> {
  if (!entityId || !fieldPath) return 0;
  const res = await pool.query<{ id: string }>(
    `UPDATE verifier_findings vf
        SET status = 'resolved'
       FROM verifier_reports vr
       JOIN game_dossiers gd ON gd.id = vr.dossier_id
      WHERE vf.verifier_report_id = vr.id
        AND vf.status = 'open'
        AND vf.field_path = $2
        AND gd.game_id = $1
      RETURNING vf.id`,
    [entityId, fieldPath],
  );
  return res.rows.length;
}

/**
 * Count OPEN critical/high verifier findings that block approving a claim — by its (game, field) AND
 * by the claim id directly. The claim-id branch is essential for CONTRADICTION findings: those carry
 * field_path = NULL (a contradiction is cross-field) but ARE stamped with the contradicting claim's id
 * (verifier.ts), so a field-only match would miss them and let a contradicted claim be approved with no
 * override (review MED). Either branch counts a row once.
 */
async function openBlockersForField(
  entityId: string | null,
  fieldPath: string | null,
  claimId?: string | null,
): Promise<number> {
  if (!entityId) return 0;
  const res = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM verifier_findings vf
       JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
       JOIN game_dossiers gd ON gd.id = vr.dossier_id
      WHERE vf.status = 'open'
        AND gd.game_id = $1
        AND vf.severity IN ('critical', 'high')
        AND (
          ($2::text IS NOT NULL AND vf.field_path = $2)
          OR ($3::uuid IS NOT NULL AND vf.claim_id = $3::uuid)
        )`,
    [entityId, fieldPath, claimId ?? null],
  );
  return Number(res.rows[0]?.n ?? '0');
}

export async function postReviewClaim(
  ctx: RequestContext,
  id: string,
  body: ReviewClaimBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'claim:review');
  if (denied) return denied;

  const claim = (
    await pool.query<{
      id: string;
      subject_entity_id: string | null;
      field_path: string | null;
      state: string;
    }>(`SELECT id, subject_entity_id, field_path, state FROM claims WHERE id = $1`, [id])
  ).rows[0];
  if (!claim) return fail({ code: 'NOT_FOUND', message: `No claim '${id}'.` }, ctx.requestId);

  // Each action is a canonical write or a queued re-research; all write an audit record (PR-009).
  switch (body.action) {
    case 'approve': {
      // §3.6: approval requires adequate evidence — refuse while the field has open critical/high
      // verifier findings, UNLESS the reviewer supplies an explicit override reason (mirrors the
      // dossier-approval override contract, handlers.ts postApproveDossier). This stops "approve" from
      // being a silent backdoor that clears the verifier's blockers without addressing them.
      const blockers = await openBlockersForField(
        claim.subject_entity_id,
        claim.field_path,
        claim.id,
      );
      const overriding = blockers > 0;
      if (overriding && !body.reason) {
        return fail(
          {
            code: 'POLICY_BLOCKED',
            message: `Field has ${blockers} open critical/high verifier finding(s); resolve them (request_source/refresh) or approve with an override reason.`,
          },
          ctx.requestId,
        );
      }
      await pool.query(
        `UPDATE claims SET state = 'approved', last_verified_at = now(), updated_at = now() WHERE id = $1`,
        [id],
      );
      const resolved = await resolveFindingsForClaim(claim.subject_entity_id, claim.field_path);
      await recordAudit(overriding ? 'override' : 'approval', ctx.principalId, {
        targetKind: 'claim',
        targetId: id,
        after: { state: 'approved', overridden: overriding },
        reason: body.reason ?? 'claim approved',
      });
      return ok(
        {
          id,
          action: 'approve',
          state: 'approved',
          findings_resolved: resolved,
          overridden: overriding,
        },
        { request_id: ctx.requestId },
      );
    }
    case 'reject': {
      if (!body.reason) {
        return fail(
          { code: 'VALIDATION', message: "action 'reject' requires a reason." },
          ctx.requestId,
        );
      }
      await pool.query(`UPDATE claims SET state = 'rejected', updated_at = now() WHERE id = $1`, [
        id,
      ]);
      // Rejecting one side of a contradiction RESOLVES the conflict (the human picked the survivor), so
      // close every open edge that references this claim. Without this, the contradiction stayed open:
      // its still-valid partner could never be promoted (postApproveDossier excludes both sides of an
      // open edge) and a re-verify re-flagged the now-rejected claim (review MED). The contradiction
      // findings carry field_path=NULL, so resolveFindingsForClaim (field-keyed) cannot close them.
      const closedEdges = await pool.query<{ id: string }>(
        `UPDATE claim_contradictions SET status = 'resolved'
          WHERE status = 'open' AND (claim_id = $1 OR contradicts_claim_id = $1)
          RETURNING id`,
        [id],
      );
      // Also resolve the open critical/high contradiction FINDINGS stamped with this claim id.
      await pool.query(
        `UPDATE verifier_findings SET status = 'resolved'
          WHERE status = 'open' AND claim_id = $1`,
        [id],
      );
      const resolved =
        (await resolveFindingsForClaim(claim.subject_entity_id, claim.field_path)) +
        closedEdges.rows.length;
      // No reason column on claims (§3.8 keeps history in claim_versions/audit) — record it in the
      // audit so the rejection (and why) is durable and re-proposal loops are traceable.
      await recordAudit('canonical_change', ctx.principalId, {
        targetKind: 'claim',
        targetId: id,
        after: { state: 'rejected' },
        reason: body.reason,
      });
      return ok(
        { id, action: 'reject', state: 'rejected', findings_resolved: resolved },
        {
          request_id: ctx.requestId,
        },
      );
    }
    case 'mark_na': {
      if (!body.na_reason) {
        return fail(
          { code: 'VALIDATION', message: "action 'mark_na' requires an na_reason." },
          ctx.requestId,
        );
      }
      // §2 NA invariants (ck_na_reason / ck_na_value): confidence='na' iff na_reason set, value NULL.
      await pool.query(
        `UPDATE claims
            SET confidence = 'na', na_reason = $2, normalized_value = NULL, last_verified_at = now(), updated_at = now()
          WHERE id = $1`,
        [id, body.na_reason],
      );
      const resolved = await resolveFindingsForClaim(claim.subject_entity_id, claim.field_path);
      await recordAudit('canonical_change', ctx.principalId, {
        targetKind: 'claim',
        targetId: id,
        after: { confidence: 'na', na_reason: body.na_reason },
        reason: body.reason ?? `marked NA (${body.na_reason})`,
      });
      return ok(
        { id, action: 'mark_na', na_reason: body.na_reason, findings_resolved: resolved },
        {
          request_id: ctx.requestId,
        },
      );
    }
    case 'request_source': {
      // Broaden evidence on the VERIFIER-BLOCKING lane (§19.2) so a needs-more-evidence finding is
      // chased without preempting the user's manual captures. Activates the Source Expansion agent.
      if (!claim.subject_entity_id) {
        return fail(
          { code: 'VALIDATION', message: 'claim has no resolved game to expand sources for.' },
          ctx.requestId,
        );
      }
      let enqueued = 0;
      const plan = await planExpansion(claim.subject_entity_id);
      if (plan.length > 0) {
        const res = await enqueueExpansion(claim.subject_entity_id, plan, {
          lane: 'verifier_blocking',
          submittedBy: ctx.principalId,
        });
        enqueued = res.enqueued.length;
      }
      await recordAudit('canonical_change', ctx.principalId, {
        targetKind: 'claim',
        targetId: id,
        after: { action: 'request_source', enqueued },
        reason: body.source_query ?? 'requested additional sources',
      });
      return ok(
        { id, action: 'request_source', enqueued_sources: enqueued },
        {
          request_id: ctx.requestId,
        },
      );
    }
    case 'refresh': {
      // Re-fetch the claim's source on the scheduled_refresh lane — a NEW observation, never an
      // overwrite (§19.1). Activates the Refresh Agent. seq = requestId keeps it deterministic.
      const res = await refreshClaim(id, ctx.requestId);
      await recordAudit('canonical_change', ctx.principalId, {
        targetKind: 'claim',
        targetId: id,
        after: { action: 'refresh', enqueued: res.enqueued },
        reason: 'requested refresh',
      });
      return ok(
        { id, action: 'refresh', enqueued_refreshes: res.enqueued },
        {
          request_id: ctx.requestId,
        },
      );
    }
    default:
      return fail(
        { code: 'VALIDATION', message: `Unknown review action '${String(body.action)}'.` },
        ctx.requestId,
      );
  }
}

// ----------------------------------------------------------------------------
// 6b. POST /verifier-findings/{id}/resolve — resolve a finding by ITS id (PR-004). The claim-review
// path resolves field-scoped findings, but a CONTRADICTION finding has field_path=null, so it can
// only be cleared here: resolving it (with a reason) also closes the open claim_contradictions edges
// for that game. A human override of a verifier blocker is audited (agents propose; humans approve).
// ----------------------------------------------------------------------------

export interface ResolveFindingBody {
  reason: string;
}

export async function postResolveFinding(
  ctx: RequestContext,
  findingId: string,
  body: ResolveFindingBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'claim:review');
  if (denied) return denied;
  if (!body.reason) {
    return fail({ code: 'VALIDATION', message: 'a resolution reason is required.' }, ctx.requestId);
  }
  const f = (
    await pool.query<{
      id: string;
      finding_type: string;
      status: string;
      claim_id: string | null;
      game_id: string;
    }>(
      `SELECT vf.id, vf.finding_type, vf.status, vf.claim_id, gd.game_id
         FROM verifier_findings vf
         JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
         JOIN game_dossiers gd ON gd.id = vr.dossier_id
        WHERE vf.id = $1`,
      [findingId],
    )
  ).rows[0];
  if (!f) return fail({ code: 'NOT_FOUND', message: `No finding '${findingId}'.` }, ctx.requestId);
  // Idempotent: a finding already resolved is a no-op (no duplicate override audit on a re-POST).
  if (f.status !== 'open') {
    return ok(
      { id: findingId, status: f.status, finding_type: f.finding_type, closed_contradictions: 0 },
      { request_id: ctx.requestId, idempotent: true },
    );
  }

  await pool.query(
    `UPDATE verifier_findings SET status = 'resolved' WHERE id = $1 AND status = 'open'`,
    [findingId],
  );

  // A contradiction finding is backed by a SPECIFIC claim_contradictions edge (field_path is null on
  // the finding, but the verifier stamps the edge's claim_id). Close ONLY that edge — never the game's
  // other contradictions, which each have their own finding a human must resolve separately. (Legacy
  // findings with no stamped claim_id fall back to the game scope.)
  let closedContradictions = 0;
  if (f.finding_type === 'contradiction') {
    const r = f.claim_id
      ? await pool.query<{ claim_id: string }>(
          `UPDATE claim_contradictions
              SET status = 'resolved'
            WHERE status = 'open' AND (claim_id = $1 OR contradicts_claim_id = $1)
            RETURNING claim_id`,
          [f.claim_id],
        )
      : await pool.query<{ claim_id: string }>(
          `UPDATE claim_contradictions
              SET status = 'resolved'
            WHERE status = 'open'
              AND claim_id IN (SELECT id FROM claims WHERE subject_entity_id = $1)
            RETURNING claim_id`,
          [f.game_id],
        );
    closedContradictions = r.rows.length;
  }

  await recordAudit('override', ctx.principalId, {
    targetKind: 'verifier_finding',
    targetId: findingId,
    after: {
      status: 'resolved',
      finding_type: f.finding_type,
      closed_contradictions: closedContradictions,
    },
    reason: body.reason,
  });
  return ok(
    {
      id: findingId,
      status: 'resolved',
      finding_type: f.finding_type,
      closed_contradictions: closedContradictions,
    },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 6c. GET /jobs/summary — live worker-job counts for the global activity indicator (§19.2). Cheap
// aggregate so the shell can show real "N active · M queued" instead of a hardcoded placeholder.
// ----------------------------------------------------------------------------

export async function getJobsSummary(ctx: RequestContext): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'source:read');
  if (denied) return denied;
  const rows = (
    await pool.query<{ status: string; n: string }>(
      `SELECT status, count(*)::text AS n FROM worker_jobs GROUP BY status`,
    )
  ).rows;
  const by: Record<string, number> = {};
  for (const r of rows) by[r.status] = Number(r.n);
  return ok(
    {
      active: by.active ?? 0,
      queued: by.queued ?? 0,
      paused: by.paused_gate ?? 0,
      failed: (by.failed_terminal ?? 0) + (by.dead_letter ?? 0),
      by,
    },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 7. GET /verifier-queue — unresolved findings (PR-004). §3.7.
// ----------------------------------------------------------------------------

export interface VerifierQueueQuery {
  status?: string[];
  entity_id?: string;
  dossier_id?: string;
  project_id?: string;
  sort?: 'severity' | 'stale_after' | 'first_seen_at';
  cursor?: string;
  limit?: number;
}

export async function getVerifierQueue(
  ctx: RequestContext,
  query: VerifierQueueQuery,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'verifier:read');
  if (denied) return denied;
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const rows = (
    await pool.query(
      `SELECT vf.id, vf.finding_type, vf.field_path, vf.severity, vf.explanation,
              vf.recommended_action, vf.status, gd.id AS dossier_id, gd.game_id
         FROM verifier_findings vf
         JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
         JOIN game_dossiers gd ON gd.id = vr.dossier_id
        WHERE vf.status = 'open'
        ORDER BY CASE vf.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                 vf.created_at
        LIMIT $1`,
      [limit],
    )
  ).rows;
  return ok({ findings: rows, count: rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 7b. GET /projects + POST /projects — the internal-project registry (UI-spec §6.9). Register a
// local engine project (read-only root), then index it (§3.8) to populate the asset/code catalogs.
// ----------------------------------------------------------------------------

export async function getProjects(ctx: RequestContext): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'asset:read');
  if (denied) return denied;
  const rows = (
    await pool.query(
      `SELECT p.id, p.name, p.slug, p.engine, p.local_path, p.description, p.default_boundary, p.updated_at,
              (SELECT count(*) FROM assets a WHERE a.project_id = p.id)::text AS asset_count,
              (SELECT count(*) FROM code_blocks c WHERE c.project_id = p.id)::text AS code_count
         FROM projects p
        ORDER BY p.updated_at DESC`,
    )
  ).rows;
  return ok({ projects: rows, count: rows.length }, { request_id: ctx.requestId });
}

export interface RegisterProjectBody {
  name: string;
  engine?: 'godot' | 'unity' | 'roblox' | 'other';
  local_path?: string;
  description?: string;
}

export async function registerProject(
  ctx: RequestContext,
  body: RegisterProjectBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'index:run');
  if (denied) return denied;
  const name = (body.name ?? '').trim();
  if (!name) {
    return fail({ code: 'VALIDATION', message: 'project name is required.' }, ctx.requestId);
  }
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';
  // CREATE-ONLY: a "register" must never silently overwrite an existing project (and silently
  // repoint its indexed local_path). On a slug collision we refuse with a clear VALIDATION instead of
  // upserting — the user renames or edits the existing project deliberately. (slug is UNIQUE.)
  const row = (
    await pool.query<{ id: string }>(
      `INSERT INTO projects (name, slug, engine, local_path, description)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id`,
      [name, slug, body.engine ?? null, body.local_path ?? null, body.description ?? null],
    )
  ).rows[0];
  if (!row) {
    return fail(
      {
        code: 'VALIDATION',
        message: `A project named '${name}' (slug '${slug}') already exists. Use a distinct name.`,
      },
      ctx.requestId,
    );
  }
  await recordAudit('canonical_change', ctx.principalId, {
    targetKind: 'project',
    targetId: row.id,
    after: { name, slug, engine: body.engine ?? null },
    reason: 'register project',
  });
  return ok({ id: row.id, name, slug, created: true }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 7c. POST /projects/{id}/link — run the Asset/Code Linker (PR-006): match a tracked game's claims to
// this project's indexed code by capability, PROPOSING inspiration edges (humans approve them in the
// Inspiration Graph) + recording missing capabilities. This is how an external game becomes a visible
// inspiration edge on a real indexed project (P10).
// ----------------------------------------------------------------------------

export interface LinkProjectBody {
  game_id: string;
}

export async function postLinkProject(
  ctx: RequestContext,
  projectId: string,
  body: LinkProjectBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'index:run');
  if (denied) return denied;
  if (!body.game_id) {
    return fail({ code: 'VALIDATION', message: 'game_id is required.' }, ctx.requestId);
  }
  const proj = (await pool.query(`SELECT id FROM projects WHERE id = $1`, [projectId])).rows[0];
  if (!proj)
    return fail({ code: 'NOT_FOUND', message: `No project '${projectId}'.` }, ctx.requestId);
  const game = (
    await pool.query(`SELECT id FROM entities WHERE id = $1 AND entity_type = 'game'`, [
      body.game_id,
    ])
  ).rows[0];
  if (!game) {
    return fail({ code: 'NOT_FOUND', message: `No game '${body.game_id}'.` }, ctx.requestId);
  }
  // Proposes edges only (agents propose; humans approve in the Inspiration Graph). Audited as the
  // human-triggered analysis it is.
  const result = await runAssetCodeLinker(body.game_id, projectId);
  await recordAudit('canonical_change', ctx.principalId, {
    targetKind: 'project',
    targetId: projectId,
    after: {
      game_id: body.game_id,
      edges_proposed: result.edgesProposed.length,
      missing_capabilities: result.missingCapabilities.length,
    },
    reason: 'link inspiration (asset/code linker)',
  });
  return ok(
    {
      project_id: projectId,
      game_id: body.game_id,
      edges_proposed: result.edgesProposed.length,
      implied_capabilities: result.impliedCapabilities,
      missing_capabilities: result.missingCapabilities,
    },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 8. POST /projects/{id}/index — schedule read-only, hash-based index run. §3.8. (indexed metadata)
// ----------------------------------------------------------------------------

export interface IndexProjectBody {
  root_path: string;
  engine?: 'godot' | 'unity' | 'roblox' | 'auto';
  mode: 'full' | 'incremental';
  ignore_patterns?: string[];
  data_boundary?: 'local_only' | 'metadata_only' | 'summaries_allowed';
  run_secret_scan?: boolean; // default true (13-security §6.2)
}

export async function postIndexProject(
  ctx: RequestContext,
  projectId: string,
  _body: IndexProjectBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'index:run');
  if (denied) return denied;
  const proj = (
    await pool.query<{ local_path: string | null }>(
      `SELECT local_path FROM projects WHERE id = $1`,
      [projectId],
    )
  ).rows[0];
  if (!proj)
    return fail({ code: 'NOT_FOUND', message: `No project '${projectId}'.` }, ctx.requestId);
  if (!proj.local_path) {
    return fail(
      { code: 'VALIDATION', message: 'Project has no registered local_path to index.' },
      ctx.requestId,
    );
  }
  // Read-only index in-process (PR-005). Secret scan runs in the walk; boundary stays the project's
  // own (default local_only). The result is metadata/summaries only — never a raw upload.
  const result = await indexProject(projectId, proj.local_path);
  return ok(result, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 9. GET /assets — search/filter the asset catalog. §3.9.
// ----------------------------------------------------------------------------

export interface AssetsQuery {
  q?: string;
  engine?: string;
  asset_type?: string;
  license?: string;
  tags?: string[];
  project_id?: string;
  linked_mechanic?: string;
  has_preview?: boolean;
  sort?: 'relevance' | 'last_indexed_at';
  cursor?: string;
  limit?: number;
}

export async function getAssets(
  ctx: RequestContext,
  query: AssetsQuery,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'asset:read');
  if (denied) return denied;
  // Exact filters (engine/tag/project) + full-text over path/notes/tags (12-api-spec §3.9).
  const rows = await catalogGetAssets({
    ...(query.project_id ? { projectId: query.project_id } : {}),
    ...(query.engine ? { engine: query.engine } : {}),
    ...(query.tags?.[0] ? { tag: query.tags[0] } : {}),
    ...(query.q ? { query: query.q } : {}),
    ...(query.limit ? { limit: query.limit } : {}),
  });
  return ok({ assets: rows, count: rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 10. GET /code-blocks — search/filter reusable code. §3.10.
// ----------------------------------------------------------------------------

export interface CodeBlocksQuery {
  q?: string;
  engine?: string;
  language?: string;
  module_name?: string;
  symbol?: string;
  reusable_pattern?: string;
  project_id?: string;
  linked_mechanic?: string;
  tests_present?: boolean;
  include?: string[]; // 'dependency_graph'
  cursor?: string;
  limit?: number;
}

export async function getCodeBlocks(
  ctx: RequestContext,
  query: CodeBlocksQuery,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'code:read');
  if (denied) return denied;
  // Exact filters (engine/project) + full-text over module_name/summary/reusable_pattern (§3.10).
  const rows = await catalogGetCodeBlocks({
    ...(query.project_id ? { projectId: query.project_id } : {}),
    ...(query.engine ? { engine: query.engine } : {}),
    ...(query.q ? { query: query.q } : {}),
    ...(query.limit ? { limit: query.limit } : {}),
  });
  return ok({ code_blocks: rows, count: rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 11. GET /market/signals — sourced, fresh, confidence-bearing signals (PR-007). §3.11.
// ----------------------------------------------------------------------------

export interface MarketSignalsQuery {
  entity_id?: string;
  game_id?: string;
  signal_class?: string[];
  since?: string;
  include_stale?: boolean;
  confidence_min?: string;
  comparable_to?: string;
  cursor?: string;
  limit?: number;
}

export async function getMarketSignals(
  ctx: RequestContext,
  query: MarketSignalsQuery,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'market:read');
  if (denied) return denied;
  const entityId = query.entity_id ?? query.game_id;
  if (!entityId) {
    return fail(
      { code: 'VALIDATION', message: 'entity_id (or game_id) is required.' },
      ctx.requestId,
    );
  }
  // Every signal carries source/freshness/confidence (humility). Private own-app analytics are
  // included ONLY when the caller holds analytics:private:read (the §10/§20 data wall) — enforced in
  // the service. NA/policy-absent values return value:null + na_reason, never invented numbers.
  const signals = await marketGetSignals(entityId, {
    scopes: ctx.scopes,
    includeStale: query.include_stale ?? true,
  });
  return ok({ signals, count: signals.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 12. POST /settings/providers — configure adapters + keys via keychain (PR-008). §3.12. (canonical config)
// ----------------------------------------------------------------------------

export interface ConfigureProviderBody {
  provider: 'claude' | 'openai' | string;
  enabled: boolean;
  is_default?: boolean;
  api_key?: string; // accepted ONCE, forwarded to keychain, NEVER stored/echoed (13-security §2)
  rotate_key?: boolean;
  endpoint?: string;
  models?: { synthesis?: string; verifier?: string; embeddings?: string };
  rate_limits?: { rpm?: number; tpm?: number; max_cost_usd_day?: number };
  source_policies?: Record<string, unknown>;
}

export async function postConfigureProvider(
  ctx: RequestContext,
  body: ConfigureProviderBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'admin:providers');
  if (denied) return denied;

  // The raw api_key is NEVER stored/echoed (13-security §2.1). In production the Rust core writes it
  // to the OS keychain under this handle; Postgres holds ONLY the handle.
  const secretRef = `keychain://provider/${body.provider}`;
  const rotating = Boolean(body.api_key) || Boolean(body.rotate_key);

  await pool.query(
    `INSERT INTO provider_settings (provider_key, display_name, enabled, is_fallback, default_model, config, secret_ref, rate_limits, rotated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)
     ON CONFLICT (provider_key) DO UPDATE
       SET display_name = EXCLUDED.display_name, enabled = EXCLUDED.enabled, is_fallback = EXCLUDED.is_fallback,
           default_model = EXCLUDED.default_model, config = EXCLUDED.config, rate_limits = EXCLUDED.rate_limits,
           rotated_at = COALESCE(EXCLUDED.rotated_at, provider_settings.rotated_at), updated_at = now()`,
    [
      body.provider,
      body.provider, // display_name default = key (Admin UI can set a friendlier one)
      body.enabled,
      body.is_default === false, // a non-default provider is the fallback (Claude-first stays priority 0)
      body.models?.synthesis ?? null,
      JSON.stringify({
        models: body.models ?? {},
        endpoint: body.endpoint ?? null,
        source_policies: body.source_policies ?? {},
      }),
      secretRef,
      JSON.stringify(body.rate_limits ?? {}),
      rotating ? new Date().toISOString() : null,
    ],
  );

  await recordAudit('provider_setting_change', ctx.principalId, {
    targetKind: 'provider_settings',
    after: { provider: body.provider, enabled: body.enabled, secret_ref: secretRef },
    reason: `configure provider ${body.provider}`,
  });
  if (rotating) {
    await recordAudit('secret_rotation', ctx.principalId, {
      targetKind: 'provider_settings',
      reason: `rotate ${body.provider} key (handle ${secretRef})`,
    });
  }

  // Response redacts all secrets — only the keychain handle is ever surfaced (§2.1).
  return ok(
    { provider: body.provider, enabled: body.enabled, secret_ref: secretRef, rotated: rotating },
    { request_id: ctx.requestId },
  );
}

// ----------------------------------------------------------------------------
// 12b. GET /inspiration-edges — the inspiration graph (UI-spec §6.6): external→internal edges with
// evidence + approval state. Powers the approve/reject + ethical-note-gate UI (PR-006).
// ----------------------------------------------------------------------------

export async function getInspirationEdges(
  ctx: RequestContext,
  query: { status?: string; limit?: number } = {},
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'dossier:read');
  if (denied) return denied;
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
  const rows = (
    await pool.query(
      `SELECT id, from_kind, from_id, to_kind, to_id, edge_type, rationale, ethical_note,
              evidence_claim_ids, confidence, status, created_at
         FROM inspiration_edges
        ${query.status ? 'WHERE status = $2' : ''}
        ORDER BY created_at DESC
        LIMIT $1`,
      query.status ? [limit, query.status] : [limit],
    )
  ).rows;
  return ok({ edges: rows, count: rows.length }, { request_id: ctx.requestId });
}

// ----------------------------------------------------------------------------
// 13. POST /inspiration-edges/{id}/review — approve/reject an inspiration edge (PR-006). (canonical)
// A CLOSE structural borrow is refused without an ethical adaptation note (P4-T7, §19.1).
// ----------------------------------------------------------------------------

export interface ReviewEdgeBody {
  action: 'approve' | 'reject';
  ethical_note?: string; // required to approve a close (borrow_structurally) edge
  reason?: string; // required for reject
}

export async function postReviewInspirationEdge(
  ctx: RequestContext,
  edgeId: string,
  body: ReviewEdgeBody,
): Promise<ApiResponse<unknown>> {
  const denied = requireScope(ctx, 'inspiration:approve');
  if (denied) return denied;
  if (body.action === 'reject') {
    await rejectInspirationEdge(edgeId, ctx.principalId, body.reason ?? 'rejected');
    return ok({ id: edgeId, status: 'rejected' }, { request_id: ctx.requestId });
  }
  const result = await approveInspirationEdge(
    edgeId,
    ctx.principalId,
    body.ethical_note ? { ethicalNote: body.ethical_note } : {},
  );
  if (!result.ok) {
    return fail(
      {
        code: result.error?.code ?? 'POLICY_BLOCKED',
        message: result.error?.message ?? 'approval blocked',
      },
      ctx.requestId,
    );
  }
  return ok({ id: edgeId, status: 'approved' }, { request_id: ctx.requestId });
}

/**
 * Endpoint registry — the logical {method, path} -> handler map the IPC router uses
 * (12-api-spec §1). Path params are resolved by the router before dispatch; here we keep the
 * canonical list so the future HTTP adapter is a thin router with no contract change.
 */
export const API_ENDPOINTS = [
  { method: 'POST', path: '/sources', handler: 'postSources' },
  { method: 'GET', path: '/sources/{id}', handler: 'getSource' },
  { method: 'POST', path: '/games/{id}/research', handler: 'postResearch' },
  { method: 'GET', path: '/dossiers/{id}', handler: 'getDossier' },
  { method: 'POST', path: '/dossiers/{id}/approve', handler: 'postApproveDossier' },
  { method: 'POST', path: '/claims/{id}/review', handler: 'postReviewClaim' },
  { method: 'GET', path: '/verifier-queue', handler: 'getVerifierQueue' },
  { method: 'POST', path: '/projects/{id}/index', handler: 'postIndexProject' },
  { method: 'GET', path: '/assets', handler: 'getAssets' },
  { method: 'GET', path: '/code-blocks', handler: 'getCodeBlocks' },
  { method: 'GET', path: '/market/signals', handler: 'getMarketSignals' },
  { method: 'POST', path: '/inspiration-edges/{id}/review', handler: 'postReviewInspirationEdge' },
  { method: 'POST', path: '/settings/providers', handler: 'postConfigureProvider' },
] as const;
