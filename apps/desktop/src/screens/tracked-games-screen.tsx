import { useState } from 'react';
import { Link } from 'react-router-dom';
import { listGames, startResearch, trackGame, createSource, type GameItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Tracked Games — /games (PR-002; UI-spec §6.3). The spine of the app: the catalog every
 * inbox→source→dossier flow terminates in. Each game shows its research state (latest dossier
 * version + status + claim count); from here a human opens the cited dossier or dispatches a bounded
 * research run (broaden sources + recompose). "Agents propose, humans approve" starts here. You can
 * also ADD a game by name (saw it on a feed) and research it directly — no store link required.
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

  // Add-a-game form (track by name + optional "where you saw it" link).
  const [addName, setAddName] = useState('');
  const [addLink, setAddLink] = useState('');
  const [adding, setAdding] = useState(false);

  async function onResearch(gameId: string) {
    setBusyId(gameId);
    setNotice(null);
    try {
      const res = await startResearch(gameId, { mode: 'start' });
      setNotice(
        res.ok
          ? `Research dispatched (${res.data?.enqueued_sources ?? 0} source(s) queued). The dossier updates here shortly — hit Refresh.`
          : (res.error?.message ?? 'Research failed.'),
      );
      refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function onAddGame() {
    const name = addName.trim();
    if (!name || adding) return;
    setAdding(true);
    setNotice(null);
    try {
      const t = await trackGame(name);
      if (!t.ok || !t.data) {
        setNotice(t.error?.message ?? 'Could not add the game.');
        return;
      }
      // Optional: keep the link where you saw it as a source (preserved in the Evidence Library).
      const link = addLink.trim();
      if (link) {
        try {
          await createSource(
            /^https?:\/\//i.test(link) ? { kind: 'url', url: link } : { kind: 'note', text: link },
          );
        } catch {
          /* evidence-keeping is best-effort; tracking + research still proceed */
        }
      }
      const r = await startResearch(t.data.id, { mode: 'start' });
      setNotice(
        r.ok
          ? `Now tracking “${t.data.name}” — agents dispatched to research it (${r.data?.enqueued_sources ?? 0} source(s) queued). Its dossier appears below shortly; hit Refresh.`
          : `Tracking “${t.data.name}”, but the research dispatch failed: ${r.error?.message ?? 'unknown'}.`,
      );
      setAddName('');
      setAddLink('');
      refresh();
    } finally {
      setAdding(false);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Tracked Games"
        serves="PR-002"
        purpose="Your game catalog — add a game, dispatch agents to research it, then open its cited dossier."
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

      {/* Add a game by name + dispatch research (the main way to start, when you don't have a store link). */}
      <div className="card mb-5 p-4">
        <div className="text-sm font-medium text-ink">Research a new game</div>
        <p className="mt-1 text-xs text-ink-muted">
          Saw a game on a feed? Add it by name and agents go research it — broaden sources → compose
          a cited dossier → adversarially verify. Optionally paste the link where you saw it
          (Instagram, X, Steam, an article) to keep it as a source.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              Game name
            </span>
            <input
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void onAddGame();
              }}
              placeholder="e.g. Liar's Bar"
              aria-label="Game name"
              className="input min-w-64"
            />
          </label>
          <label className="flex flex-1 flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              Where you saw it (optional)
            </span>
            <input
              value={addLink}
              onChange={(e) => setAddLink(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void onAddGame();
              }}
              placeholder="https://… (Instagram, X, Steam, article)"
              aria-label="Link where you saw the game"
              className="input min-w-64"
            />
          </label>
          <button
            type="button"
            onClick={() => void onAddGame()}
            disabled={adding || addName.trim() === ''}
            className="btn-primary"
          >
            {adding ? 'Dispatching…' : 'Add & research'}
          </button>
        </div>
      </div>

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No tracked games yet. Add one above by name to dispatch research, or capture a store link from the Inbox."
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
                          none yet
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
