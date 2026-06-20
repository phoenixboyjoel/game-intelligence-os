import type { ReactNode } from 'react';
import { apiBase } from '../lib/api';

/**
 * Shared loading / core-unreachable / error / empty panels for the read screens. Keeps every screen
 * honest: a blank list always explains itself (unreachable core, an error, or genuinely no data)
 * rather than rendering an ambiguous empty panel. Design-pass: each state has an icon + clear copy.
 */

function Panel({
  tone,
  icon,
  title,
  children,
}: {
  tone: 'amber' | 'rose' | 'muted';
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  const ring =
    tone === 'amber'
      ? 'border-amber-500/40'
      : tone === 'rose'
        ? 'border-rose-500/40'
        : 'border-border';
  const accent =
    tone === 'amber' ? 'text-amber-300' : tone === 'rose' ? 'text-rose-300' : 'text-ink-muted';
  return (
    <div className={`flex items-start gap-3 rounded-xl border ${ring} bg-surface-raised p-4`}>
      <span className={`mt-0.5 shrink-0 ${accent}`}>{icon}</span>
      <div className="min-w-0">
        <p className={`text-sm font-medium ${accent}`}>{title}</p>
        {children && <div className="mt-1 text-sm text-ink-muted">{children}</div>}
      </div>
    </div>
  );
}

const ic = {
  alert: (
    <svg
      className="h-5 w-5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  ),
  empty: (
    <svg
      className="h-5 w-5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" />
    </svg>
  ),
  refresh: (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
      <path d="M3 21v-5h5" />
    </svg>
  ),
};

export function DataStates(props: {
  loading: boolean;
  unreachable: boolean;
  error: string | null;
  empty: boolean;
  emptyText: string;
}) {
  if (props.unreachable) {
    return (
      <Panel tone="amber" icon={ic.alert} title="Core API not reachable">
        No response from <code className="text-ink">{apiBase}</code>. In dev start it with{' '}
        <code className="text-ink">pnpm -C packages/core serve</code> (the desktop app starts it
        automatically).
      </Panel>
    );
  }
  if (props.error) {
    return (
      <Panel tone="rose" icon={ic.alert} title="Request failed">
        {props.error}
      </Panel>
    );
  }
  if (props.loading) {
    return (
      <div className="flex items-center gap-3 px-1 py-6 text-sm text-ink-muted">
        <svg
          className="h-4 w-4 animate-spin text-accent"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
          <path
            d="M21 12a9 9 0 0 0-9-9"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </svg>
        Loading…
      </div>
    );
  }
  if (props.empty) {
    return (
      <Panel tone="muted" icon={ic.empty} title="Nothing here yet">
        {props.emptyText}
      </Panel>
    );
  }
  return null;
}

/** A header for the read screens: title + the PR it serves (as a chip) + a one-line purpose + Refresh. */
export function ScreenHeader(props: {
  title: string;
  serves: string;
  purpose: string;
  onRefresh?: () => void;
  children?: ReactNode;
}) {
  return (
    <header className="mb-5 flex items-start justify-between gap-4 border-b border-border pb-4">
      <div className="min-w-0">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-ink">{props.title}</h1>
          <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-ink-faint">
            {props.serves}
          </span>
        </div>
        <p className="mt-1 text-sm text-ink-muted">{props.purpose}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {props.children}
        {props.onRefresh && (
          <button
            type="button"
            onClick={props.onRefresh}
            className="btn-ghost"
            aria-label="Refresh"
          >
            {ic.refresh}
            <span>Refresh</span>
          </button>
        )}
      </div>
    </header>
  );
}
