//! Read-only native logic for the Game Intelligence OS.
//!
//! This crate is intentionally **Tauri-free** so it can be unit-tested with `cargo test` in
//! seconds, without building the desktop shell. `apps/desktop/src-tauri` re-exposes these functions
//! as `#[tauri::command]`s. The trust-boundary rules (02-architecture §6; 13-security §2/§6) are
//! enforced here:
//!   - Local project data is opened READ-ONLY and only read/stat/scanned — never written (PR-005).
//!   - Secret VALUES never leave: `keychain_get` returns existence only; `scan_secrets` returns
//!     redacted findings only.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Result types (camelCase JSON so the TS wrappers in src/lib/tauri.ts map 1:1).
// ---------------------------------------------------------------------------

/// One redacted secret finding (13-security §6.2). NEVER carries the raw secret.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    pub redacted: String,
    /// "high" | "medium" | "low".
    pub severity: String,
    pub suggested_action: String,
    pub rule_id: String,
    pub byte_offset: usize,
}

/// One file row from the walker (07-internal-library-indexers file manifest).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileManifestEntry {
    pub path: String,
    pub rel_path: String,
    pub file_kind: String,
    pub size_bytes: u64,
    pub content_hash: String,
    pub is_binary: bool,
    pub mtime_unix: i64,
    pub upload_blocked: bool,
    pub secret_findings: Vec<SecretFinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkProjectResult {
    pub root_path: String,
    pub engine: Option<String>,
    pub files_seen: usize,
    pub files: Vec<FileManifestEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashFileResult {
    pub path: String,
    pub hash: String,
    pub algo: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSecretsResult {
    pub path: String,
    pub findings: Vec<SecretFinding>,
    pub upload_blocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeychainGetResult {
    pub provider: String,
    pub scope_label: String,
    /// Whether a credential exists — the VALUE is never returned (13-security §2).
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeychainSetResult {
    pub ok: bool,
}

// ---------------------------------------------------------------------------
// Engine detection + ignore rules (07-internal-library-indexers; 13-security §6.1).
// ---------------------------------------------------------------------------

pub fn detect_engine(root: &Path) -> Option<String> {
    if root.join("project.godot").exists() {
        return Some("godot".to_string());
    }
    if root.join("Assets").is_dir() && root.join("ProjectSettings").is_dir() {
        return Some("unity".to_string());
    }
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().ends_with(".project.json") {
                return Some("roblox".to_string());
            }
        }
    }
    None
}

/// Directory names excluded at the walk layer regardless of .gitignore.
pub fn is_excluded_dir(name: &str) -> bool {
    matches!(
        name,
        "Library" | "Temp" | "Obj" | "Logs" | "UserSettings" // Unity generated/local
            | ".import"                                        // Godot import cache
            | ".git" | ".svn" | "node_modules"                 // VCS / tooling
    )
}

pub fn classify_file_kind(path: &Path, engine: &Option<String>) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match (engine.as_deref(), ext.as_str()) {
        (Some("godot"), "tscn") => "godot_scene".into(),
        (Some("godot"), "tres") => "godot_resource".into(),
        (Some("godot"), "gd") => "gdscript".into(),
        (Some("godot"), "gdshader") => "gdshader".into(),
        (Some("unity"), "meta") => "unity_meta".into(),
        (Some("unity"), "unity") => "unity_scene".into(),
        (Some("unity"), "prefab") => "unity_prefab".into(),
        (Some("unity"), "cs") => "csharp".into(),
        (Some("unity"), "asmdef") => "unity_asmdef".into(),
        (Some("roblox"), "luau") | (Some("roblox"), "lua") => "luau_module".into(),
        _ => "other".into(),
    }
}

// ---------------------------------------------------------------------------
// Secret scanning (13-security §2.2/§6.2). Detection = regex provider patterns.
// ---------------------------------------------------------------------------

fn secret_rules() -> Vec<(&'static str, regex::Regex, &'static str, &'static str)> {
    vec![
        (
            "provider_api_key",
            regex::Regex::new(r"sk-[A-Za-z0-9]{20,}").unwrap(),
            "high",
            "move_to_keychain; rotate key",
        ),
        (
            "aws_access_key",
            regex::Regex::new(r"AKIA[0-9A-Z]{16}").unwrap(),
            "high",
            "move_to_keychain; rotate key",
        ),
        (
            "github_pat",
            regex::Regex::new(r"(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}").unwrap(),
            "high",
            "revoke token; move to keychain",
        ),
        (
            "private_key_block",
            regex::Regex::new(r"-----BEGIN (?:RSA |EC )?PRIVATE KEY-----").unwrap(),
            "high",
            "remove from project; store in keychain",
        ),
        (
            "auth_header",
            regex::Regex::new(r"(?i)(?:bearer|authorization)\s*[:=]\s*\S+").unwrap(),
            "medium",
            "use a credential handle, not an inline header",
        ),
        (
            "password_assignment",
            regex::Regex::new(r#"(?i)password\s*[:=]\s*["']?\S+"#).unwrap(),
            "medium",
            "move secret to .env excluded from index",
        ),
    ]
}

/// Replace the matched secret body with bullets. NEVER returns the raw secret.
fn redact_match(rule_id: &str, m: &str) -> String {
    let visible = m.chars().take(4).collect::<String>();
    format!("{rule_id}: {visible}{}", "\u{2022}".repeat(8))
}

pub fn scan_text_for_secrets(text: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for (rule_id, re, severity, action) in secret_rules() {
        for m in re.find_iter(text) {
            findings.push(SecretFinding {
                redacted: redact_match(rule_id, m.as_str()),
                severity: severity.to_string(),
                suggested_action: action.to_string(),
                rule_id: rule_id.to_string(),
                byte_offset: m.start(),
            });
        }
    }
    findings
}

pub fn blocks_egress(findings: &[SecretFinding]) -> bool {
    findings
        .iter()
        .any(|f| f.severity == "high" || f.severity == "medium")
}

/// Heuristic binary check: NUL byte in the first 8KB.
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|&b| b == 0)
}

