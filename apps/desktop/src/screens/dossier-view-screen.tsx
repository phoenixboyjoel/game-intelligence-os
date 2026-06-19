import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  getGameDossier,
  approveDossier,
  reviewClaim,
  type DossierCell,
  type DossierRecord,
  type ReviewClaimBody,
} from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';
import { ConfidenceBadge, type ConfidenceLabel } from '../components/confidence-badge';
import { NaReason, type NaReason as NaReasonCode } from '../components/na-reason';
import { SourceCount } from '../components/source-count';
import { StaleWarning } from '../components/stale-warning';
import { VerifierStatusChip, type VerifierStatus } from '../components/verifier-status';

const VERIFIER_VERDICTS = new Set<VerifierStatus>([
  'proposed',
  'supported',
  'contradicted',
  'rejected',
]);

/**
 * Dossier View — /games/:gameId/dossier/:version? (PR-003, PR-009; UI-spec §6.4). The flagship
 * artifact: EVERY field rendered with the §2 trust cluster (confidence + NA-with-reason + source
 * count + verifier status) — no blank fields. Facts vs interpretations are visibly distinct lanes.
 * "Agents propose, humans approve": whole-version approve (with override-reason when the verifier
 * blocks) + per-claim review actions (approve/reject/mark NA/request source/refresh), all audited.
 */

const CONF_LABELS = new Set([
  'confirmed',
  'very_likely',
  'likely',
  'speculative',
  'unsupported',
  'contradicted',
  'na',
]);
function toConfidence(raw: string | undefined): ConfidenceLabel {
  const v = (raw ?? 'na').toLowerCase();
  return (CONF_LABELS.has(v) ? v : 'na') as ConfidenceLabel;
}
const NA_CODES = new Set([
  'NA_UNKNOWN',
  'NA_NOT_APPLICABLE',
  'NA_PERMISSION_REQUIRED',
  'NA_RATE_LIMITED',
  'NA_BLOCKED_BY_TERMS',
  'NA_SOURCE_CONFLICT',
  'NA_USER_PRIVATE',
]);

/**
 * Render a reason for EVERY NA cell (non-negotiable #2: a blank field is a defect). The 7 generic
 * codes use the styled NaReason component; the composer's FIELD-SPECIFIC §22 codes (NA_NO_EVIDENCE,
 * NA_DEVELOPER_UNKNOWN, …) are humanized inline; a missing code still shows "reason unavailable" —
 * never a bare blank.
 */
function NaReasonBadge({ code }: { code: string | undefined }) {
  if (code && NA_CODES.has(code)) return <NaReason code={code as NaReasonCode} />;
  const text = code
    ? code.replace(/^NA_/, '').replace(/_/g, ' ').toLowerCase()
    : 'reason unavailable';
  return (
    <span
      className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-xs text-ink-muted"
      title={code ?? 'NA reason not provided by the composer'}
    >
      NA · {text}
    </span>
  );
}

