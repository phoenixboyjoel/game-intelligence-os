//! Core API sidecar lifecycle (02-architecture §9.2: "the Rust core spawns it as a sidecar").
//!
//! On app launch the Rust core starts the TypeScript core API (the esbuild bundle
//! `packages/core/dist/gios-core.cjs`, run with the local Node) and stops it on exit, so launching
//! the desktop app gives a fully working ledger with nothing to start by hand. It is tolerant: if a
//! core is already listening (dev `pnpm -F @gios/core serve`), or no bundle/Node is found, it logs
//! and continues — the WebView then shows its "core unreachable" state rather than crashing.
//!
//! Resolution order for the core entry:
//!   1. `GIOS_CORE_JS`  — explicit path to gios-core.cjs (or any node entry)
//!   2. `GIOS_CORE_CMD` — explicit full command (whitespace-split)
//!   3. prod: the Tauri resource dir — `<res>/resources/core`, `<res>/core`, `<res>` — where
//!      `stage-core.mjs` + `tauri.conf.json > bundle.resources` ship gios-core.cjs and the pglite
//!      packages (node resolves the dynamic `import('@electric-sql/pglite*')` from the sibling
//!      node_modules, so the entry MUST run from beside that node_modules).
//!   4. dev:  <repo>/packages/core/dist/gios-core.cjs   (relative to CARGO_MANIFEST_DIR)
//!   5. prod fallback: <exe dir>/gios-core.cjs  and  <exe dir>/resources/core/gios-core.cjs
//! All writable state goes under `data_dir` (the app-data dir passed from lib.rs): the embedded DB via
//! GIOS_DB_DIR (<data>/db) and the content-addressed object store (snapshots/raw payloads) via
//! GIOS_OBJECT_STORE_DIR (<data>/object-store). Both are injected because the sidecar's working dir is
//! the (possibly read-only) install dir — nothing writable may default to cwd.
//! Set `GIOS_CORE_NO_SIDECAR=1` to disable (e.g. when running the core yourself).

use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

/// What spawn() needs to (re)start the core — held so the supervisor can respawn a dead sidecar.
#[derive(Clone, Default)]
struct SpawnConfig {
    port: u16,
    resource_dir: Option<PathBuf>,
    db_dir: Option<PathBuf>,
    obj_dir: Option<PathBuf>,
    /// Per-launch loopback session token injected as GIOS_SESSION_TOKEN (P9 auth). None in dev.
    session_token: Option<String>,
}

/// Owns the spawned core process + a supervisor that respawns it if it dies, and stops it gracefully
/// on app exit. A no-op instance (child=None, no supervisor) is returned when the sidecar is disabled,
/// a core is already listening, or no entry was found.
pub struct Sidecar {
    child: Arc<Mutex<Option<Child>>>,
    stop_flag: Arc<AtomicBool>,
}

/// (Removed core_port(): the app now always uses a freshly-chosen free port, never a fixed default.)

/// Pick a free loopback TCP port by binding to :0 and releasing it; the core then binds it. The tiny
/// TOCTOU window is acceptable for a single-user desktop app and it AVOIDS the fixed-port (8787)
/// squatting that previously let the app silently adopt a core it did not spawn (and thus did not
/// inject the session token into) — closing the P9 auth-bypass. Falls back to 8787 if :0 binding fails.
pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(8787)
}

/// Is a core already listening on the loopback port? (dev `serve`, or a prior instance.)
fn already_listening(port: u16) -> bool {
    let addr = format!("127.0.0.1:{port}");
    match addr.to_socket_addrs().ok().and_then(|mut a| a.next()) {
        Some(sa) => TcpStream::connect_timeout(&sa, Duration::from_millis(300)).is_ok(),
        None => false,
    }
}

