import { useState } from 'react';
import { getVerifierQueue, resolveFinding, type VerifierFindingItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Verifier Queue — /verifier (PR-004). UI-spec §6.10: the adversarial quality-control queue of
 * unsupported / contradicted / stale / policy-risk / needs-review findings. The verifier presents
 * BLOCKERS, not soft suggestions; an empty queue is a SUCCESS state. A finding is resolved by id
 * (with a required reason) — this is the path that clears CONTRADICTION findings (field_path=null),
 * which claim-review cannot reach; resolving one also closes its claim_contradictions edges. The
 * resolution is audited as a human override (agents propose; humans approve).
 */

/** Severity color — paired with the text label below (never color alone — §8 a11y). */
function severityTone(sev?: string): string {
  if (sev === 'critical') return 'text-rose-300';
  if (sev === 'high') return 'text-amber-300';
  return 'text-ink-muted';
}

/** Severity chip: a labeled badge whose color encodes blocker severity. */
function SeverityChip({ severity }: { severity: string | undefined }) {
  if (!severity) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
        —
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] font-medium ${severityTone(severity)}`}
    >
      {severity}
    </span>
  );
}

export function VerifierQueueScreen() {
  const { data, loading, unreachable, error, refresh } = useResource(
    () => getVerifierQueue(200),
    [],
  );
  const rows: VerifierFindingItem[] = data?.findings ?? [];
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function onResolve(findingId: string) {
    const reason = window.prompt(
      'Resolution reason (this is an audited override — say how the issue was addressed):',
    );
    if (!reason) return;
    setBusyId(findingId);
    setNotice(null);
    try {
      const res = await resolveFinding(findingId, reason);
      setNotice(
        res.ok
          ? `Finding resolved${res.data && res.data.closed_contradictions > 0 ? ` (closed ${res.data.closed_contradictions} contradiction edge(s))` : ''}.`
          : (res.error?.message ?? 'Resolve failed.'),
      );
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Verifier queue"
        serves="PR-004"
        purpose="Unsupported, contradicted, stale, and policy-risk findings the verifier is blocking on."
        onRefresh={refresh}
      />

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="Queue clear — the verifier has no open blockers. ✓"
      />
      {notice && (
        <p className="mb-4 rounded-lg border border-border bg-surface-raised px-3 py-2 text-xs text-ink-muted">
          {notice}
        </p>
      )}

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border bg-surface-raised">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Finding</th>
                <th className="px-4 py-2.5 text-left font-medium">Field</th>
                <th className="px-4 py-2.5 text-left font-medium">Severity</th>
                <th className="px-4 py-2.5 text-left font-medium">Recommended</th>
                <th className="px-4 py-2.5 text-left font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((f, i) => (
                <tr
                  key={f.id ?? i}
                  className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                >
                  <td className="px-4 py-2.5 text-ink">
                    {f.finding_type ?? 'finding'}
                    {f.explanation && (
                      <span className="mt-0.5 block text-xs text-ink-muted">{f.explanation}</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">{f.field_path ?? '—'}</td>
                  <td className="px-4 py-2.5">
                    <SeverityChip severity={f.severity} />
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">{f.recommended_action ?? '—'}</td>
                  <td className="px-4 py-2.5">
                    {f.id ? (
                      <button
                        type="button"
                        onClick={() => void onResolve(f.id!)}
                        disabled={busyId === f.id}
                        className="rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-50"
                      >
                        {busyId === f.id ? 'Resolving…' : 'Resolve…'}
                      </button>
                    ) : (
                      <span className="text-ink-muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