// ---------------------------------------------------------------------------
// Public operations (the Tauri commands are thin wrappers over these).
// ---------------------------------------------------------------------------

/// Read-only, gitignore-aware project walk (PR-005). No file is created/modified/deleted/moved.
pub fn walk_project(root_path: &str) -> Result<WalkProjectResult, String> {
    let root = PathBuf::from(root_path);
    if !root.is_dir() {
        return Err(format!("not a directory: {root_path}"));
    }
    let engine = detect_engine(&root);

    let walker = ignore::WalkBuilder::new(&root)
        .hidden(false) // keep dotfiles like .gdignore visible for handling
        .git_ignore(true)
        .git_global(false)
        // Honor a project's .gitignore even when the folder is not (yet) a git repo: the `ignore`
        // crate requires a .git dir by default, but a present .gitignore signals intent regardless.
        .require_git(false)
        .filter_entry(|entry| {
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                if let Some(name) = entry.file_name().to_str() {
                    return !is_excluded_dir(name);
                }
            }
            true
        })
        .build();

    let mut files = Vec::new();
    for result in walker {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue, // skip unreadable entries; never fail the whole walk
        };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let rel_path = path
            .strip_prefix(&root)
            .unwrap_or(path)
            .to_string_lossy()
            .to_string();

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let size_bytes = meta.len();
        let mtime_unix = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);

        // READ-ONLY read of the prefix for the binary check + secret scan; never a write handle.
        let bytes = std::fs::read(path).unwrap_or_default();
        let is_binary = looks_binary(&bytes);
        let secret_findings = if is_binary {
            Vec::new()
        } else {
            scan_text_for_secrets(&String::from_utf8_lossy(&bytes))
        };
        let upload_blocked = blocks_egress(&secret_findings);

        files.push(FileManifestEntry {
            path: path.to_string_lossy().to_string(),
            rel_path,
            file_kind: classify_file_kind(path, &engine),
            size_bytes,
            content_hash: String::new(), // hashing is a separate pass (hash_file)
            is_binary,
            mtime_unix,
            upload_blocked,
            secret_findings,
        });
    }

    let files_seen = files.len();
    Ok(WalkProjectResult {
        root_path: root_path.to_string(),
        engine,
        files_seen,
        files,
    })
}