/// First existing candidate path for the bundled core entry. `resource_dir` is the Tauri resource
/// dir (prod) when available; the dev repo path and exe-relative paths are always tried too.
fn find_core_js(resource_dir: Option<&PathBuf>) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("GIOS_CORE_JS") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    // prod: the bundled resource dir. tauri.conf `bundle.resources: ["resources/core/**/*"]` lands
    // files at <res>/resources/core; we also probe <res>/core and <res> to be layout-stable.
    if let Some(res) = resource_dir {
        candidates.push(res.join("resources/core/gios-core.cjs"));
        candidates.push(res.join("core/gios-core.cjs"));
        candidates.push(res.join("gios-core.cjs"));
    }
    // dev: repo/packages/core/dist/gios-core.cjs (src-tauri → desktop → apps → repo).
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(repo) = manifest.ancestors().nth(3) {
        candidates.push(repo.join("packages/core/dist/gios-core.cjs"));
    }
    // prod fallback: beside the executable, or in a bundled resources/core dir next to it.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("gios-core.cjs"));
            candidates.push(dir.join("resources/core/gios-core.cjs"));
        }
    }
    candidates.into_iter().find(|p| p.exists())
}

/// Export PORT + every writable-data dir onto the sidecar command. Centralized so the env is identical
/// whether we run the resolved node entry or a custom GIOS_CORE_CMD.
fn apply_env(cmd: &mut Command, port: u16, db_dir: Option<&PathBuf>, obj_dir: Option<&PathBuf>) {
    cmd.env("PORT", port.to_string());
    // Absolute, writable dirs — never the (possibly read-only) install dir. Unset => in-memory/cwd.
    if let Some(db) = db_dir {
        cmd.env("GIOS_DB_DIR", db);
    }
    if let Some(obj) = obj_dir {
        cmd.env("GIOS_OBJECT_STORE_DIR", obj);
    }
}

/// Build the spawn command per the resolution order. Returns None if nothing runnable was found.
fn build_command(cfg: &SpawnConfig) -> Option<Command> {
    let mut cmd = if let Ok(custom) = std::env::var("GIOS_CORE_CMD") {
        let mut parts = custom.split_whitespace();
        let program = parts.next()?;
        let mut c = Command::new(program);
        c.args(parts);
        c
    } else {
        let core_js = find_core_js(cfg.resource_dir.as_ref())?;
        let mut c = Command::new("node");
        c.arg(&core_js);
        if let Some(dir) = core_js.parent() {
            // Run from beside the bundle so Node resolves the sibling node_modules (@electric-sql/*).
            c.current_dir(dir);
        }
        c
    };
    cmd.stdin(Stdio::piped()); // closing this pipe on exit triggers the core's graceful shutdown
    apply_env(&mut cmd, cfg.port, cfg.db_dir.as_ref(), cfg.obj_dir.as_ref());
    if let Some(tok) = &cfg.session_token {
        cmd.env("GIOS_SESSION_TOKEN", tok); // loopback auth — the WebView must present this (P9)
    }
    Some(cmd)
}

/// Spawn the core process once from a config (no supervision) — used by both initial start + respawn.
fn spawn_child(cfg: &SpawnConfig) -> Option<Child> {
    let mut cmd = build_command(cfg)?;
    match cmd.spawn() {
        Ok(child) => {
            eprintln!(
                "[gios] core sidecar started (pid {}) on 127.0.0.1:{}.",
                child.id(),
                cfg.port
            );
            Some(child)
        }
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                eprintln!(
                    "[gios] could not start core sidecar: `node` was not found on PATH. Game \
                     Intelligence OS needs Node.js (>=20) installed and on PATH. Install it from \
                     https://nodejs.org, then relaunch. The app will show 'core unreachable' until then."
                );
            } else {
                eprintln!("[gios] could not start core sidecar: {e}. The app will show 'core unreachable'.");
            }
            None
        }
    }
}

/// A no-op sidecar (nothing spawned; nothing to supervise/stop).
fn noop_sidecar() -> Sidecar {
    Sidecar {
        child: Arc::new(Mutex::new(None)),
        stop_flag: Arc::new(AtomicBool::new(false)),
    }
}

