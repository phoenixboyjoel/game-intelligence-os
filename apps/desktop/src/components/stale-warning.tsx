/**
 * stale-warning.tsx — Critical Trust UI element 4 (UI-spec §2).
 * When claims.stale_after is exceeded the object enters the §19 "claim stale"
 * state. Required UI behavior (§19): "Show stale badge and schedule refresh."
 * Renders a badge + an inline Refresh action. Staleness is orthogonal to the
 * verifier verdict (UI-spec §2 note) and can co-occur with any verifier status.
 */
import { isStale } from '../lib/freshness';

export interface StaleWarningProps {
  /** ISO timestamp; component renders only when this is in the past. */
  staleAfter: string | null;
  claimId: string;
  /** Schedule a refresh (§19: "schedule refresh"). */
  onRefresh?: (claimId: string) => void;
}

export function StaleWarning({ staleAfter, claimId, onRefresh }: StaleWarningProps) {
  if (!isStale(staleAfter)) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-xs"
      style={{ color: 'var(--color-stale)' }}
    >
      <span className="rounded border px-1.5 py-0.5" style={{ borderColor: 'var(--color-stale)' }}>
        Stale
      </span>
      {/* TODO: enqueue a scheduled_refresh job via the TS core (§19.2 refresh lane). */}
      <button type="button" onClick={() => onRefresh?.(claimId)} className="underline">
        Refresh
      </button>
    </span>
  );
}
