import { listSources, type SourceListItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Evidence Library — /evidence (UI-spec §6.2). "Inspect raw sources, snapshots, extracted
 * artifacts, policy notes, related claims, and agent traces." Phase 0 shows the ledger rows + their
 * processing state, platform, privacy boundary, tier, job count, and any failure reason — the
 * trust-relevant columns. Snapshots/claims/traces attach as those pipelines land (P1/P2).
 *
 * Data over HTTP from the core (lib/api.ts); read-only. Uses the shared useResource + DataStates
 * pattern so a FAILED listSources renders an honest error — not a false "no sources captured" empty
 * state (review MED: the old hand-rolled loader swallowed error envelopes into the empty case).
 */

/** State color encodes processing health — always paired with the state's text label (never color alone). */
function stateTone(state: string): string {
  if (state === 'fetched' || state === 'resolved' || state === 'linked')
    return 'text-trust-confirmed';
  if (state.startsWith('failed') || state.startsWith('blocked') || state === 'rate_limited') {
    return 'text-alert';
  }
  return 'text-ink-muted';
}

export function EvidenceLibraryScreen() {
  const { data, loading, unreachable, error, refresh } = useResource(() => listSources(200), []);
  const rows: SourceListItem[] = data?.sources ?? [];

  return (
    <section className="mx-auto max-w-6xl">
      <ScreenHeader
        title="Evidence Library"
        serves="PR-001"
        purpose="Every captured source, preserved with its provenance and processing state."
        onRefresh={refresh}
      />

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No sources captured yet. Use the Inbox to paste a link or note."
      />

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Source</th>
                <th className="px-4 py-2.5 text-left font-medium">Platform</th>
                <th className="px-4 py-2.5 text-left font-medium">State</th>
                <th className="px-4 py-2.5 text-left font-medium">Privacy</th>
                <th className="px-4 py-2.5 text-left font-medium">Tier</th>
                <th className="px-4 py-2.5 text-left font-medium">Jobs</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr
                  key={s.id}
                  className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                >
                  <td className="max-w-xs truncate px-4 py-2.5 text-ink">
                    {s.canonical_url ?? s.original_url ?? s.source_type}
                    {s.last_error?.category && (
                      <span className="mt-1 block text-[11px] text-alert">
                        {s.last_error.category}: {s.last_error.message}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">{s.platform ?? '—'}</td>
                  <td className="px-4 py-2.5">
                    <span
                      className={`inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] ${stateTone(s.state)}`}
                    >
                      {s.state}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-ink-muted">{s.privacy_mode}</td>
                  <td className="px-4 py-2.5 text-ink-muted">{s.source_tier ?? '—'}</td>
                  <td className="px-4 py-2.5 text-ink-muted">{s.job_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
