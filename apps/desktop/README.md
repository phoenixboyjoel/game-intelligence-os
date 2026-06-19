# @gios/desktop — Game Intelligence OS desktop app

The Tauri 2 desktop shell for Phoenix Feather's **Game Intelligence OS**: a Rust
core process hosting a **React 19 + TypeScript + Vite + Tailwind v4** frontend,
talking to the TypeScript core/orchestration layer (`@gios/core`) over loopback
HTTP/WS and to the OS keychain / filesystem through native Rust commands.

This is the **UI surface + native read-only host** layer of the locked
architecture (see `docs/plan/02-architecture.md` §3). Provider adapters, the job
orchestrator, and canonical writes live in `@gios/core`; extraction/parse workers
live in `services/workers`; the schema contract lives in `@gios/shared`.

## What's here

```
apps/desktop/
  index.html              Vite entry; CSP enforced by Tauri
  vite.config.ts          react + @tailwindcss/vite; fixed port 1420; clearScreen false
  tsconfig.json           extends ../../tsconfig.base.json
  src/
    main.tsx              React root
    app.tsx               react-router with all 11 screen routes + persistent app shell
    styles.css            Tailwind v4 (@import "tailwindcss") + semantic trust tokens
    lib/tauri.ts          typed wrappers around the native commands
    components/           Critical Trust UI (UI-spec §2) — built once, composed everywhere
      confidence-badge.tsx  source-count.tsx  stale-warning.tsx
      na-reason.tsx         policy-boundary.tsx  verifier-status.tsx
      screen-scaffold.tsx   (shared screen chrome + universal empty/failure panel, §3)
    screens/              the 11 §13 screens (one route each)
  src-tauri/
    Cargo.toml            tauri 2 + serde + keyring + sha2 + ignore + regex
    tauri.conf.json       productName, identifier com.phoenixfeather.gios, devUrl :1420
    build.rs              tauri-build
    capabilities/main.json  minimal capability set (no direct FS/shell from WebView)
    src/main.rs           thin binary -> lib::run()
    src/lib.rs            READ-ONLY native command stubs
    icons/                placeholder (see icons/README.md)
```

## The eleven screens (UI-spec §5)

| Route | Screen | PR |
|---|---|---|
| `/inbox` | Inbox | PR-001 |
| `/evidence` | Evidence Library | PR-001 |
| `/games` | Tracked Games | PR-002 |
| `/games/:gameId/dossier/:version?` | Dossier View | PR-003, PR-009 |
| `/market` | Market Radar | PR-007 |
| `/inspiration` | Inspiration Graph | PR-006 |
| `/assets` | Asset Library | PR-005 |
| `/code` | Code Library | PR-005 |
| `/projects/:projectId?` | Projects | PR-005 |
| `/verifier` | Verifier Queue | PR-004 |
| `/settings` | Admin Settings | PR-008 |

## Native commands (read-only; `src-tauri/src/lib.rs`)

All native effects cross the Tauri IPC boundary through these — the WebView has no
direct filesystem, shell, or keychain access (architecture §6 trust-boundary rules).

| Command | Purpose | Notes |
|---|---|---|
| `walk_project` | gitignore-aware read-only tree walk (PR-005) | excludes Unity `Library/`, Godot `.import/`, etc.; secret-scans text files in the pass |
| `hash_file` | sha2 content hash | dedupe + change detection |
| `keychain_get` | credential existence + scope | **never returns the value** (security §2) |
| `keychain_set` | store a secret in the OS keychain | value goes vault-only |
| `scan_secrets` | regex secret scan | returns **redacted** findings only (security §6.2) |
| `create_source` | PR-001 universal intake | forwards to the `@gios/core` `/sources` write path; **does not** write canonical truth directly |

## Running (dev)

> Prereqs: Node + pnpm, the Rust toolchain, and the Tauri 2 system deps (on
> Windows: the Microsoft C++ Build Tools + the evergreen WebView2 runtime). A local
> Postgres (see root `docker-compose.yml`) must be up for `@gios/core` to serve the
> API the frontend calls.

```bash
# from the repo root, after `pnpm install`:

# 1. infra (Postgres + pgvector)
docker compose up -d
pnpm --filter @gios/db migrate

# 2. TS core service (loopback HTTP/WS API on 127.0.0.1)
pnpm --filter @gios/core dev

# 3. Python workers (queue consumers)  — services/workers
uv run -- python -m gios_workers.main

# 4. the Tauri shell + Vite HMR inside the WebView
pnpm --filter @gios/desktop tauri:dev
```

Frontend-only (no Rust shell), for fast UI iteration:

```bash
pnpm --filter @gios/desktop dev      # Vite dev server on http://localhost:1420
```

## Building (Windows installer)

```bash
pnpm --filter @gios/desktop tauri icon path/to/source-1024.png   # one-time: real icons
pnpm --filter @gios/desktop tauri:build                          # -> MSI + NSIS
```

## Non-negotiables this app honors

- **Read-only local indexing** — the Rust walker never opens a write handle to a
  registered project (PR-005; architecture §6 rule 4).
- **Secrets never reach the WebView/logs** — keychain is the only credential home;
  `keychain_get` returns existence, not value (security §2).
- **Agents propose / humans approve** — the WebView never writes canonical truth;
  `create_source` and all writes route through the `@gios/core` API + audit
  (architecture §6 rules 1–2).
- **NA-with-reason, not blanks; trust cluster on every screen** — the seven
  Critical Trust UI elements (UI-spec §2) are built once in `components/` and
  composed across all eleven screens.

> This scaffold is **files only** — no installs were run. Several paths are honest
> stubs with `TODO` markers (the API/WebSocket binding, the source-chain drawer,
> the job-trace stream). They do not fake behavior.