/// Spawn the core sidecar + a supervisor that respawns it if it dies (returns a no-op Sidecar when
/// disabled / a core is already listening / no entry was found). `resource_dir` resolves the bundled
/// entry (prod); `data_dir` (the Tauri app-data dir) roots ALL writable state — the embedded DB
/// (<data>/db) and the object store (<data>/object-store). Both optional so dev still works with None.
pub fn spawn(
    resource_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    session_token: Option<String>,
    port: u16,
) -> Sidecar {
    if std::env::var("GIOS_CORE_NO_SIDECAR").is_ok() {
        eprintln!("[gios] GIOS_CORE_NO_SIDECAR set — not spawning the core sidecar.");
        return noop_sidecar();
    }
    // The app always spawns ITS OWN core on a freshly-chosen free port (passed in) — it never adopts a
    // process it didn't start, so the injected session token is always enforced (P9 auth). A port we
    // just found free shouldn't be listening; if it somehow is, refuse rather than adopt an untrusted core.
    if already_listening(port) {
        eprintln!("[gios] port {port} unexpectedly in use — refusing to adopt an untrusted core (P9).");
        return noop_sidecar();
    }
    // Derive the writable subdirs from the app-data dir and ensure they exist before the core writes.
    let db_dir = data_dir.as_ref().map(|d| d.join("db"));
    let obj_dir = data_dir.as_ref().map(|d| d.join("object-store"));
    for dir in [db_dir.as_ref(), obj_dir.as_ref()].into_iter().flatten() {
        let _ = std::fs::create_dir_all(dir);
    }
    let cfg = SpawnConfig {
        port,
        resource_dir,
        db_dir,
        obj_dir,
        session_token,
    };
    if build_command(&cfg).is_none() {
        eprintln!(
            "[gios] no core entry found (build it with `pnpm -F @gios/core build:bundle`, or set \
             GIOS_CORE_JS/GIOS_CORE_CMD, or run `pnpm -F @gios/core serve`). Showing 'core unreachable'."
        );
        return noop_sidecar();
    }

    let child = Arc::new(Mutex::new(spawn_child(&cfg)));
    let stop_flag = Arc::new(AtomicBool::new(false));

    // Supervisor: if the core dies while the app is running, respawn it (with a short backoff) so a
    // transient crash self-heals instead of silently leaving the UI 'core unreachable' forever.
    {
        let child = Arc::clone(&child);
        let stop_flag = Arc::clone(&stop_flag);
        thread::spawn(move || {
            loop {
                thread::sleep(Duration::from_secs(3));
                if stop_flag.load(Ordering::SeqCst) {
                    return;
                }
                let mut guard = match child.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                // Reap an exited child; if it died (and we're not stopping), respawn it.
                let died = match guard.as_mut() {
                    Some(c) => matches!(c.try_wait(), Ok(Some(_))),
                    None => true,
                };
                if died && !stop_flag.load(Ordering::SeqCst) {
                    eprintln!("[gios] core sidecar is down — respawning…");
                    *guard = spawn_child(&cfg);
                }
            }
        });
    }

    Sidecar { child, stop_flag }
}

impl Sidecar {
    /// Stop the supervised core GRACEFULLY on app exit: signal the supervisor to stand down, drop the
    /// child's stdin so the core flushes + closes its DB cleanly (no SIGKILL mid-write → no PGlite
    /// corruption), wait briefly, then hard-kill only if it ignored the signal.
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        let mut guard = match self.child.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(mut child) = guard.take() {
            // Closing stdin signals graceful shutdown (the core listens for stdin 'end').
            drop(child.stdin.take());
            // Wait up to ~3s for a clean exit, polling so we don't block forever.
            let mut exited = false;
            for _ in 0..30 {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        exited = true;
                        break;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(100)),
                    Err(_) => break,
                }
            }
            if !exited {
                let _ = child.kill(); // last resort if it ignored the graceful signal
            }
            let _ = child.wait();
        }
    }
}
