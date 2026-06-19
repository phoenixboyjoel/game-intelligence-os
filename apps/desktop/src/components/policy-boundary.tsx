/**
 * policy-boundary.tsx — Critical Trust UI element 6 (UI-spec §2).
 * Shows the active data boundary for the source/project (§15 levels) plus any
 * platform/terms note (source_items.policy_notes JSONB). Distinguishes public vs.
 * private-partner data (§10/§15). The boundary is the §15 ordered ladder; the most
 * restrictive of source+project is the effective boundary (security doc §4.3).
 */

// beyond-spec: mirrors @gios/shared DataBoundary; swap to the shared import later.
export type DataBoundary =
  | 'local_only'
  | 'metadata_only'
  | 'summaries_allowed'
  | 'external_model_allowed'
  | 'full_upload_allowed';

const BOUNDARY_LABEL: Record<DataBoundary, string> = {
  local_only: 'Local only',
  metadata_only: 'Metadata only',
  summaries_allowed: 'Summaries allowed',
  external_model_allowed: 'External model OK',
  full_upload_allowed: 'Full upload OK',
};

export interface PolicyBoundaryProps {
  boundary: DataBoundary;
  /** Human-readable platform/terms note (e.g. "X public metrics display-limited"). */
  note?: string | null;
  /** Hard secret-scan gate (security doc §4.1): overrides boundary, blocks egress. */
  uploadBlocked?: boolean;
}

export function PolicyBoundary({ boundary, note, uploadBlocked }: PolicyBoundaryProps) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs"
      style={{ borderColor: 'var(--color-policy)', color: 'var(--color-policy)' }}
      title={note ?? undefined}
    >
      {BOUNDARY_LABEL[boundary]}
      {/* Secret-scan hard block (security doc §6.2 / indexers §5.4). */}
      {uploadBlocked && (
        <span
          style={{ color: 'var(--color-alert)' }}
          title="Secret found — egress blocked until cleared"
        >
          · blocked
        </span>
      )}
    </span>
  );
}
