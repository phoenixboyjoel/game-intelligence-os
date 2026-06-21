import { useEffect, useState, type ReactNode } from 'react';
import {
  NavLink,
  Outlet,
  RouterProvider,
  createBrowserRouter,
  useNavigate,
} from 'react-router-dom';

import {
  createSource,
  getJobsSummary,
  ApiUnreachableError,
  type JobsSummary,
  type SourceKind,
} from './lib/api';
import { InboxScreen } from './screens/inbox-screen';
import { EvidenceLibraryScreen } from './screens/evidence-library-screen';
import { TrackedGamesScreen } from './screens/tracked-games-screen';
import { DossierViewScreen } from './screens/dossier-view-screen';
import { MarketRadarScreen } from './screens/market-radar-screen';
import { InspirationGraphScreen } from './screens/inspiration-graph-screen';
import { AssetLibraryScreen } from './screens/asset-library-screen';
import { CodeLibraryScreen } from './screens/code-library-screen';
import { ProjectsScreen } from './screens/projects-screen';
import { VerifierQueueScreen } from './screens/verifier-queue-screen';
import { AdminSettingsScreen } from './screens/admin-settings-screen';
import { HelpScreen } from './screens/help-screen';

/**
 * Routing & component map (UI-spec §5): the eleven §13 screens become eleven top-level routes under one
 * persistent app shell. The nav is grouped (Capture / Research / Studio / Admin) so the rail reads as a
 * workflow, not a flat list. Route paths/grouping are an implementation choice (beyond spec).
 */

/* -------------------------------------------------------------------------- */
/* Icons — small inline stroke icons (no icon-font dependency).                */
/* -------------------------------------------------------------------------- */

const ICONS: Record<string, ReactNode> = {
  inbox: (
    <>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" />
    </>
  ),
  evidence: (
    <>
      <path d="M12 2 2 7l10 5 10-5-10-5Z" />
      <path d="m2 12 10 5 10-5" />
      <path d="m2 17 10 5 10-5" />
    </>
  ),
  games: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1.6" />
    </>
  ),
  market: (
    <>
      <path d="M22 7 13.5 15.5 8.5 10.5 2 17" />
      <path d="M16 7h6v6" />
    </>
  ),
  inspiration: (
    <>
      <path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15l-1.9-4.1L5.5 9l4.6-1.4Z" />
      <circle cx="18.5" cy="17.5" r="1" />
    </>
  ),
  assets: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2.5" />
      <circle cx="8.5" cy="8.5" r="1.6" />
      <path d="m21 15-4.5-4.5L5 21" />
    </>
  ),
  code: (
    <>
      <path d="m16 18 6-6-6-6" />
      <path d="m8 6-6 6 6 6" />
    </>
  ),
  projects: (
    <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.6L12 7h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
  ),
  verifier: (
    <>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  settings: (
    <>
      <line x1="4" y1="21" x2="4" y2="14" />
      <line x1="4" y1="10" x2="4" y2="3" />
      <line x1="12" y1="21" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12" y2="3" />
      <line x1="20" y1="21" x2="20" y2="16" />
      <line x1="20" y1="12" x2="20" y2="3" />
      <line x1="1" y1="14" x2="7" y2="14" />
      <line x1="9" y1="8" x2="15" y2="8" />
      <line x1="17" y1="16" x2="23" y2="16" />
    </>
  ),
  spark: <path d="M12 2l2.3 6.2L21 11l-6.7 2.5L12 20l-2.3-6.5L3 11l6.7-2.8L12 2Z" />,
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.2 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.6 2.4-2.6 2.4" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </>
  ),
  capture: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v8" />
      <path d="M8 12h8" />
    </>
  ),
};

function Icon({ name, className = 'h-4 w-4' }: { name: string; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

interface NavItem {
  to: string;
  label: string;
  icon: string;
}
const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: 'Capture',
    items: [
      { to: '/inbox', label: 'Inbox', icon: 'inbox' },
      { to: '/evidence', label: 'Evidence Library', icon: 'evidence' },
    ],
  },
  {
    label: 'Research',
    items: [
      { to: '/games', label: 'Tracked Games', icon: 'games' },
      { to: '/verifier', label: 'Verifier Queue', icon: 'verifier' },
      { to: '/market', label: 'Market Radar', icon: 'market' },
    ],
  },
  {
    label: 'Studio',
    items: [
      { to: '/projects', label: 'Projects', icon: 'projects' },
      { to: '/assets', label: 'Asset Library', icon: 'assets' },
      { to: '/code', label: 'Code Library', icon: 'code' },
      { to: '/inspiration', label: 'Inspiration Graph', icon: 'inspiration' },
    ],
  },
  {
    label: 'Admin',
    items: [{ to: '/settings', label: 'Admin Settings', icon: 'settings' }],
  },
];

