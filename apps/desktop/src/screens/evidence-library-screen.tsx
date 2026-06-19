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

function stateTone(state: string): string {
  if (state === 'fetched' || state === 'resolved' || state === 'linked') return 'text-emerald-300';
  if (state.startsWith('failed') || state.startsWith('blocked') || state === 'rate_limited') {
    return 'text-amber-300';
  }
  return 'text-ink-muted';
}

export function EvidenceLibraryScreen() {
  const { data, loading, unreachable, error, refresh } = useResource(() => listSources(200), []);
  const rows: SourceListItem[] = data?.sources ?? [];

  return (
    <section className="mx-auto max-w-5xl">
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
        <div className="overflow-hidden rounded border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface-raised text-ink-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Source</th>
                <th className="px-3 py-2 font-medium">Platform</th>
                <th className="px-3 py-2 font-medium">State</th>
                <th className="px-3 py-2 font-medium">Privacy</th>
                <th className="px-3 py-2 font-medium">Tier</th>
                <th className="px-3 py-2 font-medium">Jobs</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id} className="border-t border-border align-top">
                  <td className="max-w-xs truncate px-3 py-2 text-ink">
                    {s.canonical_url ?? s.original_url ?? s.source_type}
                    {s.last_error?.category && (
                      <span className="mt-0.5 block text-xs text-amber-300">
                        {s.last_error.category}: {s.last_error.message}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-ink-muted">{s.platform ?? '—'}</td>
                  <td className={`px-3 py-2 ${stateTone(s.state)}`}>{s.state}</td>
                  <td className="px-3 py-2 text-ink-muted">{s.privacy_mode}</td>
                  <td className="px-3 py-2 text-ink-muted">{s.source_tier ?? '—'}</td>
                  <td className="px-3 py-2 text-ink-muted">{s.job_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
