//! Game Intelligence OS — Tauri 2 Rust core.
//!
//! Thin `#[tauri::command]` wrappers over `gios-native-core` (the Tauri-free, unit-tested native
//! logic in ../native-core). Keeping the logic in a separate crate means it is verified by
//! `cargo test` in seconds without building the desktop shell.
//!
//! Trust-boundary rules (02-architecture §6; 13-security §2/§6):
//!   - The WebView never writes Postgres directly; **data ops (create/read sources) go to the TS
//!     core HTTP API** (apps/desktop/src/lib/api.ts) — NOT through a Rust command. The Rust core
//!     only exposes NATIVE capabilities the WebView cannot do safely.
//!   - Local project data is read-only and opt-in to upload (PR-005).
//!   - Secrets never enter the WebView or logs — keychain_get returns existence only.
//!
//! Native command surface:
//!   walk_project  — gitignore-aware, read-only tree walk (PR-005); engine ignores + secret scan
//!   hash_file     — sha2 content hash for dedupe / change detection
//!   scan_secrets  — regex secret scan; returns REDACTED findings only (§6.2)
//!   keychain_get  — existence + scope only (never the secret value) (§2)
//!   keychain_set  — store a secret in the OS keychain (value goes vault-only)

use gios_native_core as native;
use std::sync::Mutex;
use tauri::Manager;

mod core_sidecar;

#[tauri::command]
fn walk_project(root_path: String) -> Result<native::WalkProjectResult, String> {
    native::walk_project(&root_path)
}

#[tauri::command]
fn hash_file(path: String) -> Result<native::HashFileResult, String> {
    native::hash_file(&path)
}

#[tauri::command]
fn scan_secrets(path: String) -> Result<native::ScanSecretsResult, String> {
    native::scan_secrets(&path)
}

#[tauri::command]
fn keychain_set(
    provider: String,
    scope_label: String,
    secret: String,
) -> Result<native::KeychainSetResult, String> {
    native::keychain_set(&provider, &scope_label, &secret)
}

#[tauri::command]
fn keychain_get(
    provider: String,
    scope_label: String,
) -> Result<native::KeychainGetResult, String> {
    native::keychain_get(&provider, &scope_label)
}

/// The per-launch loopback session token, generated in setup() and injected into the core sidecar's
/// env (GIOS_SESSION_TOKEN). The WebView reads it via the command below and presents it as a Bearer on
/// every core HTTP call — so only this app's WebView can read/write the ledger (P9 auth, 13-security).
struct SessionToken(String);

#[tauri::command]
fn gios_session_token(token: tauri::State<'_, SessionToken>) -> String {
    token.0.clone()
}

/// The base URL of the core API the app spawned (on a freshly-chosen free port — see core_sidecar::
/// free_port). The WebView reads this instead of assuming a fixed port, so it always talks to OUR
/// authenticated core, never a process squatting a well-known port (P9 auth).
struct CoreBase(String);

#[tauri::command]
fn gios_core_base(base: tauri::State<'_, CoreBase>) -> String {
    base.0.clone()
}

/// Tauri entrypoint. Spawns the TS core API sidecar on launch (so the app is self-contained) and
/// stops it on exit, registers the read-only native command surface (data ops are HTTP, not IPC).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            walk_project,
            hash_file,
            scan_secrets,
            keychain_set,
            keychain_get,
            gios_session_token,
            gios_core_base
        ])
        .setup(|app| {
            // Resolve the bundled resource dir (prod core entry + pglite resources) and the writable
            // app-data dir that roots ALL persistent state (DB + object store), so the packaged app is
            // self-contained and durable and never writes under the read-only install dir.
            let resource_dir = app.path().resource_dir().ok();
            let data_dir = app.path().app_data_dir().ok();
            // Choose a free port + mint a per-launch session token. The core runs on a port the app
            // picked (never a fixed default), and requires the token — so the WebView always reaches
            // OUR authenticated core and a stray/hostile local process can't drive the ledger (P9 auth).
            let port = core_sidecar::free_port();
            app.manage(CoreBase(format!("http://127.0.0.1:{port}")));
            let token = uuid::Uuid::new_v4().to_string();
            app.manage(SessionToken(token.clone()));
            // Start the core API sidecar; keep the handle in app state so we can stop it on exit.
            app.manage(Mutex::new(core_sidecar::spawn(
                resource_dir,
                data_dir,
                Some(token),
                port,
            )));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Game Intelligence OS Tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<Mutex<core_sidecar::Sidecar>>() {
                    if let Ok(mut sidecar) = state.lock() {
                        sidecar.stop();
                    }
                }
            }
        });
}
