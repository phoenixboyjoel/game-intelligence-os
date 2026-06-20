import { useState } from 'react';
import {
  listProjects,
  registerProject,
  indexProject,
  linkProject,
  type ProjectItem,
} from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Projects — /projects/:projectId? (PR-005; UI-spec §6.9). Register a local engine project (a
 * read-only root) and run a hash-based, read-only index (PR-005 — no project file is ever modified)
 * to populate the Asset/Code catalogs. This is where the cross-project intelligence pays off: an
 * indexed project becomes a target the inspiration bridge can link external games to.
 */
export function ProjectsScreen() {
  const { data, loading, unreachable, error, refresh } = useResource(() => listProjects(), []);
  const rows: ProjectItem[] = data?.projects ?? [];
  const [name, setName] = useState('');
  const [engine, setEngine] = useState<'godot' | 'unity' | 'roblox' | 'other'>('godot');
  const [localPath, setLocalPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function onRegister() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await registerProject({
        name: name.trim(),
        engine,
        ...(localPath.trim() ? { local_path: localPath.trim() } : {}),
      });
      if (res.ok) {
        setName('');
        setLocalPath('');
        setNotice('Project registered.');
        refresh();
      } else {
        setNotice(res.error?.message ?? 'Register failed.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function onIndex(p: ProjectItem) {
    if (!p.local_path) {
      setNotice(`"${p.name}" has no local path to index — re-register it with a path.`);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await indexProject(p.id, { root_path: p.local_path, mode: 'full' });
      setNotice(
        res.ok ? `Indexed "${p.name}" (read-only).` : (res.error?.message ?? 'Index failed.'),
      );
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function onLink(p: ProjectItem) {
    const gameId = window.prompt(
      `Link a tracked game's inspiration to "${p.name}" — paste the game id (from Tracked Games):`,
    );
    if (!gameId) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await linkProject(p.id, gameId.trim());
      setNotice(
        res.ok
          ? `Proposed ${res.data?.edges_proposed ?? 0} inspiration edge(s); ${res.data?.missing_capabilities.length ?? 0} missing capability(ies). Review them in Inspiration Graph.`
          : (res.error?.message ?? 'Link failed.'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Projects"
        serves="PR-005"
        purpose="Register a local engine project and run a read-only index to populate the asset/code catalogs."
        onRefresh={refresh}
      />

      {/* Register form */}
      <div className="card mb-4 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              Name
            </span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Fur-ever Yours"
              className="input w-48"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              Engine
            </span>
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value as typeof engine)}
              className="input"
            >
              <option value="godot">Godot</option>
              <option value="unity">Unity</option>
              <option value="roblox">Roblox</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="flex flex-1 flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
              Local path (read-only root)
            </span>
            <input
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              placeholder="C:\\…\\FurEverYours"
              className="input min-w-48"
            />
          </label>
          <button
            type="button"
            onClick={() => void onRegister()}
            disabled={busy || !name.trim()}
            className="btn-primary"
          >
            Register
          </button>
        </div>
        <p className="mt-3 text-xs text-ink-muted">
          Indexing opens project files read-only and hashes them — it never modifies your project
          (PR-005). Secret-bearing files are blocked from upload and never summarized.
        </p>
      </div>
      {notice && (
        <p className="mb-4 rounded-lg border border-border bg-surface-raised px-3 py-2 text-xs text-ink-muted">
          {notice}
        </p>
      )}

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No projects registered yet. Register one above to populate the Asset/Code libraries."
      />

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Project</th>
                <th className="px-4 py-2.5 text-left font-medium">Engine</th>
                <th className="px-4 py-2.5 text-left font-medium">Assets</th>
                <th className="px-4 py-2.5 text-left font-medium">Code</th>
                <th className="px-4 py-2.5 text-left font-medium">Path</th>
                <th className="px-4 py-2.5 text-left font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr
                  key={p.id}
                  className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                >
                  <td className="px-4 py-2.5 text-left font-medium text-ink">{p.name}</td>
                  <td className="px-4 py-2.5 text-left">
                    <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
                      {p.engine ?? '—'}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{p.asset_count}</td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{p.code_count}</td>
                  <td className="max-w-xs truncate px-4 py-2.5 text-left text-ink-muted">
                    {p.local_path ?? '—'}
                  </td>
                  <td className="px-4 py-2.5 text-left">
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onIndex(p)}
                        disabled={busy || !p.local_path}
                        className="rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                        title={
                          p.local_path ? 'Read-only index (PR-005)' : 'Register a local path first'
                        }
                      >
                        Index
                      </button>
                      <button
                        type="button"
                        onClick={() => void onLink(p)}
                        disabled={busy}
                        className="rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                        title="Propose inspiration edges from a tracked game to this project's code"
                      >
                        Link…
                      </button>
                    </div>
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
