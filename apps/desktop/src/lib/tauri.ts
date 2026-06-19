/**
 * Typed wrappers around the READ-ONLY native Tauri commands implemented in
 * src-tauri/src/lib.rs (thin shims over the unit-tested gios-native-core crate).
 *
 * The WebView never touches the FS, keychain, or canonical truth directly — every native effect
 * crosses Tauri IPC through one of these commands (02-architecture §6 trust-boundary rules):
 *   walk_project  — gitignore-aware read-only tree walk (PR-005)
 *   hash_file     — content hash for dedupe / change detection
 *   keychain_get  — credential existence + scope only (NEVER the raw secret) (13-security §2)
 *   keychain_set  — store a secret in the OS keychain (value goes vault-only)
 *   scan_secrets  — regex secret scan, returns REDACTED findings only (13-security §6.2)
 *
 * Data ops (create/read sources, dossiers, etc.) are NOT native commands — they go to the TS core
 * HTTP API via lib/api.ts. The Rust core only exposes the native capabilities above.
 */

import { invoke } from '@tauri-apps/api/core';

// --- Shared-contract types (mirror gios-native-core camelCase JSON) --------

/** §15/§11 data-boundary ladder (most→least restrictive ordinal). */
export type DataBoundary =
  | 'local_only'
  | 'metadata_only'
  | 'summaries_allowed'
  | 'external_model_allowed'
  | 'full_upload_allowed';

/** Redacted secret finding (13-security §6.2). NEVER the raw secret. */
export interface SecretFinding {
  redacted: string;
  severity: 'high' | 'medium' | 'low';
  suggestedAction: string;
  ruleId: string;
  byteOffset: number;
}

/** One file row from the Rust walker (07-internal-library-indexers file manifest). */
export interface FileManifestEntry {
  path: string;
  relPath: string;
  /** Classified kind, e.g. "godot_scene" | "unity_meta" | "luau_module". */
  fileKind: string;
  sizeBytes: number;
  /** Hex content hash (empty in the walk; populated by hash_file / a hashing pass). */
  contentHash: string;
  isBinary: boolean;
  mtimeUnix: number;
  /** True when a high/medium secret finding gates this file from egress. */
  uploadBlocked: boolean;
  secretFindings: SecretFinding[];
}

export interface WalkProjectResult {
  rootPath: string;
  /** Detected engine if recognizable: "godot" | "unity" | "roblox" | null. */
  engine: string | null;
  filesSeen: number;
  files: FileManifestEntry[];
}

export interface HashFileResult {
  path: string;
  hash: string;
  algo: string; // "sha256"
}

export interface ScanSecretsResult {
  path: string;
  findings: SecretFinding[];
  uploadBlocked: boolean;
}

/** keychain_get result — existence + scope only; NEVER the value (13-security §2). */
export interface KeychainGetResult {
  provider: string;
  scopeLabel: string;
  exists: boolean;
}

/** keychain_set result — success only; the raw secret never crosses back over IPC. */
export interface KeychainSetResult {
  ok: boolean;
}

// --- Command wrappers (camelCase args; Tauri maps them to the snake_case Rust params) ---

/** Read-only, gitignore-aware project walk (PR-005). No project files are mutated. */
export function walkProject(rootPath: string): Promise<WalkProjectResult> {
  return invoke<WalkProjectResult>('walk_project', { rootPath });
}

/** Content-hash a single file (dedupe + change detection). */
export function hashFile(path: string): Promise<HashFileResult> {
  return invoke<HashFileResult>('hash_file', { path });
}

/** Store a secret into the OS keychain. The value goes vault-only — never returned. */
export function keychainSet(
  provider: string,
  scopeLabel: string,
  secret: string,
): Promise<KeychainSetResult> {
  return invoke<KeychainSetResult>('keychain_set', { provider, scopeLabel, secret });
}

/** Check whether a credential exists. Returns existence + scope only — NOT the value. */
export function keychainGet(provider: string, scopeLabel: string): Promise<KeychainGetResult> {
  return invoke<KeychainGetResult>('keychain_get', { provider, scopeLabel });
}

/** Scan a file for likely secrets. Returns REDACTED findings only. */
export function scanSecrets(path: string): Promise<ScanSecretsResult> {
  return invoke<ScanSecretsResult>('scan_secrets', { path });
}

/**
 * The per-launch loopback session token the Rust core minted (P9 auth). lib/api.ts presents it as a
 * Bearer on every core HTTP call so only this WebView can drive the ledger. Outside Tauri (the vite
 * dev server) `invoke` is unavailable, so this rejects and api.ts falls back to no token — matching
 * the dev `serve` core which runs token-less.
 */
export function getSessionToken(): Promise<string> {
  return invoke<string>('gios_session_token');
}

/**
 * The base URL of the core API the Rust app spawned (on a freshly-chosen free port — P9). lib/api.ts
 * calls this so the WebView always reaches OUR authenticated core, not a process on a well-known port.
 * Outside Tauri (the vite dev server) `invoke` rejects → api.ts falls back to its env/loopback default.
 */
export function getCoreBase(): Promise<string> {
  return invoke<string>('gios_core_base');
}
