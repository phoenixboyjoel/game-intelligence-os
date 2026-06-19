/**
 * source-count.tsx — Critical Trust UI element 2 (UI-spec §2).
 * "N sources" chip; click opens the Source Chain Drawer (UI-spec §4) — the
 * signature one-click source chain. A factual claim with ZERO supporting sources
 * must render in the alert color (beyond-spec display treatment) rather than as a
 * confirmed-but-blank fact (§1 "blank fields are defects").
 */

export interface SourceCountProps {
  count: number;
  /** Drives the one-click Source Chain Drawer deep-link (UI-spec §4). */
  claimId: string;
  /** Called when the user opens the source chain. */
  onOpenChain?: (claimId: string) => void;
}

export function SourceCount({ count, claimId, onOpenChain }: SourceCountProps) {
  const isZero = count === 0;
  return (
    <button
      type="button"
      // TODO: open source-chain-drawer.tsx scoped to claimId (UI-spec §4).
      onClick={() => onOpenChain?.(claimId)}
      className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs"
      style={{
        borderColor: isZero ? 'var(--color-alert)' : 'var(--color-border)',
        color: isZero ? 'var(--color-alert)' : 'var(--color-ink-muted)',
      }}
      title={isZero ? 'No supporting sources — treat as unsupported (§1)' : 'Open source chain'}
    >
      {count} {count === 1 ? 'source' : 'sources'}
    </button>
  );
}
