/**
 * na-reason.tsx — Critical Trust UI element 5 (UI-spec §2).
 * Renders a claims.na_reason code as a human label + reason text. A field that is
 * NA is NEVER blank — non-negotiable: "Blank fields are defects. Unknown values
 * become NA with reason codes" (§1, UI-spec §2). Non-null iff confidence === "na".
 */

// beyond-spec: mirrors @gios/shared NaReason; swap to the shared import later.
export type NaReason =
  | 'NA_UNKNOWN'
  | 'NA_NOT_APPLICABLE'
  | 'NA_PERMISSION_REQUIRED'
  | 'NA_RATE_LIMITED'
  | 'NA_BLOCKED_BY_TERMS'
  | 'NA_SOURCE_CONFLICT'
  | 'NA_USER_PRIVATE';

const NA_LABEL: Record<NaReason, string> = {
  NA_UNKNOWN: 'Unknown',
  NA_NOT_APPLICABLE: 'Not applicable',
  NA_PERMISSION_REQUIRED: 'Permission required',
  NA_RATE_LIMITED: 'Rate limited',
  NA_BLOCKED_BY_TERMS: 'Blocked by terms',
  NA_SOURCE_CONFLICT: 'Source conflict',
  NA_USER_PRIVATE: 'User private',
};

const NA_HINT: Record<NaReason, string> = {
  NA_UNKNOWN: 'No verified value found yet.',
  NA_NOT_APPLICABLE: 'This field does not apply to this entity.',
  NA_PERMISSION_REQUIRED: 'An access scope or OAuth grant is needed.',
  NA_RATE_LIMITED: 'A provider rate limit deferred this value.',
  NA_BLOCKED_BY_TERMS: 'A platform terms boundary blocks this value.',
  NA_SOURCE_CONFLICT: 'Sources disagree; unresolved.',
  NA_USER_PRIVATE: 'Marked private by data boundary.',
};

export interface NaReasonProps {
  code: NaReason;
  /** Optional override text from the backend (§2). */
  detail?: string;
}

export function NaReason({ code, detail }: NaReasonProps) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs"
      style={{ borderColor: 'var(--color-na)', color: 'var(--color-na)' }}
      title={detail ?? NA_HINT[code]}
    >
      NA · {NA_LABEL[code]}
    </span>
  );
}
