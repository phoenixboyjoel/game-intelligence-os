/**
 * confidence-badge.tsx — Critical Trust UI element 1 (UI-spec §2).
 * §2 labels: confirmed 0.90–1.00, very_likely 0.75–0.89, likely 0.60–0.74,
 * speculative 0.30–0.59, unsupported 0.01–0.29, contradicted 0.00, na (not scored).
 * Color-coded chip + label text (color is never the sole signal — accessibility,
 * UI-spec §8). Tooltip shows the numeric confidence_score (§11 claims.confidence_score).
 * `contradicted` always renders in the alert color even when collapsed (§2).
 */

// beyond-spec: mirrors @gios/shared ConfidenceLabel; swap to the shared import
// once the package is published.
export type ConfidenceLabel =
  | 'confirmed'
  | 'very_likely'
  | 'likely'
  | 'speculative'
  | 'unsupported'
  | 'contradicted'
  | 'na';

const LABEL_TEXT: Record<ConfidenceLabel, string> = {
  confirmed: 'Confirmed',
  very_likely: 'Very likely',
  likely: 'Likely',
  speculative: 'Speculative',
  unsupported: 'Unsupported',
  contradicted: 'Contradicted',
  na: 'NA',
};

// Maps to --color-trust-* tokens in styles.css.
const LABEL_TOKEN: Record<ConfidenceLabel, string> = {
  confirmed: 'var(--color-trust-confirmed)',
  very_likely: 'var(--color-trust-very-likely)',
  likely: 'var(--color-trust-likely)',
  speculative: 'var(--color-trust-speculative)',
  unsupported: 'var(--color-trust-unsupported)',
  contradicted: 'var(--color-trust-contradicted)',
  na: 'var(--color-trust-na)',
};

export interface ConfidenceBadgeProps {
  label: ConfidenceLabel;
  /** Numeric score 0–1; null when label === "na". Shown on hover (§11). */
  score?: number | null;
}

export function ConfidenceBadge({ label, score }: ConfidenceBadgeProps) {
  const title = score == null ? 'Not scored (NA)' : `confidence_score: ${score.toFixed(2)}`;
  // TODO: render numeric score in a real tooltip on hover/focus (§2 two-tier display).
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-surface"
      style={{ backgroundColor: LABEL_TOKEN[label] }}
    >
      {LABEL_TEXT[label]}
    </span>
  );
}
