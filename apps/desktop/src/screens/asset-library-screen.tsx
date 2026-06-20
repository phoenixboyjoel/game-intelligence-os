import { useState } from 'react';
import { listAssets, type AssetItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Asset Library — /assets (PR-005). UI-spec §6.7: internal assets with engine compatibility, license,
 * tags, and reuse notes. Read-only provenance (content hash, last-indexed, upload-blocked); indexing
 * never modifies project files (PR-005). For internal Tier-0 facts, confidence/verifier may be NA.
 */
export function AssetLibraryScreen() {
  const [engine, setEngine] = useState('');
  const [q, setQ] = useState('');
  const { data, loading, unreachable, error, refresh } = useResource(
    () => listAssets({ ...(engine ? { engine } : {}), ...(q ? { q } : {}) }),
    [engine, q],
  );
  const rows: AssetItem[] = data?.assets ?? [];

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Asset Library"
        serves="PR-005"
        purpose="Internal assets — engine compatibility, license, tags, reuse notes — indexed read-only."
        onRefresh={refresh}
      >
        <select
          aria-label="Filter by engine"
          value={engine}
          onChange={(e) => setEngine(e.target.value)}
          className="input"
        >
          <option value="">All engines</option>
          <option value="godot">Godot</option>
          <option value="unity">Unity</option>
          <option value="roblox">Roblox</option>
        </select>
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search path / tags…"
          className="input"
        />
      </ScreenHeader>

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No assets indexed yet. Register a project and run an index (POST /projects/{id}/index)."
      />

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Asset</th>
                <th className="px-4 py-2.5 text-left font-medium">Engine</th>
                <th className="px-4 py-2.5 text-left font-medium">Type</th>
                <th className="px-4 py-2.5 text-left font-medium">License</th>
                <th className="px-4 py-2.5 text-left font-medium">Tags</th>
                <th className="px-4 py-2.5 text-left font-medium">Upload</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr
                  key={a.id}
                  className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                >
                  <td className="max-w-xs truncate px-4 py-2.5 text-left text-ink">
                    {a.path_or_uri ?? a.id}
                  </td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{a.engine ?? '—'}</td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{a.asset_type ?? '—'}</td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{a.license_status}</td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">
                    {a.tags.join(', ') || '—'}
                  </td>
                  <td className="px-4 py-2.5 text-left">
                    {a.upload_blocked ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-amber-300">
                        Blocked
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
                        OK
                      </span>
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
