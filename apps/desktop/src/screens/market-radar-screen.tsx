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

/**
 * Map a confidence label to a trust-palette token color (§8). Color always rides ALONGSIDE the text
 * label below — never alone — so the encoding stays accessible.
 */
function confidenceTone(confidence: string): string {
  switch (confidence.toLowerCase()) {
    case 'confirmed':
      return 'text-trust-confirmed';
    case 'very_likely':
      return 'text-trust-very-likely';
    case 'likely':
      return 'text-trust-likely';
    case 'speculative':
      return 'text-trust-speculative';
    case 'unsupported':
      return 'text-trust-unsupported';
    case 'contradicted':
      return 'text-trust-contradicted';
    default:
      return 'text-ink-muted';
  }
}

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
          aria-label="Game entity id"
          className="input w-72"
        />
      </ScreenHeader>

      {!entityId ? (
        <div className="card p-4 text-sm text-ink-muted">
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
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {rows.map((s) => (
                <div key={s.id} className="card p-4">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-medium text-ink">{s.metric_key}</span>
                    <span className="text-[11px] uppercase tracking-wide text-ink-faint">
                      {s.signal_class}
                    </span>
                  </div>
                  <div className="mt-2 text-lg text-ink">{String(s.value ?? '—')}</div>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
                      confidence:{' '}
                      <span className={`font-medium ${confidenceTone(s.confidence)}`}>
                        {s.confidence}
                      </span>
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] ${
                        s.stale ? 'text-stale' : 'text-ink-muted'
                      }`}
                    >
                      {s.stale ? 'stale' : 'fresh'}
                    </span>
                    {s.is_private && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-policy">
                        private
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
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