/// Content-hash a single file with sha2 (dedupe + change detection).
pub fn hash_file(path: &str) -> Result<HashFileResult, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path).map_err(|e| format!("read failed: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(HashFileResult {
        path: path.to_string(),
        hash: format!("{:x}", hasher.finalize()),
        algo: "sha256".to_string(),
    })
}

/// Scan a file for likely secrets. Returns REDACTED findings only (13-security §6.2).
pub fn scan_secrets(path: &str) -> Result<ScanSecretsResult, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read failed: {e}"))?;
    if looks_binary(&bytes) {
        return Ok(ScanSecretsResult {
            path: path.to_string(),
            findings: Vec::new(),
            upload_blocked: false,
        });
    }
    let findings = scan_text_for_secrets(&String::from_utf8_lossy(&bytes));
    let upload_blocked = blocks_egress(&findings);
    Ok(ScanSecretsResult {
        path: path.to_string(),
        findings,
        upload_blocked,
    })
}

fn keychain_service(provider: &str) -> String {
    format!("com.phoenixfeather.gios:{provider}")
}

/// Store a secret in the OS keychain. The value goes vault-only — never returned/logged.
pub fn keychain_set(
    provider: &str,
    scope_label: &str,
    secret: &str,
) -> Result<KeychainSetResult, String> {
    let entry = keyring::Entry::new(&keychain_service(provider), scope_label)
        .map_err(|e| format!("keychain init failed: {e}"))?;
    entry
        .set_password(secret)
        .map_err(|e| format!("keychain write failed: {e}"))?;
    Ok(KeychainSetResult { ok: true })
}

/// Check whether a credential exists. Returns existence + scope ONLY — never the value.
pub fn keychain_get(provider: &str, scope_label: &str) -> Result<KeychainGetResult, String> {
    let entry = keyring::Entry::new(&keychain_service(provider), scope_label)
        .map_err(|e| format!("keychain init failed: {e}"))?;
    let exists = match entry.get_password() {
        Ok(_value) => true, // value intentionally dropped; never surfaced
        Err(keyring::Error::NoEntry) => false,
        Err(e) => return Err(format!("keychain read failed: {e}")),
    };
    Ok(KeychainGetResult {
        provider: provider.to_string(),
        scope_label: scope_label.to_string(),
        exists,
    })
}