function renderValue(value: unknown): string {
  if (value == null) return '—';
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** One dossier field: value (or NA-with-reason) + the trust cluster + per-claim review actions. */
function FieldRow(props: {
  name: string;
  cell: DossierCell;
  onReview: (claimId: string, b: ReviewClaimBody) => void;
}) {
  const { name, cell } = props;
  const conf = toConfidence(cell.confidence);
  const isNa = conf === 'na';
  const isFact = cell.claim_type === 'fact';
  const claimId = cell.claim_ids?.[0];

  return (
    <div className="border-t border-border px-3 py-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-ink-muted">{name}</span>
        <div className="flex items-center gap-1.5">
          {/* Trust cluster: claim-type lane + confidence + NA reason + source count + verifier status */}
          <span
            className={`rounded px-1 py-0.5 text-[10px] uppercase ${isFact ? 'text-sky-300' : 'text-violet-300'}`}
            title={`claim type: ${cell.claim_type}`}
          >
            {isFact ? 'fact' : cell.claim_type}
          </span>
          <ConfidenceBadge label={conf} score={cell.confidence_score ?? null} />
          {isNa && <NaReasonBadge code={cell.na_reason} />}
          {/* Trust element 2: source count (alert color at zero). onOpenChain is intentionally unset
              until the read-only Source Chain Drawer lands — it must NOT be wired to a write action
              like request_source (the explicit 'request source' button below covers that). */}
          <SourceCount count={cell.source_ids?.length ?? 0} claimId={claimId ?? ''} />
          {/* Trust element 7: verifier verdict chip (only for the four verdict states). */}
          {cell.verifier_status &&
            VERIFIER_VERDICTS.has(cell.verifier_status as VerifierStatus) && (
              <VerifierStatusChip
                status={cell.verifier_status as VerifierStatus}
                claimId={claimId ?? ''}
              />
            )}
          {/* Trust element 4: stale badge + inline refresh (orthogonal to the verdict). */}
          {claimId && (
            <StaleWarning
              staleAfter={cell.stale_after ?? null}
              claimId={claimId}
              onRefresh={(id) => props.onReview(id, { action: 'refresh' })}
            />
          )}
        </div>
      </div>
      <div className="mt-1 text-sm text-ink">
        {isNa ? <span className="text-ink-muted">Not available</span> : renderValue(cell.value)}
      </div>
      {claimId && (
        <div className="mt-1 flex flex-wrap gap-1">
          {(['approve', 'reject', 'mark_na', 'request_source', 'refresh'] as const).map(
            (action) => (
              <button
                key={action}
                type="button"
                onClick={() => props.onReview(claimId, { action })}
                className="rounded border border-border px-1.5 py-0.5 text-[10px] text-ink-muted hover:text-ink"
              >
                {action.replace('_', ' ')}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

export function DossierViewScreen() {
  const { gameId, version } = useParams();
  const { data, loading, unreachable, error, refresh } = useResource(
    () =>
      gameId
        ? getGameDossier(gameId, version ? Number(version) : undefined)
        : Promise.resolve({ ok: true, data: undefined, meta: { request_id: 'noop' } }),
    [gameId, version],
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const rec = data as DossierRecord | undefined;
  const dj = rec?.dossier_json;
  const blockers = rec?.verifier_report?.approval_blockers?.length ?? 0;

  async function onReview(claimId: string, body: ReviewClaimBody) {
    let payload = body;
    // reject/mark_na need a reason; approving over a verifier blocker needs an override reason (§3.6).
    if (body.action === 'reject') {
      const reason = window.prompt('Reason for rejecting this claim?');
      if (!reason) return;
      payload = { ...body, reason };
    } else if (body.action === 'mark_na') {
      // Constrain to the 7 valid na_reason_code ENUM values — free text would hit a Postgres enum cast
      // and surface as a cryptic INTERNAL/500 (review MED). Validate before sending; guide on mistakes.
      const na = window.prompt(
        `NA reason code — one of:\n${[...NA_CODES].join(', ')}`,
        'NA_UNKNOWN',
      );
      if (!na) return;
      const code = na.trim().toUpperCase();
      if (!NA_CODES.has(code)) {
        setNotice(
          `"${na}" is not a valid NA reason code. Use one of: ${[...NA_CODES].join(', ')}.`,
        );
        return;
      }
      payload = { ...body, na_reason: code };
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await reviewClaim(claimId, payload);
      if (!res.ok && res.error?.code === 'POLICY_BLOCKED' && body.action === 'approve') {
        const reason = window.prompt(`${res.error.message}\n\nOverride reason to approve anyway?`);
        if (reason) {
          const retry = await reviewClaim(claimId, { ...body, reason });
          setNotice(retry.ok ? 'Approved (override).' : (retry.error?.message ?? 'Failed.'));
        }
      } else {
        setNotice(
          res.ok
            ? `Claim ${body.action.replace('_', ' ')} done.`
            : (res.error?.message ?? 'Failed.'),
        );
      }
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function onApprove() {
    if (!rec) return;
    setBusy(true);
    setNotice(null);
    try {
      let res = await approveDossier(rec.id, { version: rec.version, scope: 'whole_version' });
      if (!res.ok && res.error?.code === 'POLICY_BLOCKED') {
        const reason = window.prompt(
          `${res.error.message}\n\nOverride reason to approve the whole version?`,
        );
        if (reason) {
          res = await approveDossier(rec.id, {
            version: rec.version,
            scope: 'whole_version',
            override_verifier_blockers: { finding_ids: [], reason },
          });
        } else {
          setBusy(false);
          return;
        }
      }
      setNotice(res.ok ? 'Dossier approved.' : (res.error?.message ?? 'Approval failed.'));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Dossier View"
        serves="PR-003, PR-009"
        purpose="Field-level confidence, source counts, NA reasons, verifier findings — agents propose, humans approve."
        onRefresh={refresh}
      >
        {rec && (
          <>
            <span className="rounded bg-surface px-2 py-1 text-xs text-ink-muted">
              v{rec.version} · {rec.status}
              {rec.verifier_report?.verdict ? ` · ${rec.verifier_report.verdict}` : ''}
            </span>
            <button
              type="button"
              onClick={() => void onApprove()}
              disabled={busy || rec.status === 'approved'}
              className="rounded border border-border px-2 py-1 text-sm text-emerald-300 hover:text-emerald-200 disabled:opacity-50"
              title={
                blockers > 0
                  ? `${blockers} verifier blocker(s) — approve will prompt for an override reason`
                  : 'Approve this version'
              }
            >
              {rec.status === 'approved'
                ? 'Approved'
                : blockers > 0
                  ? `Approve (override ${blockers})`
                  : 'Approve'}
            </button>
          </>
        )}
      </ScreenHeader>

      {!gameId ? (
        <div className="rounded border border-border bg-surface-raised p-4 text-sm text-ink-muted">
          Open a dossier from Tracked Games, or navigate to /games/&lt;id&gt;/dossier.
        </div>
      ) : (
        <>
          <DataStates
            loading={loading}
            unreachable={unreachable}
            error={error}
            empty={!rec}
            emptyText="No dossier yet for this game. Capture a source or run research to compose one."
          />
          {notice && <p className="mb-3 text-xs text-ink-muted">{notice}</p>}
          {dj && (
            <div className="space-y-4">
              {Object.entries(dj.sections ?? {}).map(([section, fields]) => (
                <div key={section} className="overflow-hidden rounded border border-border">
                  <div className="bg-surface-raised px-3 py-2 text-sm font-medium capitalize text-ink">
                    {section.replace(/_/g, ' ')}
                  </div>
                  {Object.entries(fields).map(([field, cell]) => (
                    <FieldRow key={field} name={field} cell={cell} onReview={onReview} />
                  ))}
                </div>
              ))}

              {(dj.verifier_report?.findings?.length ?? 0) > 0 && (
                <div className="overflow-hidden rounded border border-amber-500/40">
                  <div className="bg-surface-raised px-3 py-2 text-sm font-medium text-amber-300">
                    Verifier findings ({dj.verifier_report!.findings!.length})
                  </div>
                  {dj.verifier_report!.findings!.map((f, i) => (
                    <div
                      key={i}
                      className="border-t border-border px-3 py-2 text-xs text-ink-muted"
                    >
                      <span className="text-amber-300">{String(f.severity ?? '')}</span>{' '}
                      {String(f.finding_type ?? 'finding')}
                      {f.field_path ? ` · ${String(f.field_path)}` : ''} —{' '}
                      {String(f.explanation ?? '')}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
