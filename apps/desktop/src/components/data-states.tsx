import { apiBase } from '../lib/api';

/**
 * Shared loading / core-unreachable / error / empty panels for the read screens. Keeps every screen
 * honest: a blank list always explains itself (unreachable core, an error, or genuinely no data)
 * rather than rendering an ambiguous empty panel.
 */
export function DataStates(props: {
  loading: boolean;
  unreachable: boolean;
  error: string | null;
  empty: boolean;
  emptyText: string;
}) {
  if (props.unreachable) {
    return (
      <div className="rounded border border-amber-500/40 bg-surface-raised p-3 text-sm">
        <p className="font-medium text-amber-300">Core API not reachable</p>
        <p className="mt-1 text-ink-muted">
          No response from <code>{apiBase}</code>. In dev start it with{' '}
          <code>pnpm -C packages/core serve</code> (the desktop app starts it automatically).
        </p>
      </div>
    );
  }
  if (props.error) {
    return (
      <div className="rounded border border-rose-500/40 bg-surface-raised p-3 text-sm">
        <p className="font-medium text-rose-300">Request failed</p>
        <p className="mt-1 text-ink-muted">{props.error}</p>
      </div>
    );
  }
  if (props.loading) {
    return <p className="text-sm text-ink-muted">Loading…</p>;
  }
  if (props.empty) {
    return (
      <div className="rounded border border-border bg-surface-raised p-4 text-sm text-ink-muted">
        {props.emptyText}
      </div>
    );
  }
  return null;
}

/** A small header for the read screens: title + the PR it serves + a one-line purpose + Refresh. */
export function ScreenHeader(props: {
  title: string;
  serves: string;
  purpose: string;
  onRefresh?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <header className="mb-4 flex items-baseline justify-between gap-4">
      <div>
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold text-ink">{props.title}</h1>
          <span className="text-xs text-ink-muted">{props.serves}</span>
        </div>
        <p className="mt-1 text-sm text-ink-muted">{props.purpose}</p>
      </div>
      <div className="flex items-center gap-2">
        {props.children}
        {props.onRefresh && (
          <button
            type="button"
            onClick={props.onRefresh}
            className="rounded border border-border px-2 py-1 text-sm text-ink-muted hover:text-ink"
          >
            Refresh
          </button>
        )}
      </div>
    </header>
  );
}
