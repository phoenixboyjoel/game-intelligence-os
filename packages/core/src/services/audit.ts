/**
 * Audit log helper (Phase 6 — 13-security §8; PR-009). The append-only record of every canonical /
 * security-config change: approvals, overrides, provider-setting changes, secret rotations, policy
 * and data-boundary changes, merges, index runs. `audit_log` is never cascaded or deleted.
 *
 * Secrets never enter the audit (§15): callers pass keychain handles / redacted summaries, never key
 * material. The `action` set is the DB `audit_action` enum (migration 0002).
 */
import { pool } from '../db/pool.js';

export type AuditAction =
  | 'canonical_change'
  | 'approval'
  | 'override'
  | 'provider_setting_change'
  | 'policy_change'
  | 'secret_rotation'
  | 'merge'
  | 'index_run'
  | 'data_boundary_change';

export interface AuditOptions {
  targetKind?: string;
  targetId?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
}

/** Append one audit record. Returns the new row id. Never store secret material in before/after. */
export async function recordAudit(
  action: AuditAction,
  actor: string,
  opts: AuditOptions = {},
): Promise<string> {
  const row = await pool.query<{ id: string }>(
    `INSERT INTO audit_log (action, actor, target_kind, target_id, before, after, reason)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
     RETURNING id::text AS id`,
    [
      action,
      actor,
      opts.targetKind ?? null,
      opts.targetId ?? null,
      opts.before !== undefined ? JSON.stringify(opts.before) : null,
      opts.after !== undefined ? JSON.stringify(opts.after) : null,
      opts.reason ?? null,
    ],
  );
  return row.rows[0]!.id;
}
