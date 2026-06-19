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
  const cls =
    tone === 'warn'
      ? 'border-amber-500/40 text-amber-300'
      : tone === 'ok'
        ? 'border-emerald-500/40 text-emerald-300'
        : 'border-border text-ink-muted';
  return <span className={`rounded border px-1.5 py-0.5 text-xs ${cls}`}>{children}</span>;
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
      <header className="mb-4">
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold text-ink">Inbox</h1>
          <span className="text-xs text-ink-muted">PR-001</span>
        </div>
        <p className="mt-1 text-sm text-ink-muted">
          Paste a link or a note. A source card appears instantly and is preserved before any
          research — failures become visible states, never lost work.
        </p>
      </header>

      {/* Capture form */}
      <div className="rounded border border-border bg-surface-raised p-4">
        <div className="mb-2 flex gap-2 text-sm">
          <button
            type="button"
            onClick={() => setKind('url')}
            className={`rounded border px-2 py-1 ${kind === 'url' ? 'border-ink text-ink' : 'border-border text-ink-muted'}`}
          >
            URL
          </button>
          <button
            type="button"
            onClick={() => setKind('note')}
            className={`rounded border px-2 py-1 ${kind === 'note' ? 'border-ink text-ink' : 'border-border text-ink-muted'}`}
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
            className="w-full rounded border border-border bg-transparent px-2 py-1.5 text-sm text-ink outline-none"
          />
        ) : (
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="A studio note, observation, or pitch fragment…"
            rows={3}
            className="w-full rounded border border-border bg-transparent px-2 py-1.5 text-sm text-ink outline-none"
          />
        )}

        <div className="mt-2 flex items-center gap-3 text-sm">
          <label className="text-ink-muted">
            Privacy{' '}
            <select
              value={privacyMode}
              onChange={(e) => setPrivacyMode(e.target.value as PrivacyMode)}
              className="rounded border border-border bg-transparent px-1 py-0.5 text-ink"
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
            className="rounded border border-ink px-3 py-1 text-ink disabled:opacity-40"
          >
            Capture
          </button>
        </div>
      </div>

      {/* Core-unreachable banner (UI-spec §3: what failed / what to do next) */}
      {unreachable && (
        <div className="mt-3 rounded border border-amber-500/40 bg-surface-raised p-3 text-sm">
          <p className="font-medium text-amber-300">Core API not reachable</p>
          <p className="mt-1 text-ink-muted">
            No response from <code>{apiBase}</code>. Start the core sidecar:{' '}
            <code>pnpm -C packages/core serve</code> (embedded DB, no Docker). Your captures are
            kept in this list and can be retried.
          </p>
        </div>
      )}

      {/* Source cards */}
      <ul className="mt-4 space-y-2">
        {cards.length === 0 && (
          <li className="rounded border border-border bg-surface-raised p-4 text-sm text-ink-muted">
            No captures yet. Paste a Steam/itch URL or jot a note above.
          </li>
        )}
        {cards.map((c) => (
          <li
            key={c.localId}
            className="rounded border border-border bg-surface-raised p-3 text-sm"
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
                <span className="font-mono text-xs">{c.created.id.slice(0, 8)}</span>
                {c.created.jobs.map((j) => (
                  <Badge key={j.id}>{jobLabel(j)}</Badge>
                ))}
                <button
                  type="button"
                  onClick={() => c.created && void refresh(c.localId, c.created.id)}
                  className="ml-auto rounded border border-border px-1.5 py-0.5 text-xs text-ink-muted"
                >
                  Refresh
                </button>
              </div>
            )}

            {c.status === 'error' && <p className="mt-2 text-amber-300">{c.error}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
