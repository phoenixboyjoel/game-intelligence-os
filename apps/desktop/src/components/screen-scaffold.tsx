import type { ReactNode } from 'react';

/**
 * screen-scaffold.tsx — shared screen chrome (beyond-spec helper).
 * Renders a screen title + purpose and the universal Empty/Failure Panel
 * contract (UI-spec §3): explain what is MISSING, what FAILED, what PERMISSION is
 * needed, and what the user can do NEXT. Built once and composed by every screen
 * so the four-part contract is identical across all eleven surfaces.
 *
 * It also documents, per screen, where the Critical Trust UI cluster (UI-spec §2:
 * confidence / source count / freshness / stale / NA reason / policy boundary /
 * verifier status) attaches once real data is wired.
 */

export interface ScreenScaffoldProps {
  title: string;
  purpose: string;
  /** PR id(s) this screen serves (UI-spec §5). */
  serves: string;
  /** Where the §2 trust cluster attaches once data is wired. */
  trustClusterNote: string;
  children?: ReactNode;
}

export function ScreenScaffold({
  title,
  purpose,
  serves,
  trustClusterNote,
  children,
}: ScreenScaffoldProps) {
  return (
    <section className="mx-auto max-w-5xl">
      <header className="mb-4">
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold text-ink">{title}</h1>
          <span className="text-xs text-ink-muted">{serves}</span>
        </div>
        <p className="mt-1 text-sm text-ink-muted">{purpose}</p>
      </header>

      {children}

      {/* Universal Empty/Failure Panel (UI-spec §3) — honest placeholder. */}
      <div className="mt-4 rounded border border-border bg-surface-raised p-4 text-sm">
        <p className="font-medium text-ink">Not wired yet</p>
        <ul className="mt-2 space-y-1 text-ink-muted">
          <li>
            <span className="text-ink">Missing:</span> live data — the TS core API/WebSocket is not
            connected in this scaffold.
          </li>
          <li>
            <span className="text-ink">Failed:</span> nothing — this is a stub, not an error.
          </li>
          <li>
            <span className="text-ink">Permission needed:</span> none for the stub.
          </li>
          <li>
            <span className="text-ink">What next:</span> implement the screen body and bind it to
            the API per UI-spec §6.
          </li>
        </ul>
        <p className="mt-3 text-xs text-ink-muted">
          Trust cluster (UI-spec §2): {trustClusterNote}
        </p>
      </div>
    </section>
  );
}
