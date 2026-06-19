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
    <section className="mx-auto max-w-5xl">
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
          className="rounded border border-border bg-surface px-2 py-1 text-sm text-ink"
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
          className="rounded border border-border bg-surface px-2 py-1 text-sm text-ink placeholder:text-ink-muted"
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
        <div className="overflow-hidden rounded border border-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface-raised text-ink-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Module</th>
                <th className="px-3 py-2 font-medium">Language</th>
                <th className="px-3 py-2 font-medium">Capabilities</th>
                <th className="px-3 py-2 font-medium">File</th>
                <th className="px-3 py-2 font-medium">Upload</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} className="border-t border-border align-top">
                  <td className="px-3 py-2 text-ink">{c.module_name ?? c.id}</td>
                  <td className="px-3 py-2 text-ink-muted">{c.language ?? '—'}</td>
                  <td className="px-3 py-2 text-ink-muted">
                    {(c.capability_tags ?? []).join(', ') || '—'}
                  </td>
                  <td className="max-w-xs truncate px-3 py-2 text-ink-muted">
                    {c.file_path ?? '—'}
                  </td>
                  <td className="px-3 py-2">
                    {c.upload_blocked ? (
                      <span className="text-amber-300">blocked</span>
                    ) : (
                      <span className="text-ink-muted">ok</span>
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