/**
 * Global capture bar (UI-spec §5; §19.1 "Never reject at paste time"). Captures a URL or note from
 * anywhere — the source_item is written immediately (PR-001) and the bar NEVER validates/blocks at
 * paste time: a malformed URL still becomes a captured, labeled note. Kind is a heuristic only
 * (http(s):// → url, else note); the core owns canonicalization and any later failure state.
 */
function CaptureBar() {
  const navigate = useNavigate();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [status, setStatus] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  async function capture(rawInput?: string) {
    const raw = (rawInput ?? value).trim();
    if (!raw || busy) return;
    setBusy(true);
    setStatus(null);
    // §19.1: never reject at paste time — anything that isn't an http(s) URL is captured as a note.
    const kind: SourceKind = /^https?:\/\//i.test(raw) ? 'url' : 'note';
    const body = kind === 'url' ? { kind, url: raw } : { kind, text: raw };
    try {
      const res = await createSource(body);
      if (res.ok && res.data) {
        setValue('');
        setStatus({ tone: 'ok', text: `Captured (${res.data.state}).` });
        navigate('/inbox');
      } else {
        // A non-ok envelope still means the source was recorded with a labeled state — surface it.
        setStatus({
          tone: 'err',
          text: res.error?.message ?? 'Capture returned an error envelope.',
        });
      }
    } catch (err) {
      const text =
        err instanceof ApiUnreachableError
          ? 'Core API not reachable — is the sidecar running?'
          : err instanceof Error
            ? err.message
            : 'Capture failed.';
      setStatus({ tone: 'err', text });
    } finally {
      setBusy(false);
    }
  }

  // §13/§19.1: capture by paste OR drag-and-drop. A dropped URL/text is captured directly; a dropped
  // text-like file becomes a note (its contents); other files capture their name (honest — full binary
  // upload to the object store is a later enhancement). Never rejects at drop time.
  async function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    let dropped =
      e.dataTransfer.getData('text/uri-list').trim() || e.dataTransfer.getData('text/plain').trim();
    if (!dropped && e.dataTransfer.files.length > 0) {
      const f = e.dataTransfer.files[0]!;
      dropped =
        f.type.startsWith('text/') || /\.(txt|md|json|csv|log)$/i.test(f.name)
          ? await f.text()
          : f.name;
    }
    if (dropped) {
      setValue(dropped);
      void capture(dropped);
    }
  }

  return (
    <header
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => void onDrop(e)}
      className={`flex items-center gap-3 border-b px-6 py-3 transition-colors ${
        dragOver ? 'border-accent bg-surface-overlay' : 'border-border bg-surface'
      }`}
    >
      <div className="relative flex-1">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint">
          <Icon name="capture" className="h-4 w-4" />
        </span>
        <input
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void capture();
          }}
          placeholder="Paste or drop a link, note, or text file to capture instantly…"
          aria-label="Global capture bar"
          className="w-full rounded-lg border border-border bg-surface-overlay py-2 pl-9 pr-3 text-sm text-ink transition-colors placeholder:text-ink-faint focus:border-accent focus:outline-none"
        />
      </div>
      {status && (
        <span
          className={`max-w-[18rem] truncate text-xs ${
            status.tone === 'ok' ? 'text-trust-confirmed' : 'text-alert'
          }`}
          role="status"
          title={status.text}
        >
          {status.text}
        </span>
      )}
      <button
        type="button"
        onClick={() => void capture()}
        disabled={busy || value.trim() === ''}
        className="btn-primary"
      >
        {busy ? 'Capturing…' : 'Capture'}
      </button>
    </header>
  );
}

/**
 * Global job/activity indicator (§19.2). Polls the core for live worker-job counts so the shell shows
 * REAL activity ("N active · M queued", failures highlighted) instead of a hardcoded placeholder.
 * Cost accounting is a provider-side TODO, so cost is intentionally not faked here.
 */
