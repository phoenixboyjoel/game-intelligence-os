import { useState } from 'react';
import { Link } from 'react-router-dom';

/**
 * A dismissible "Getting Started" card for first-run orientation. Shows the core loop in three steps
 * and links to the full Guide. Dismissal is remembered in localStorage so it doesn't nag — the full
 * Guide stays available from the nav. Rendered at the top of the Inbox (the default screen).
 */

const DISMISS_KEY = 'gios.onboarding.dismissed.v1';

const STEPS: Array<{ n: number; title: string; body: React.ReactNode }> = [
  {
    n: 1,
    title: 'Add a game',
    body: (
      <>
        Saw a game on a feed? Go to{' '}
        <Link to="/games" className="text-accent hover:text-accent-ink">
          Tracked Games
        </Link>
        , type its name, and hit <span className="text-ink">Add &amp; research</span>. Or paste any
        link (Steam, an article, a post) into the capture bar up top.
      </>
    ),
  },
  {
    n: 2,
    title: 'Agents research it',
    body: (
      <>
        Research broadens sources and composes a <span className="text-ink">cited dossier</span> —
        every field shows its sources, a confidence level, and{' '}
        <span className="text-ink">NA-with-a-reason</span> instead of a guess. Watch the job
        indicator (bottom-left) tick.
      </>
    ),
  },
  {
    n: 3,
    title: 'Review &amp; approve',
    body: (
      <>
        Open the dossier from Tracked Games. A harsh verifier flags weak or contradictory claims;
        you <span className="text-ink">approve</span> what's solid. Agents propose — you decide what
        becomes canonical.
      </>
    ),
  },
];

export function GettingStarted() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (dismissed) return null;

  function dismiss() {
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      /* private mode / no storage — just hide for this session */
    }
    setDismissed(true);
  }

  return (
    <div className="mb-6 overflow-hidden rounded-xl border border-accent-soft bg-surface-raised">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">Welcome to Game Intelligence OS</h2>
          <p className="mt-0.5 text-xs text-ink-muted">
            Turn a game you spotted into a trustworthy, source-cited dossier — in three steps.
          </p>
        </div>
        <button
          type="button"
          onClick={dismiss}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-ink-muted transition-colors hover:border-border-strong hover:text-ink"
        >
          Got it
        </button>
      </div>
      <div className="grid gap-3 p-4 sm:grid-cols-3">
        {STEPS.map((s) => (
          <div key={s.n} className="rounded-lg border border-border bg-surface p-3">
            <div className="flex items-center gap-2">
              <span className="grid h-5 w-5 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent-ink">
                {s.n}
              </span>
              <span className="text-sm font-medium text-ink">{s.title}</span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-ink-muted">{s.body}</p>
          </div>
        ))}
      </div>
      <div className="border-t border-border px-4 py-2.5 text-xs text-ink-muted">
        Want the full tour?{' '}
        <Link to="/help" className="text-accent hover:text-accent-ink">
          Open the guide
        </Link>{' '}
        — every screen explained.
      </div>
    </div>
  );
}
