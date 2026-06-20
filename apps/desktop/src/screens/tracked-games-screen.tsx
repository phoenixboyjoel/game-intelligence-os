import { useState } from 'react';
import { Link } from 'react-router-dom';
import { listGames, startResearch, type GameItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Tracked Games — /games (PR-002; UI-spec §6.3). The spine of the app: the catalog every
 * inbox→source→dossier flow terminates in. Each game shows its research state (latest dossier
 * version + status + claim count); from here a human opens the cited dossier or triggers a bounded
 * research run (broaden sources + recompose). "Agents propose, humans approve" starts here.
 */
function statusTone(status: string | null): string {
  if (status === 'approved') return 'text-trust-confirmed';
  if (status === 'verified') return 'text-accent';
  if (status === 'draft') return 'text-ink-muted';
  return 'text-stale';
}

export function TrackedGamesScreen() {
  const [q, setQ] = useState('');
  const { data, loading, unreachable, error, refresh } = useResource(
    () => listGames({ ...(q ? { q } : {}) }),
    [q],
  );
  const rows: GameItem[] = data?.games ?? [];
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function onResearch(gameId: string) {
    setBusyId(gameId);
    setNotice(null);
    try {
      const res = await startResearch(gameId, { mode: 'start' });
      setNotice(
        res.ok
          ? `Research started (${res.data?.enqueued_sources ?? 0} source(s) queued). Refresh shortly.`
          : (res.error?.message ?? 'Research failed.'),
      );
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Tracked Games"
        serves="PR-002"
        purpose="The game catalog — research state + cited dossiers; open a dossier or trigger research."
        onRefresh={refresh}
      >
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search games…"
          aria-label="Search games"
          className="input"
        />
      </ScreenHeader>

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No tracked games yet. Capture a store/source link from the Inbox — its game resolves here."
      />
      {notice && (
        <p className="mb-4 rounded-lg border border-border bg-surface-raised px-3 py-2 text-xs text-ink-muted">
          {notice}
        </p>
      )}

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Game</th>
                <th className="px-4 py-2.5 text-left font-medium">Claims</th>
                <th className="px-4 py-2.5 text-left font-medium">Dossier</th>
                <th className="px-4 py-2.5 text-left font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((g) => {
                const steamAppid = (g.external_ids as { steam_appid?: string } | null)?.steam_appid;
                return (
                  <tr
                    key={g.id}
                    className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                  >
                    <td className="px-4 py-2.5 text-left text-ink">
                      {g.canonical_name}
                      {steamAppid && (
                        <span className="ml-2 inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
                          steam:{steamAppid}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-left text-ink-muted">{g.claim_count}</td>
                    <td className="px-4 py-2.5 text-left">
                      {g.dossier_id ? (
                        <span
                          className={`inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] ${statusTone(
                            g.dossier_status,
                          )}`}
                        >
                          v{g.dossier_version} · {g.dossier_status}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-faint">
                          none
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-left">
                      <div className="flex flex-wrap gap-1.5">
                        {g.dossier_id && (
                          <Link
                            to={`/games/${g.id}/dossier`}
                            className="rounded-md border border-border px-2 py-0.5 text-[11px] text-accent transition-colors hover:border-border-strong hover:text-accent-ink"
                          >
                            Open dossier
                          </Link>
                        )}
                        <button
                          type="button"
                          onClick={() => void onResearch(g.id)}
                          disabled={busyId === g.id}
                          className="rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-50"
                        >
                          {busyId === g.id ? 'Researching…' : 'Research'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