function JobIndicator() {
  const [jobs, setJobs] = useState<JobsSummary | null>(null);
  const [down, setDown] = useState(false);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await getJobsSummary();
        if (!alive) return;
        if (res.ok && res.data) {
          setJobs(res.data);
          setDown(false);
        }
      } catch {
        if (alive) setDown(true);
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 3000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  if (down) {
    return (
      <div className="mt-auto flex items-center gap-2 rounded-lg border border-amber-500/40 bg-surface px-3 py-2.5 text-xs text-amber-300">
        <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" />
        Core offline
      </div>
    );
  }
  const active = jobs?.active ?? 0;
  const queued = jobs?.queued ?? 0;
  const failed = jobs?.failed ?? 0;
  const idle = active === 0 && queued === 0;
  const dot = active > 0 ? 'bg-accent animate-pulse' : idle ? 'bg-ink-faint' : 'bg-stale';
  return (
    <div className="mt-auto rounded-lg border border-border bg-surface px-3 py-2.5 text-xs">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} />
        <span className="text-ink-muted">
          {idle ? 'Jobs idle' : `${active} active · ${queued} queued`}
        </span>
      </div>
      {failed > 0 && <div className="mt-1 pl-4 text-alert">{failed} failed</div>}
    </div>
  );
}

/**
 * app-shell.tsx role per UI-spec §5: persistent nav rail (11 screens, grouped) + a brand lockup +
 * global capture bar (keeps Inbox capture reachable everywhere — §19.1) + a live job indicator (§19.2).
 */
function AppShell() {
  return (
    <div className="flex h-full bg-bg text-ink">
      <nav
        aria-label="Primary"
        className="flex w-60 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border bg-surface px-3 py-4"
      >
        <div className="flex items-center gap-2.5 px-1.5 pb-2">
          <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent-ink">
            <Icon name="spark" className="h-4 w-4" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold text-ink">Game Intelligence OS</div>
            <div className="text-[11px] text-ink-faint">Phoenix Feather Studios</div>
          </div>
        </div>

        <NavLink
          to="/help"
          className={({ isActive }) =>
            [
              'mt-1 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors',
              isActive
                ? 'bg-accent-soft font-medium text-accent-ink'
                : 'text-ink-muted hover:bg-surface-overlay hover:text-ink',
            ].join(' ')
          }
        >
          <Icon name="help" className="h-4 w-4 shrink-0" />
          <span className="truncate">Guide</span>
        </NavLink>

        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="mt-1">
            <div className="px-2.5 pb-1 pt-2 text-[10px] font-medium uppercase tracking-wider text-ink-faint">
              {group.label}
            </div>
            {group.items.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  [
                    'flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors',
                    isActive
                      ? 'bg-accent-soft font-medium text-accent-ink'
                      : 'text-ink-muted hover:bg-surface-overlay hover:text-ink',
                  ].join(' ')
                }
              >
                <Icon name={item.icon} className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </NavLink>
            ))}
          </div>
        ))}

        {/* beyond-spec: live global job/activity indicator (§19.2). */}
        <JobIndicator />
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* beyond-spec: global capture bar (UI-spec §5). */}
        <CaptureBar />

        <main className="min-h-0 flex-1 overflow-auto px-8 py-7">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

const router = createBrowserRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <InboxScreen /> },
      { path: 'inbox', element: <InboxScreen /> },
      { path: 'evidence', element: <EvidenceLibraryScreen /> },
      { path: 'games', element: <TrackedGamesScreen /> },
      // Dossier View — UI-spec §5: /games/:gameId/dossier/:version?
      { path: 'games/:gameId/dossier/:version?', element: <DossierViewScreen /> },
      { path: 'market', element: <MarketRadarScreen /> },
      { path: 'inspiration', element: <InspirationGraphScreen /> },
      { path: 'assets', element: <AssetLibraryScreen /> },
      { path: 'code', element: <CodeLibraryScreen /> },
      // Projects — UI-spec §5: /projects/:projectId?
      { path: 'projects/:projectId?', element: <ProjectsScreen /> },
      { path: 'verifier', element: <VerifierQueueScreen /> },
      { path: 'settings', element: <AdminSettingsScreen /> },
      { path: 'help', element: <HelpScreen /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