// ---------------------------------------------------------------------------
// Tests — pure logic, no Tauri, no live keychain. Uses unique temp dirs.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("gios-native-{}-{tag}-{n}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
        fn write(&self, rel: &str, contents: &str) {
            let p = self.0.join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(p, contents).unwrap();
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn detects_godot_engine() {
        let t = TempDir::new("godot");
        t.write("project.godot", "[application]\n");
        assert_eq!(detect_engine(t.path()), Some("godot".to_string()));
    }

    #[test]
    fn excludes_generated_dirs() {
        assert!(is_excluded_dir("Library"));
        assert!(is_excluded_dir(".import"));
        assert!(is_excluded_dir("node_modules"));
        assert!(!is_excluded_dir("src"));
        assert!(!is_excluded_dir("Assets"));
    }

    #[test]
    fn classifies_engine_files() {
        let godot = Some("godot".to_string());
        assert_eq!(classify_file_kind(Path::new("a/b.gd"), &godot), "gdscript");
        assert_eq!(classify_file_kind(Path::new("a/s.tscn"), &godot), "godot_scene");
        let unity = Some("unity".to_string());
        assert_eq!(classify_file_kind(Path::new("a/C.cs"), &unity), "csharp");
        assert_eq!(classify_file_kind(Path::new("a/x.meta"), &unity), "unity_meta");
    }

    #[test]
    fn scans_and_redacts_secrets_without_leaking_them() {
        let secret = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
        let findings = scan_text_for_secrets(&format!("const KEY = \"{secret}\";"));
        assert!(!findings.is_empty(), "should detect an sk- key");
        let f = &findings[0];
        assert_eq!(f.severity, "high");
        assert!(!f.redacted.contains(secret), "the raw secret must never appear in a finding");
        assert!(f.redacted.contains('\u{2022}'), "the secret body is bulleted");
        assert!(blocks_egress(&findings), "a high finding blocks egress");
    }

    #[test]
    fn hashes_file_with_sha256() {
        use sha2::{Digest, Sha256};
        let t = TempDir::new("hash");
        let content = "phoenix-feather-game-intelligence-os";
        t.write("f.txt", content);
        let res = hash_file(t.path().join("f.txt").to_str().unwrap()).unwrap();
        assert_eq!(res.algo, "sha256");
        let expected = format!("{:x}", Sha256::digest(content.as_bytes()));
        assert_eq!(res.hash, expected);
    }

    #[test]
    fn walk_is_readonly_and_respects_ignores() {
        let t = TempDir::new("walk");
        t.write("project.godot", "[application]\n");
        t.write("player.gd", "extends Node\n");
        t.write(".gitignore", "ignored.txt\n");
        t.write("ignored.txt", "secret-ish but git-ignored\n");
        t.write("Library/cache.bin", "generated unity noise\n"); // excluded dir
        t.write(".import/asset.import", "godot import cache\n"); // excluded dir

        let res = walk_project(t.path().to_str().unwrap()).unwrap();
        assert_eq!(res.engine, Some("godot".to_string()));
        let rels: Vec<&str> = res.files.iter().map(|f| f.rel_path.as_str()).collect();

        assert!(rels.iter().any(|r| r.ends_with("player.gd")), "indexes source files");
        assert!(rels.iter().any(|r| r.ends_with("project.godot")), "indexes the project file");
        assert!(!rels.iter().any(|r| r.contains("ignored.txt")), "honors .gitignore");
        assert!(!rels.iter().any(|r| r.contains("Library")), "excludes Library/");
        assert!(!rels.iter().any(|r| r.contains(".import")), "excludes .import/");

        // The walk classifies the GDScript file and computes no hash inline (separate pass).
        let gd = res.files.iter().find(|f| f.rel_path.ends_with("player.gd")).unwrap();
        assert_eq!(gd.file_kind, "gdscript");
        assert_eq!(gd.content_hash, "");

        // Read-only invariant: every written file still exists, unchanged, after the walk.
        assert_eq!(fs::read_to_string(t.path().join("player.gd")).unwrap(), "extends Node\n");
    }

    #[test]
    fn keychain_roundtrips_through_a_real_os_store_not_the_mock() {
        // Regression guard for decisions-log D-023 / review CRITICAL C1: keyring MUST compile a
        // platform backend (windows-native / apple-native / secret-service), not the in-memory mock.
        // keychain_set and keychain_get build SEPARATE keyring::Entry instances; the mock store gives
        // each Entry its OWN storage, so a set-then-get across two Entries returns exists=false. A real
        // OS store round-trips (exists=true). We use a unique scope so we never collide with real
        // credentials, and delete it after. If NO OS keystore is available (e.g. headless CI without
        // D-Bus) the write errors and we skip — the test asserts the backend WHEN one exists, it never
        // asserts a keystore is present.
        let provider = "gios-selftest";
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let scope = format!("roundtrip-{}-{n}", std::process::id());
        match keychain_set(provider, &scope, "regression-canary-value") {
            Ok(_) => {
                let got = keychain_get(provider, &scope).expect("keychain_get after a successful set");
                // Best-effort cleanup BEFORE the assertion so a failure still removes the test credential.
                if let Ok(entry) = keyring::Entry::new(&keychain_service(provider), &scope) {
                    let _ = entry.delete_credential();
                }
                assert!(
                    got.exists,
                    "set→get must round-trip on a real OS keystore; exists=false means keyring fell \
                     back to the in-memory MOCK (no platform backend feature compiled — C1 regression)"
                );
            }
            Err(_) => {
                eprintln!("keychain round-trip skipped: no OS keystore available in this environment");
            }
        }
    }
}
