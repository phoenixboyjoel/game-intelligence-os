import { useState } from 'react';
import { listMarketSignals, type MarketSignalItem } from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Market Radar — /market (PR-007). UI-spec §6.5: signal cards that ALWAYS show source / freshness /
 * confidence — NO invented sales or revenue (§10 market humility). Signals are per-game; paste a
 * game entity id (from Tracked Games) to load its radar. Own-game private analytics are gated by
 * RBAC and are not shown here without the analytics:private:read scope (the §10/§20 data wall).
 */
export function MarketRadarScreen() {
  const [entityId, setEntityId] = useState('');
  const { data, loading, unreachable, error, refresh } = useResource(
    () =>
      entityId
        ? listMarketSignals(entityId)
        : Promise.resolve({
            ok: true,
            data: { signals: [], count: 0 },
            meta: { request_id: 'noop' },
          }),
    [entityId],
  );
  const rows: MarketSignalItem[] = data?.signals ?? [];

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Market Radar"
        serves="PR-007"
        purpose="Signal cards with source, freshness, and confidence — never invented sales (market humility)."
        onRefresh={refresh}
      >
        <input
          type="text"
          value={entityId}
          onChange={(e) => setEntityId(e.target.value.trim())}
          placeholder="Game entity id…"
          className="w-72 rounded border border-border bg-surface px-2 py-1 text-sm text-ink placeholder:text-ink-muted"
        />
      </ScreenHeader>

      {!entityId ? (
        <div className="rounded border border-border bg-surface-raised p-4 text-sm text-ink-muted">
          Paste a game entity id (from Tracked Games) to load its market signals. Every signal shows
          its source, freshness, and confidence — and never an invented sales figure.
        </div>
      ) : (
        <>
          <DataStates
            loading={loading}
            unreachable={unreachable}
            error={error}
            empty={rows.length === 0}
            emptyText="No market signals for this game yet. Signals accrue from store/attention adapters + scheduled refresh."
          />
          {rows.length > 0 && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {rows.map((s) => (
                <div key={s.id} className="rounded border border-border bg-surface-raised p-3">
                  <div className="flex items-baseline justify-between">
                    <span className="text-sm font-medium text-ink">{s.metric_key}</span>
                    <span className="text-xs text-ink-muted">{s.signal_class}</span>
                  </div>
                  <div className="mt-1 text-lg text-ink">{String(s.value ?? '—')}</div>
                  <div className="mt-2 flex flex-wrap gap-2 text-xs">
                    <span className="rounded bg-surface px-1.5 py-0.5 text-ink-muted">
                      confidence: {s.confidence}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 ${s.stale ? 'text-amber-300' : 'text-ink-muted'}`}
                    >
                      {s.stale ? 'stale' : 'fresh'}
                    </span>
                    {s.is_private && (
                      <span className="rounded bg-surface px-1.5 py-0.5 text-violet-300">
                        private
                      </span>
                    )}
                    <span className="rounded bg-surface px-1.5 py-0.5 text-ink-muted">
                      {s.source_item_id ? 'sourced' : 'own-app'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
