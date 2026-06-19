import { useState } from 'react';
import { listInspirationEdges, reviewInspirationEdge, type InspirationEdgeItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Inspiration Graph — /inspiration (PR-006; UI-spec §6.6). External→internal inspiration edges with
 * evidence + approval state. "Agents propose, humans approve": a human approves/rejects each edge —
 * and a CLOSE structural borrow (`borrow_structurally`) cannot be approved without an ETHICAL
 * ADAPTATION NOTE (§19.1 ethical-note gate), enforced by the backend.
 */
function statusTone(s: string): string {
  if (s === 'approved') return 'text-emerald-300';
  if (s === 'rejected') return 'text-rose-300';
  return 'text-amber-300';
}

export function InspirationGraphScreen() {
  const { data, loading, unreachable, error, refresh } = useResource(
    () => listInspirationEdges({ limit: 200 }),
    [],
  );
  const rows: InspirationEdgeItem[] = data?.edges ?? [];
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function onReview(edge: InspirationEdgeItem, action: 'approve' | 'reject') {
    let body: Parameters<typeof reviewInspirationEdge>[1] = { action };
    if (action === 'reject') {
      const reason = window.prompt('Reason for rejecting this inspiration edge?');
      if (!reason) return;
      body = { action, reason };
    } else if (edge.edge_type === 'borrow_structurally') {
      // §19.1 ethical-note gate: a close structural borrow needs an adaptation note to approve.
      const ethical = window.prompt(
        'This is a CLOSE structural borrow. An ethical adaptation note is required to approve — how will you make it your own?',
      );
      if (!ethical) return;
      body = { action, ethical_note: ethical };
    }
    setBusyId(edge.id);
    setNotice(null);
    try {
      const res = await reviewInspirationEdge(edge.id, body);
      if (!res.ok && action === 'approve') {
        // Backend may still require an ethical note (gate) — surface + retry with one.
        const ethical = window.prompt(
          `${res.error?.message ?? 'Approval blocked.'}\n\nEthical adaptation note?`,
        );
        if (ethical) {
          const retry = await reviewInspirationEdge(edge.id, { action, ethical_note: ethical });
          setNotice(retry.ok ? 'Edge approved.' : (retry.error?.message ?? 'Failed.'));
        }
      } else {
        setNotice(res.ok ? `Edge ${action}d.` : (res.error?.message ?? 'Failed.'));
      }
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Inspiration Graph"
        serves="PR-006"
        purpose="External→internal inspiration edges with evidence + approval; close borrows need an ethical note."
        onRefresh={refresh}
      />

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No inspiration edges yet. Approve a claim or run the Asset/Code linker against an indexed project to propose edges."
      />
      {notice && <p className="mb-3 text-xs text-ink-muted">{notice}</p>}

      {rows.length > 0 && (
        <div className="space-y-2">
          {rows.map((e) => (
            <div key={e.id} className="rounded border border-border bg-surface-raised p-3">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm text-ink">
                  {e.from_kind} → {e.to_kind}
                  <span className="ml-2 rounded bg-surface px-1.5 py-0.5 text-xs text-ink-muted">
                    {e.edge_type}
                  </span>
                </span>
                <span className={`text-xs ${statusTone(e.status)}`}>{e.status}</span>
              </div>
              {e.rationale && <p className="mt-1 text-sm text-ink-muted">{e.rationale}</p>}
              {e.ethical_note && (
                <p className="mt-1 text-xs text-violet-300">Ethical note: {e.ethical_note}</p>
              )}
              <div className="mt-2 flex items-center gap-2 text-xs">
                <span className="rounded bg-surface px-1.5 py-0.5 text-ink-muted">
                  {e.evidence_claim_ids.length} evidence claim(s)
                </span>
                <span className="rounded bg-surface px-1.5 py-0.5 text-ink-muted">
                  confidence: {e.confidence}
                </span>
                {e.status === 'proposed' && (
                  <>
                    <button
                      type="button"
                      onClick={() => void onReview(e, 'approve')}
                      disabled={busyId === e.id}
                      className="rounded border border-border px-2 py-0.5 text-emerald-300 hover:text-emerald-200 disabled:opacity-50"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => void onReview(e, 'reject')}
                      disabled={busyId === e.id}
                      className="rounded border border-border px-2 py-0.5 text-rose-300 hover:text-rose-200 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
