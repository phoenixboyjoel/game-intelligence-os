/**
 * Data-boundary guard — the single egress chokepoint that runs BEFORE any provider/external call.
 *
 * Source: 13-security-privacy-terms.md §4 (the five levels, the min-of-source-and-project rule,
 * the pre-flight gate) and §4.4 (assertEgressAllowed). 12-api-spec §2.2 makes this a hard,
 * not-advisory gate the API owns. PR-008 guarantees there is exactly one egress path to instrument.
 *
 * This module is REAL (not a stub): the ordering ladder, effective-boundary computation, the
 * payload-kind -> required-level mapping, and the violation -> NA-reason mapping are all
 * implemented. What is stubbed is only the DB lookup of a specific source's/project's configured
 * boundary (TODO: read `data_boundaries` / `source_items.privacy_mode` / `projects.default_boundary`).
 */
// CROSS-PACKAGE CONTRACT: the data-boundary level *type* is owned by @gios/shared (zod enum +
// emitted JSON Schema). We import only the type — the natural shared contract per CLAUDE.md.
// The ORDERED ladder (which level is more restrictive) is an enforcement detail that
// 13-security §4.3 places in packages/core, so it lives here, not in shared.
import type { DataBoundaryLevel } from '@gios/shared';
import { pool } from '../db/pool.js';

/**
 * The ordered ladder, lowest (most restrictive) -> highest (13-security §4.1, ordinal 0..4).
 * `satisfies` ties it to the shared type so it cannot drift from @gios/shared's enum members:
 * if shared adds/removes/renames a level, this array fails to compile until reconciled.
 */
const ORDER = [
  'local_only',
  'metadata_only',
  'summaries_allowed',
  'external_model_allowed',
  'full_upload_allowed',
] as const satisfies readonly DataBoundaryLevel[];

/** What kind of content is about to leave the machine (13-security §4.4 PayloadDescriptor.kind). */
export type PayloadKind = 'metadata' | 'summary' | 'verbatim_text' | 'raw_file';

/** NA reason codes relevant to boundary violations (02 correctness model; 13-security §4.1). */
export type NaReason =
  | 'NA_UNKNOWN'
  | 'NA_NOT_APPLICABLE'
  | 'NA_PERMISSION_REQUIRED'
  | 'NA_RATE_LIMITED'
  | 'NA_BLOCKED_BY_TERMS'
  | 'NA_SOURCE_CONFLICT'
  | 'NA_USER_PRIVATE';

/** The minimum boundary level each payload kind requires (13-security §4.4 requiredLevelFor). */
const REQUIRED_LEVEL_FOR: Record<PayloadKind, DataBoundaryLevel> = {
  metadata: 'metadata_only', // ordinal 1
  summary: 'summaries_allowed', // ordinal 2
  verbatim_text: 'external_model_allowed', // ordinal 3
  raw_file: 'full_upload_allowed', // ordinal 4
};

function ordinal(level: DataBoundaryLevel): number {
  const i = ORDER.indexOf(level);
  if (i < 0) throw new Error(`Unknown data boundary level: ${level}`);
  return i;
}

/**
 * Effective boundary = the MOST RESTRICTIVE (lower ordinal) of source and project (13-security §4.3).
 * Because boundaries are set both per-source and per-project (§15), conflicts resolve downward.
 */
export function effectiveBoundary(
  source: DataBoundaryLevel,
  project: DataBoundaryLevel,
): DataBoundaryLevel {
  // Math.min of two valid ordinals (0..4) is always a valid index into ORDER; assert to satisfy
  // noUncheckedIndexedAccess.
  return ORDER[Math.min(ordinal(source), ordinal(project))]!;
}

/** Map a blocked egress to the NA reason the dependent claim/field should carry (13-security §4.4). */
export function naReasonForBlock(effective: DataBoundaryLevel): NaReason {
  // local_only / metadata_only blocks of body content are a privacy fact, not a terms fact.
  return ordinal(effective) <= ordinal('summaries_allowed')
    ? 'NA_USER_PRIVATE'
    : 'NA_BLOCKED_BY_TERMS';
}

export interface EgressRequest {
  payload: {
    kind: PayloadKind;
    /** The sources whose content is being sent (each carries its own boundary). */
    sourceItemIds: string[];
    projectId?: string;
  };
  destination: 'external_model' | 'external_adapter';
}

