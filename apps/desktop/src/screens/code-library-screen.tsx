import { useState } from 'react';
import { listCodeBlocks, type CodeBlockItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Code Library — /code (PR-005). UI-spec §6.8: reusable systems/scripts by module, language,
 * capability tags, and summary. Answers §23's "have we already built a movement controller?"
 * Read-only; secret-bearing files are upload-blocked and never summarized.
 */
export function CodeLibraryScreen() {
  const [engine, setEngine] = useState('');
  const [q, setQ] = useState('');
  const { data, loading, unreachable, error, refresh } = useResource(
    () => listCodeBlocks({ ...(engine ? { engine } : {}), ...(q ? { q } : {}) }),
    [engine, q],
  );
  const rows: CodeBlockItem[] = data?.code_blocks ?? [];

  return (
    <section className="mx-auto max-w-6xl">
      <ScreenHeader
        title="Code Library"
        serves="PR-005"
        purpose="Reusable systems/scripts — module, language, capability tags, summary — indexed read-only."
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
          placeholder="Search module / summary…"
          className="input"
        />
      </ScreenHeader>

      <DataStates
        loading={loading}
        unreachable={unreachable}
        error={error}
        empty={rows.length === 0}
        emptyText="No code blocks indexed yet. Register a project and run an index (POST /projects/{id}/index)."
      />

      {rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-surface text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-4 py-2.5 text-left font-medium">Module</th>
                <th className="px-4 py-2.5 text-left font-medium">Language</th>
                <th className="px-4 py-2.5 text-left font-medium">Capabilities</th>
                <th className="px-4 py-2.5 text-left font-medium">File</th>
                <th className="px-4 py-2.5 text-left font-medium">Upload</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr
                  key={c.id}
                  className="border-t border-border align-top transition-colors hover:bg-surface-overlay/40"
                >
                  <td className="px-4 py-2.5 text-left text-ink">{c.module_name ?? c.id}</td>
                  <td className="px-4 py-2.5 text-left text-ink-muted">{c.language ?? '—'}</td>
                  <td className="px-4 py-2.5 text-left">
                    {(c.capability_tags ?? []).length > 0 ? (
                      <span className="flex flex-wrap gap-1">
                        {(c.capability_tags ?? []).map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted"
                          >
                            {tag}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="text-ink-muted">—</span>
                    )}
                  </td>
                  <td className="max-w-xs truncate px-4 py-2.5 text-left text-ink-muted">
                    {c.file_path ?? '—'}
                  </td>
                  <td className="px-4 py-2.5 text-left">
                    {c.upload_blocked ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-alert">
                        Blocked
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-trust-confirmed">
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
