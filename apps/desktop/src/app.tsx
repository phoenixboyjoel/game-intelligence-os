import { useEffect, useState } from 'react';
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

/**
 * Routing & component map (UI-spec §5): the eleven §13 screens become eleven
 * top-level routes under one persistent app shell. Route paths/nav rail are an
 * implementation choice (beyond spec); the spec names the screens, not the URLs.
 */

// beyond-spec: nav entries drive the persistent rail in <AppShell/>.
const NAV: Array<{ to: string; label: string; pr: string }> = [
  { to: '/inbox', label: 'Inbox', pr: 'PR-001' },
  { to: '/evidence', label: 'Evidence Library', pr: 'PR-001' },
  { to: '/games', label: 'Tracked Games', pr: 'PR-002' },
  { to: '/market', label: 'Market Radar', pr: 'PR-007' },
  { to: '/inspiration', label: 'Inspiration Graph', pr: 'PR-006' },
  { to: '/assets', label: 'Asset Library', pr: 'PR-005' },
  { to: '/code', label: 'Code Library', pr: 'PR-005' },
  { to: '/projects', label: 'Projects', pr: 'PR-005' },
  { to: '/verifier', label: 'Verifier Queue', pr: 'PR-004' },
  { to: '/settings', label: 'Admin Settings', pr: 'PR-008' },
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
      className={`flex items-center gap-2 border-b bg-surface-raised px-4 py-2 ${dragOver ? 'border-sky-400' : 'border-border'}`}
    >
      <input
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void capture();
        }}
        placeholder="Paste or drop a URL, note, or text file to capture instantly (PR-001)…"
        aria-label="Global capture bar"
        className="flex-1 rounded border border-border bg-surface px-3 py-1.5 text-sm text-ink placeholder:text-ink-muted"
      />
      {status && (
        <span
          className={`text-xs ${status.tone === 'ok' ? 'text-emerald-300' : 'text-amber-300'}`}
          role="status"
        >
          {status.text}
        </span>
      )}
      <button
        type="button"
        onClick={() => void capture()}
        disabled={busy || value.trim() === ''}
        className="rounded border border-border px-3 py-1.5 text-sm text-ink-muted hover:text-ink disabled:opacity-50"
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
      <div className="mt-auto rounded border border-amber-500/40 px-2 py-2 text-xs text-amber-300">
        Core offline
      </div>
    );
  }
  const active = jobs?.active ?? 0;
  const queued = jobs?.queued ?? 0;
  const failed = jobs?.failed ?? 0;
  const idle = active === 0 && queued === 0;
  return (
    <div className="mt-auto rounded border border-border px-2 py-2 text-xs text-ink-muted">
      {idle ? (
        'Jobs: idle'
      ) : (
        <span className={active > 0 ? 'text-sky-300' : undefined}>
          Jobs: {active} active · {queued} queued
        </span>
      )}
      {failed > 0 && <span className="ml-1 text-amber-300">· {failed} failed</span>}
    </div>
  );
}

/**
 * app-shell.tsx role per UI-spec §5: persistent nav rail (11 screens) + global
 * capture bar (keeps Inbox capture reachable everywhere — "fast for capture",
 * §19.1 "Never reject at paste time") + a live global job/activity indicator (§19.2).
 */
function AppShell() {
  return (
    <div className="flex h-full">
      <nav
        aria-label="Primary"
        className="flex w-56 shrink-0 flex-col gap-1 border-r border-border bg-surface-raised p-3"
      >
        <div className="px-2 pb-3 text-sm font-semibold tracking-wide text-ink">
          Game Intelligence OS
        </div>
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              [
                'rounded px-2 py-1.5 text-sm',
                isActive ? 'bg-surface text-ink' : 'text-ink-muted hover:text-ink',
              ].join(' ')
            }
          >
            {item.label}
          </NavLink>
        ))}
        {/* beyond-spec: live global job/activity indicator (§19.2). */}
        <JobIndicator />
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* beyond-spec: global capture bar (UI-spec §5). */}
        <CaptureBar />

        <main className="min-h-0 flex-1 overflow-auto p-6">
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
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
