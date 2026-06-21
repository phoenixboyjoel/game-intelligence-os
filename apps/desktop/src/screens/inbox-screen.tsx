import { useState, type ReactNode } from 'react';
import {
  apiBase,
  createSource,
  getSource,
  ApiUnreachableError,
  type CreateSourceBody,
  type CreatedSource,
  type PrivacyMode,
  type SourceJob,
} from '../lib/api';
import { ScreenHeader } from '../components/data-states';
import { GettingStarted } from '../components/getting-started';

/**
 * Inbox — /inbox (PR-001). UI-spec §6.1.
 * "Paste/drop anything. Create source item instantly. Show processing state, privacy mode,
 * retry options." The invariant: a source card appears IMMEDIATELY on submit (PR-001 / §19.1
 * "Never reject at paste time") — we render an optimistic card before the API resolves, then
 * reconcile with the durable row the core returns. Data ops go over HTTP to the core sidecar
 * (lib/api.ts); native effects (file walk, keychain) are separate Tauri commands (lib/tauri.ts).
 */

type Kind = 'url' | 'note';

interface Card {
  localId: string;
  kind: Kind;
  input: string;
  privacyMode: PrivacyMode;
  status: 'submitting' | 'created' | 'error';
  created?: CreatedSource;
  idempotent?: boolean;
  error?: string;
}

const PRIVACY_MODES: PrivacyMode[] = [
  'local_only',
  'metadata_only',
  'summaries_allowed',
  'external_model_allowed',
  'full_upload_allowed',
];

function jobLabel(j: SourceJob): string {
  const verb = j.type ?? j.job_type ?? 'job';
  const state = j.state ?? j.status ?? 'queued';
  return `${verb} · ${j.lane} · ${state}`;
}