/** Raised when egress would exceed the effective boundary. Converted to a state + NA, never a crash. */
export class BoundaryViolationError extends Error {
  readonly sourceItemId: string;
  readonly naReason: NaReason;
  readonly effective: DataBoundaryLevel;
  readonly attempted: PayloadKind;
  constructor(args: {
    sourceItemId: string;
    naReason: NaReason;
    effective: DataBoundaryLevel;
    attempted: PayloadKind;
  }) {
    super(
      `Egress blocked: source ${args.sourceItemId} is '${args.effective}' but '${args.attempted}' content was attempted.`,
    );
    this.name = 'BoundaryViolationError';
    this.sourceItemId = args.sourceItemId;
    this.naReason = args.naReason;
    this.effective = args.effective;
    this.attempted = args.attempted;
  }
}

/** Signals that a human gate must fire before this raw-file upload proceeds (13-security §4.4 / §7). */
export class HumanGateRequiredError extends Error {
  readonly scope = 'upload:external';
  readonly sourceItemId: string;
  constructor(sourceItemId: string) {
    super(
      `Human gate required ('upload:external') before raw-file egress of source ${sourceItemId}.`,
    );
    this.name = 'HumanGateRequiredError';
    this.sourceItemId = sourceItemId;
  }
}

function isLevel(v: unknown): v is DataBoundaryLevel {
  return typeof v === 'string' && (ORDER as readonly string[]).includes(v);
}

/**
 * Look up the configured boundary for a source: the most specific of an explicit `data_boundaries`
 * row (scope 'source_item') then `source_items.privacy_mode` (09-data-model §3.2). Fails CLOSED to
 * the local-only floor when the source is unknown (13-security §4.2 local-only posture).
 */
async function boundaryOfSource(sourceItemId: string): Promise<DataBoundaryLevel> {
  const override = (
    await pool.query<{ level: string }>(
      `SELECT level::text FROM data_boundaries WHERE scope_kind='source_item' AND scope_id=$1`,
      [sourceItemId],
    )
  ).rows[0];
  if (override && isLevel(override.level)) return override.level;
  const src = (
    await pool.query<{ privacy_mode: string }>(
      `SELECT privacy_mode::text FROM source_items WHERE id=$1`,
      [sourceItemId],
    )
  ).rows[0];
  if (src && isLevel(src.privacy_mode)) return src.privacy_mode;
  return 'local_only'; // fail-closed (unknown source ⇒ most restrictive)
}

/**
 * Look up the configured boundary for a project: an explicit `data_boundaries` row (scope 'project')
 * then `projects.default_boundary` (09-data-model §3.1, §10.2). An absent project is the least-
 * restrictive identity for the min() so it never tightens a public source's own setting.
 */
async function boundaryOfProject(projectId?: string): Promise<DataBoundaryLevel> {
  if (!projectId) return 'full_upload_allowed'; // identity element for min(); the source decides
  const override = (
    await pool.query<{ level: string }>(
      `SELECT level::text FROM data_boundaries WHERE scope_kind='project' AND scope_id=$1`,
      [projectId],
    )
  ).rows[0];
  if (override && isLevel(override.level)) return override.level;
  const proj = (
    await pool.query<{ default_boundary: string }>(
      `SELECT default_boundary::text FROM projects WHERE id=$1`,
      [projectId],
    )
  ).rows[0];
  if (proj && isLevel(proj.default_boundary)) return proj.default_boundary;
  return 'local_only'; // fail-closed for a known-but-unreadable project
}

/**
 * THE GATE. No agent, adapter, or provider call reaches the network without passing through this.
 * Throws BoundaryViolationError (caller converts source -> blocked_policy + claim -> NA) or
 * HumanGateRequiredError (caller pauses the job at paused_gate). Returns normally when allowed.
 *
 * 13-security §4.4 + §9: covered by the "Data-boundary enforcement" and "Private local code"
 * security tests — every level-violation must be blocked; effective = min(source, project).
 */
export async function assertEgressAllowed(req: EgressRequest): Promise<void> {
  const required = ordinal(REQUIRED_LEVEL_FOR[req.payload.kind]);
  const project = await boundaryOfProject(req.payload.projectId);

  for (const sourceItemId of req.payload.sourceItemIds) {
    const source = await boundaryOfSource(sourceItemId);
    const eff = effectiveBoundary(source, project);

    if (ordinal(eff) < required) {
      // TODO: audit.record({ kind: 'boundary_block', sourceItemId, eff, attempted: kind })
      // (13-security §8.1 audit_log boundary_block; also feeds 12-api-spec response na_reason).
      throw new BoundaryViolationError({
        sourceItemId,
        naReason: naReasonForBlock(eff),
        effective: eff,
        attempted: req.payload.kind,
      });
    }

    // Raw-file upload at the top level always requires an explicit, audited human gate (§4.4 / §7).
    if (req.payload.kind === 'raw_file' && eff === 'full_upload_allowed') {
      // TODO: check human_gate_decision for an existing 'approve'; if absent, raise to pause the job.
      throw new HumanGateRequiredError(sourceItemId);
    }
  }
}
