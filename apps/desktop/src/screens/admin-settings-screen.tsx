import { useState } from 'react';
import {
  configureProvider,
  getMetrics,
  getProviderStatus,
  type EnrichmentStatus,
  type ObservabilityMetrics,
} from '../lib/api';
import { useResource } from '../lib/use-resource';
import { DataStates, ScreenHeader } from '../components/data-states';

/**
 * Live-enrichment status banner (UI-spec §6.11). Tells the user at a glance whether interpretive (Tier-5)
 * enrichment is ON — i.e. whether `claude setup-token` (keyless) or an API key is authorized — vs. running
 * deterministically with honest NA cells. The status comes from a REAL auth probe on the core, so it
 * reflects the actual headless credential, not just "the CLI is installed".
 */
function EnrichmentBanner() {
  const { data, loading, unreachable, error, refresh } = useResource(() => getProviderStatus(), []);
  const s = (data ?? null) as EnrichmentStatus | null;
  const live = !!s?.available;
  const tone = loading
    ? { border: 'border-border', text: 'text-ink-muted', dot: 'bg-ink-muted', label: 'Checking…' }
    : live
      ? {
          border: 'border-trust-confirmed/40',
          text: 'text-trust-confirmed',
          dot: 'bg-trust-confirmed',
          label: 'Enrichment LIVE',
        }
      : {
          border: 'border-amber-500/40',
          text: 'text-amber-300',
          dot: 'bg-amber-400',
          label: 'Enrichment OFFLINE',
        };

  return (
    <div className={`rounded-xl border ${tone.border} bg-surface-raised p-4`}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className={`inline-block h-2 w-2 rounded-full ${tone.dot}`} />
          <span className={`text-sm font-medium ${tone.text}`}>{tone.label}</span>
          {s && (
            <span className="text-xs text-ink-muted">
              · provider: {s.defaultProvider}
              {s.installed ? ' · claude CLI ✓' : ''}
              {s.apiKeyConfigured ? ' · API key set' : ''}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-50"
        >
          {loading ? 'Testing…' : 'Re-test'}
        </button>
      </div>
      {unreachable ? (
        <p className="mt-2 text-xs text-ink-muted">
          Core API not reachable — can't check enrichment status.
        </p>
      ) : error ? (
        <p className="mt-2 text-xs text-rose-300">{error}</p>
      ) : s ? (
        <p className="mt-2 text-xs text-ink-muted">
          {s.message}
          {!live && !s.authenticated && (
            <>
              {' '}
              In your own terminal run <code>claude setup-token</code>, then (if it prints a token)
              persist it with <code>setx CLAUDE_CODE_OAUTH_TOKEN "&lt;token&gt;"</code> and
              relaunch. Until then dossiers compose deterministically (interpretive cells stay NA —
              facts and the verifier are unaffected).
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Admin Settings — /settings (PR-008; UI-spec §6.11). Configure provider adapters (provider-agnostic:
 * Claude-first, no SDK lock-in) and view the observability dashboard. KEYS ARE NEVER DISPLAYED — a key
 * is accepted once and forwarded to the OS keychain; only the keychain handle is ever surfaced (§15).
 * The default is the KEYLESS Claude-Code login (run `claude setup-token` once) — no API key needed.
 */
export function AdminSettingsScreen() {
  const metrics = useResource(() => getMetrics(), []);
  const m = (metrics.data ?? null) as ObservabilityMetrics | null;

  const [provider, setProvider] = useState<'claude_code' | 'claude' | 'openai'>('claude');
  const [enabled, setEnabled] = useState(true);
  const [isDefault, setIsDefault] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function onSave() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await configureProvider({
        provider,
        enabled,
        is_default: isDefault,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      });
      setApiKey(''); // never keep the key in component state after submit
      setNotice(
        res.ok
          ? `Saved. Stored handle: ${res.data?.secret_ref ?? '(none)'} (the key itself is never stored or shown).`
          : (res.error?.message ?? 'Save failed.'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Admin Settings"
        serves="PR-008"
        purpose="Configure providers (keys go to the OS keychain, never shown) and view the health dashboard."
        onRefresh={metrics.refresh}
      />

      <div className="space-y-6">
        {/* Live enrichment status — the `claude setup-token` gate, at a glance. */}
        <EnrichmentBanner />

        {/* Provider configuration */}
        <section className="card overflow-hidden">
          <div className="border-b border-border px-4 py-2.5 text-sm font-medium text-ink">
            Provider
          </div>
          <div className="space-y-4 p-4">
            <p className="text-sm text-ink-muted">
              Default is the keyless Claude-Code login (run <code>claude setup-token</code> once —
              no API key). Configure an API-key provider only as a fallback. Keys are write-only
              here.
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
                  Provider
                </span>
                <select
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as typeof provider)}
                  className="input"
                >
                  <option value="claude_code">claude_code (keyless default)</option>
                  <option value="claude">claude (API key)</option>
                  <option value="openai">openai (fallback)</option>
                </select>
              </label>
              <label className="flex flex-1 flex-col gap-1.5">
                <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
                  API key (write-only; goes to keychain — never displayed)
                </span>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={provider === 'claude_code' ? 'not needed for keyless login' : 'sk-…'}
                  className="input min-w-48"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-sm text-ink-muted">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                Enabled
              </label>
              <label className="flex items-center gap-2 text-sm text-ink-muted">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                />
                Default (else fallback)
              </label>
              <button
                type="button"
                onClick={() => void onSave()}
                disabled={busy}
                className="btn-primary ml-auto"
              >
                {busy ? 'Saving…' : 'Save'}
              </button>
            </div>
            {notice && (
              <p className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink-muted">
                {notice}
              </p>
            )}
          </div>
        </section>

        {/* Observability dashboard */}
        <section className="space-y-3">
          <h2 className="text-sm font-medium text-ink">Health dashboard</h2>
          <DataStates
            loading={metrics.loading}
            unreachable={metrics.unreachable}
            error={metrics.error}
            empty={!m}
            emptyText="No metrics available."
          />
          {m && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {Object.entries(m).map(([k, v]) => (
                <div key={k} className="card p-4">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
                    {k.replace(/_/g, ' ')}
                  </div>
                  <div className="mt-1.5 text-lg text-ink">
                    {typeof v === 'object' ? JSON.stringify(v) : String(v)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
