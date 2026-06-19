/**
 * verifier-status.tsx — Critical Trust UI element 7 (UI-spec §2).
 * Chip linking to the verifier finding(s) for a claim; deep-links into the
 * Verifier Queue (/verifier). Carries the four VERDICT states
 * (proposed/supported/contradicted/rejected); §19's "stale" state is modeled
 * separately by <StaleWarning/> since staleness is orthogonal (UI-spec §2 note).
 */

// beyond-spec: mirrors @gios/shared VerifierStatus; swap to the shared import later.
export type VerifierStatus = 'proposed' | 'supported' | 'contradicted' | 'rejected';

const STATUS_LABEL: Record<VerifierStatus, string> = {
  proposed: 'Proposed',
  supported: 'Supported',
  contradicted: 'Contradicted',
  rejected: 'Rejected',
};

const STATUS_TOKEN: Record<VerifierStatus, string> = {
  proposed: 'var(--color-trust-na)',
  supported: 'var(--color-trust-confirmed)',
  contradicted: 'var(--color-trust-contradicted)',
  rejected: 'var(--color-alert)',
};

export interface VerifierStatusProps {
  status: VerifierStatus;
  claimId: string;
  /** Deep-link into the Verifier Queue for this claim's finding(s) (UI-spec §6.10). */
  onOpenFinding?: (claimId: string) => void;
}

export function VerifierStatusChip({ status, claimId, onOpenFinding }: VerifierStatusProps) {
  return (
    <button
      type="button"
      // TODO: deep-link to /verifier filtered to this claim's finding(s).
      onClick={() => onOpenFinding?.(claimId)}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-surface"
      style={{ backgroundColor: STATUS_TOKEN[status] }}
      title="Open verifier finding(s)"
    >
      {STATUS_LABEL[status]}
    </button>
  );
}