function Badge({
  children,
  tone = 'default',
}: {
  children: ReactNode;
  tone?: 'default' | 'warn' | 'ok';
}) {
  const accent =
    tone === 'warn' ? 'text-amber-300' : tone === 'ok' ? 'text-trust-confirmed' : 'text-ink-muted';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-[11px] ${accent}`}
    >
      {children}
    </span>
  );
}

export function InboxScreen() {
  const [kind, setKind] = useState<Kind>('url');
  const [input, setInput] = useState('');
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>('metadata_only');
  const [cards, setCards] = useState<Card[]>([]);
  const [unreachable, setUnreachable] = useState(false);
  // monotonic local id without Date.now()/random (keeps it deterministic + lint-clean).
  const [seq, setSeq] = useState(0);

  async function capture() {
    const value = input.trim();
    if (!value) return; // the only client-side guard; the core is the source of truth (PR-001).

    const localId = `local-${seq}`;
    setSeq((n) => n + 1);
    const optimistic: Card = { localId, kind, input: value, privacyMode, status: 'submitting' };
    setCards((cs) => [optimistic, ...cs]);
    setInput('');

    const body: CreateSourceBody =
      kind === 'url'
        ? { kind: 'url', url: value, privacyMode }
        : { kind: 'note', text: value, privacyMode };

    try {
      const res = await createSource(body);
      setUnreachable(false);
      setCards((cs) =>
        cs.map((c) =>
          c.localId !== localId
            ? c
            : res.ok && res.data
              ? {
                  ...c,
                  status: 'created',
                  created: res.data,
                  idempotent: res.meta.idempotent ?? false,
                }
              : { ...c, status: 'error', error: res.error?.message ?? 'capture failed' },
        ),
      );
    } catch (err) {
      if (err instanceof ApiUnreachableError) setUnreachable(true);
      setCards((cs) =>
        cs.map((c) =>
          c.localId === localId
            ? {
                ...c,
                status: 'error',
                error: err instanceof Error ? err.message : 'capture failed',
              }
            : c,
        ),
      );
    }
  }

  async function refresh(localId: string, id: string) {
    try {
      const res = await getSource(id);
      if (res.ok && res.data) {
        setCards((cs) =>
          cs.map((c) =>
            c.localId === localId && c.created
              ? { ...c, created: { ...c.created, state: res.data!.state, jobs: res.data!.jobs } }
              : c,
          ),
        );
      }
    } catch {
      setUnreachable(true);
    }
  }

  return (
    <section className="mx-auto max-w-5xl">
      <ScreenHeader
        title="Inbox"
        serves="PR-001"
        purpose="Paste a link or a note. A source card appears instantly and is preserved before any research — failures become visible states, never lost work."
      />

      <GettingStarted />

      <div className="space-y-4">
        {/* Capture form */}
        <div className="card p-4">
          <div className="mb-3 inline-flex gap-1 rounded-lg border border-border bg-surface p-0.5">
            <button
              type="button"
              onClick={() => setKind('url')}
              className={`rounded-md px-3 py-1 text-sm transition-colors ${
                kind === 'url'
                  ? 'bg-accent-soft font-medium text-accent-ink'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              URL
            </button>
            <button
              type="button"
              onClick={() => setKind('note')}
              className={`rounded-md px-3 py-1 text-sm transition-colors ${
                kind === 'note'
                  ? 'bg-accent-soft font-medium text-accent-ink'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              Note
            </button>
          </div>

          {kind === 'url' ? (
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void capture();
              }}
              placeholder="https://store.steampowered.com/app/..."
              className="input w-full"
            />
          ) : (
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="A studio note, observation, or pitch fragment…"
              rows={3}
              className="input w-full"
            />
          )}

          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">
                Privacy
              </span>
              <select
                value={privacyMode}
                onChange={(e) => setPrivacyMode(e.target.value as PrivacyMode)}
                className="input"
              >
                {PRIVACY_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void capture()}
              disabled={!input.trim()}
              className="btn-primary"
            >
              Capture
            </button>
          </div>
        </div>

        {/* Core-unreachable banner (UI-spec §3: what failed / what to do next) */}
        {unreachable && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-surface-raised p-4">
            <span className="mt-0.5 shrink-0 text-amber-300" aria-hidden="true">
              <svg
                className="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-amber-300">Core API not reachable</p>
              <p className="mt-1 text-sm text-ink-muted">
                No response from <code className="text-ink">{apiBase}</code>. Start the core
                sidecar: <code className="text-ink">pnpm -C packages/core serve</code> (embedded DB,
                no Docker). Your captures are kept in this list and can be retried.
              </p>
            </div>
          </div>
        )}

        {/* Source cards */}
        {cards.length === 0 ? (
          <div className="card px-4 py-3 text-sm text-ink-muted">
            No captures yet. Paste a Steam/itch URL or jot a note above.
          </div>
        ) : (
          <ul className="overflow-hidden rounded-xl border border-border bg-surface-raised">
            <li className="border-b border-border px-4 py-2.5 text-sm font-medium text-ink">
              Captures · {cards.length}
            </li>
            {cards.map((c) => (
              <li
                key={c.localId}
                className="border-t border-border px-4 py-3 text-sm transition-colors hover:bg-surface-overlay/40"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-ink">{c.input}</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Badge>{c.kind}</Badge>
                    {c.status === 'submitting' && <Badge>submitting…</Badge>}
                    {c.status === 'created' && <Badge tone="ok">{c.created?.state}</Badge>}
                    {c.status === 'error' && <Badge tone="warn">error</Badge>}
                    <Badge>{c.privacyMode}</Badge>
                    {c.idempotent && <Badge>existing</Badge>}
                  </div>
                </div>

                {c.created && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-ink-muted">
                    <span className="font-mono text-xs text-ink-faint">
                      {c.created.id.slice(0, 8)}
                    </span>
                    {c.created.jobs.map((j) => (
                      <Badge key={j.id}>{jobLabel(j)}</Badge>
                    ))}
                    <button
                      type="button"
                      onClick={() => c.created && void refresh(c.localId, c.created.id)}
                      className="ml-auto rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink"
                    >
                      Refresh
                    </button>
                  </div>
                )}

                {c.status === 'error' && <p className="mt-2 text-amber-300">{c.error}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
