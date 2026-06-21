/**
 * Typed client for the TS core HTTP API (packages/core/src/api/server.ts).
 *
 * Architecture (ADR-0004 / decisions-log): the WebView reaches the ledger over localhost HTTP
 * (the API "owns permissions and canonical write paths", 02-architecture §3). NATIVE-only effects
 * (read-only file walk, hashing, OS keychain, secret scan) cross Tauri IPC via lib/tauri.ts — NOT
 * here. The Rust core spawns the core sidecar and provides its base URL; in dev (vite) it defaults
 * to the loopback port the `serve` script binds.
 */

import { getSessionToken, getCoreBase } from './tauri';

const API_BASE =
  (import.meta.env as Record<string, string | undefined>).VITE_GIOS_API_BASE ??
  'http://127.0.0.1:8787';

// ---- Response envelope (mirrors packages/core ApiResponse) ----
export interface ApiError {
  code: string;
  message: string;
  na_reason?: string;
  retryable?: boolean;
}
export interface ApiMeta {
  request_id: string;
  idempotent?: boolean;
}
export interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: ApiError;
  meta: ApiMeta;
}

// ---- Source contracts (mirror the live core endpoints) ----
export type SourceKind = 'url' | 'note' | 'file' | 'screenshot' | 'local_path';
export type PrivacyMode =
  | 'local_only'
  | 'metadata_only'
  | 'summaries_allowed'
  | 'external_model_allowed'
  | 'full_upload_allowed';

export interface CreateSourceBody {
  kind: SourceKind;
  url?: string;
  text?: string;
  localPath?: string;
  privacyMode?: PrivacyMode;
  tags?: string[];
}

/** A queued/processing job chip on a source card. Field names span POST (type/state) and GET. */
export interface SourceJob {
  id: string;
  type?: string;
  job_type?: string;
  lane: string;
  state?: string;
  status?: string;
}

/** The data returned by POST /sources (creation result). */
export interface CreatedSource {
  id: string;
  state: string;
  source_type: SourceKind;
  canonical_url: string | null;
  content_hash: string | null;
  privacy_mode: PrivacyMode;
  jobs: SourceJob[];
  submitted_at: string;
}

/** The data returned by GET /sources/{id} (the full source card). */
export interface SourceCard {
  id: string;
  source_type: string;
  original_url: string | null;
  canonical_url: string | null;
  content_hash: string | null;
  state: string;
  privacy_mode: PrivacyMode;
  submitted_by: string | null;
  submitted_at: string | null;
  fetched_at: string | null;
  jobs: SourceJob[];
}

/** Raised when the core API is unreachable (e.g. the sidecar isn't running in dev). */
export class ApiUnreachableError extends Error {
  constructor(
    public readonly base: string,
    cause: unknown,
  ) {
    super(
      `The Game Intelligence OS core API is not reachable at ${base}. ` +
        `In dev, start it with: pnpm -C packages/core serve`,
    );
    this.name = 'ApiUnreachableError';
    this.cause = cause;
  }
}

// Loopback auth (P9): the Rust core mints a per-launch session token and requires it on every data
// request. Fetch it ONCE (cached) and present it as a Bearer. Outside Tauri (the vite dev server) the
// invoke rejects → null → no header, which matches the token-less dev `serve` core.
let tokenPromise: Promise<string | null> | null = null;
function sessionToken(): Promise<string | null> {
  if (!tokenPromise) tokenPromise = getSessionToken().catch(() => null);
  return tokenPromise;
}

// The core's base URL: in Tauri it's the freshly-chosen free port the app spawned the core on (P9 — so
// we never talk to a process squatting a fixed port); outside Tauri (vite dev) the invoke rejects and
// we fall back to API_BASE (VITE_GIOS_API_BASE / 127.0.0.1:8787). Resolved once, then cached.
let basePromise: Promise<string> | null = null;
function coreBase(): Promise<string> {
  if (!basePromise) basePromise = getCoreBase().catch(() => API_BASE);
  return basePromise;
}

async function call<T>(path: string, init?: RequestInit): Promise<ApiResponse<T>> {
  const [base, token] = await Promise.all([coreBase(), sessionToken()]);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { ...init, headers });
  } catch (cause) {
    throw new ApiUnreachableError(base, cause);
  }
  // Both success and error envelopes are JSON; the handler sets ok/error.
  return (await res.json()) as ApiResponse<T>;
}

export const apiBase = API_BASE;

export function health(): Promise<ApiResponse<{ status: string }>> {
  return call('/health');
}

/** PR-001 immediate capture. Returns the created (or idempotently matched) source. */
export function createSource(body: CreateSourceBody): Promise<ApiResponse<CreatedSource>> {
  return call('/sources', { method: 'POST', body: JSON.stringify(body) });
}

/** Read the full source card (state + jobs + provenance). */
export function getSource(id: string): Promise<ApiResponse<SourceCard>> {
  return call(`/sources/${encodeURIComponent(id)}`);
}

/** One row in the Evidence Library list. */
export interface SourceListItem {
  id: string;
  source_type: string;
  platform: string | null;
  canonical_url: string | null;
  original_url: string | null;
  state: string;
  privacy_mode: PrivacyMode;
  source_tier: string | null;
  last_error: { category?: string; message?: string } | null;
  submitted_at: string | null;
  job_count: string;
}

/** List recent source cards (the Evidence Library). */
export function listSources(
  limit?: number,
): Promise<ApiResponse<{ sources: SourceListItem[]; count: number }>> {
  return call(`/sources${limit ? `?limit=${limit}` : ''}`);
}

// ---- Asset / Code catalogs (P3 — GET /assets, GET /code-blocks) ----

export interface AssetItem {
  id: string;
  project_id: string | null;
  engine: string | null;
  asset_type: string | null;
  path_or_uri: string | null;
  content_hash: string | null;
  license_status: string;
  tags: string[];
  upload_blocked: boolean;
  last_indexed_at: string | null;
}

/** GET /assets — the Asset Library (exact + full-text filters). */
export function listAssets(
  params: { engine?: string; q?: string } = {},
): Promise<ApiResponse<{ assets: AssetItem[]; count: number }>> {
  const qs = new URLSearchParams();
  if (params.engine) qs.set('engine', params.engine);
  if (params.q) qs.set('q', params.q);
  const s = qs.toString();
  return call(`/assets${s ? `?${s}` : ''}`);
}

export interface CodeBlockItem {
  id: string;
  project_id: string | null;
  engine: string | null;
  language: string | null;
  module_name: string | null;
  file_path: string | null;
  summary: string | null;
  capability_tags: string[] | null;
  upload_blocked: boolean;
  last_indexed_at: string | null;
}

/** GET /code-blocks — the Code Library (exact + full-text filters). */
export function listCodeBlocks(
  params: { engine?: string; q?: string } = {},
): Promise<ApiResponse<{ code_blocks: CodeBlockItem[]; count: number }>> {
  const qs = new URLSearchParams();
  if (params.engine) qs.set('engine', params.engine);
  if (params.q) qs.set('q', params.q);
  const s = qs.toString();
  return call(`/code-blocks${s ? `?${s}` : ''}`);
}

// ---- Verifier queue (P1 — GET /verifier-queue) ----

export interface VerifierFindingItem {
  id?: string;
  finding_type?: string;
  field_path?: string | null;
  severity?: string;
  explanation?: string;
  recommended_action?: string;
  dossier_id?: string;
  game_id?: string;
}

/** GET /verifier-queue — open verifier findings awaiting resolution (PR-004). */
export function getVerifierQueue(
  limit?: number,
): Promise<ApiResponse<{ findings: VerifierFindingItem[]; count: number }>> {
  return call(`/verifier-queue${limit ? `?limit=${limit}` : ''}`);
}

/**
 * POST /verifier-findings/{id}/resolve — resolve a finding by id (with a reason). Clears
 * contradiction findings too (closing their claim_contradictions edges) — the path claim-review
 * can't reach because a contradiction finding has no field_path. Audited as a human override.
 */
export function resolveFinding(
  id: string,
  reason: string,
): Promise<ApiResponse<{ id: string; status: string; closed_contradictions: number }>> {
  return call(`/verifier-findings/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

// ---- Market signals (P5 — GET /market/signals) ----

export interface MarketSignalItem {
  id: string;
  signal_class: string;
  metric_key: string;
  value: unknown;
  confidence: string;
  is_private: boolean;
  source_item_id: string | null;
  observed_at: string;
  last_checked_at: string;
  stale_after: string | null;
  stale: boolean;
}

/** GET /market/signals — sourced, fresh, confidence-bearing signals for a game (PR-007). */
export function listMarketSignals(
  entityId: string,
): Promise<ApiResponse<{ signals: MarketSignalItem[]; count: number }>> {
  return call(`/market/signals?entity_id=${encodeURIComponent(entityId)}`);
}

// ---- Tracked games (P2/P8 — GET /games) ----

export interface GameItem {
  id: string;
  canonical_name: string;
  external_ids: Record<string, unknown> | null;
  updated_at: string | null;
  claim_count: string;
  dossier_id: string | null;
  dossier_version: number | null;
  dossier_status: string | null;
}

/** GET /games — the tracked-game catalog (each with its latest dossier state + claim count). */
export function listGames(
  params: { q?: string; limit?: number } = {},
): Promise<ApiResponse<{ games: GameItem[]; count: number }>> {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.limit) qs.set('limit', String(params.limit));
  const s = qs.toString();
  return call(`/games${s ? `?${s}` : ''}`);
}

// ---- Jobs summary (P8 — GET /jobs/summary, the live activity indicator) ----

export interface JobsSummary {
  active: number;
  queued: number;
  paused: number;
  failed: number;
  by: Record<string, number>;
}

/** GET /jobs/summary — live worker-job counts for the global activity indicator (§19.2). */
export function getJobsSummary(): Promise<ApiResponse<JobsSummary>> {
  return call('/jobs/summary');
}

// ---- Dossier (P1/P7 — GET /dossiers/{id}, POST /dossiers/{id}/approve) ----

/** A field cell in the dossier_json (the §2 trust cluster: confidence + sources + NA reason). */
export interface DossierCell {
  value: unknown;
  claim_type: 'fact' | 'interpretation' | 'prediction' | 'internal' | string;
  confidence: string; // confirmed|very_likely|likely|speculative|contradicted|NA|...
  confidence_score?: number;
  na_reason?: string;
  analysis_basis?: string;
  source_ids?: string[];
  claim_ids?: string[];
  last_checked_at?: string;
  stale_after?: string;
  verifier_status?: string;
}

/** The composed dossier document (the §8/§22 shape from @gios/shared). Sections are nested cells. */
export interface DossierJson {
  game_id: string;
  version: number | string;
  status: string;
  sections: Record<string, Record<string, DossierCell>>;
  evidence_table: Array<{
    claim_id?: string;
    field_path?: string;
    source_id?: string | null;
    tier?: string;
    confidence?: string;
    [k: string]: unknown;
  }>;
  bibliography?: Array<Record<string, unknown>>;
  verifier_report?: {
    verdict?: string;
    approval_blockers?: unknown[];
    findings?: Array<Record<string, unknown>>;
  } | null;
  [k: string]: unknown;
}

/** The game_dossiers row returned by GET /dossiers/{id}. */
export interface DossierRecord {
  id: string;
  game_id: string;
  version: number;
  status: string;
  dossier_json: DossierJson;
  verifier_report: DossierJson['verifier_report'];
  approved_by: string | null;
  approved_at: string | null;
  generated_at: string | null;
}

/** GET /dossiers/{id} — the versioned, cited dossier + verifier report (by dossier row id). */
export function getDossier(id: string): Promise<ApiResponse<DossierRecord>> {
  return call(`/dossiers/${encodeURIComponent(id)}`);
}

/** GET /games/{gameId}/dossier — the latest (or a specific version) dossier for a game. */
export function getGameDossier(
  gameId: string,
  version?: number,
): Promise<ApiResponse<DossierRecord>> {
  return call(
    `/games/${encodeURIComponent(gameId)}/dossier${version ? `?version=${version}` : ''}`,
  );
}

export interface ApproveDossierBody {
  version: number;
  scope: 'whole_version' | 'fields';
  field_paths?: string[];
  rationale?: string;
  override_verifier_blockers?: { finding_ids: string[]; reason: string };
}

/** POST /dossiers/{id}/approve — promote a verified dossier to canonical (humans approve; PR-009). */
export function approveDossier(
  id: string,
  body: ApproveDossierBody,
): Promise<ApiResponse<{ id: string; status: string; version: number; overridden: boolean }>> {
  return call(`/dossiers/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ---- Claim review (P7 — POST /claims/{id}/review) ----

export interface ReviewClaimBody {
  action: 'approve' | 'reject' | 'mark_na' | 'request_source' | 'refresh';
  na_reason?: string; // required for mark_na
  reason?: string; // required for reject; override justification for approve over a blocker
  source_query?: string; // hint for request_source
}

/** POST /claims/{id}/review — approve/reject/mark_na/request_source/refresh a claim (§3.6). */
export function reviewClaim(id: string, body: ReviewClaimBody): Promise<ApiResponse<unknown>> {
  return call(`/claims/${encodeURIComponent(id)}/review`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ---- Research (P7 — POST /games/{id}/research) ----

export interface StartResearchBody {
  mode: 'start' | 'resume';
  intent?: string;
  budgets?: Record<string, number>;
}

/** POST /games/{id}/research — start a bounded research run (broaden sources + recompose). */
export function startResearch(
  gameId: string,
  body: StartResearchBody = { mode: 'start' },
): Promise<ApiResponse<{ run_id: string; game_id: string; enqueued_sources: number }>> {
  return call(`/games/${encodeURIComponent(gameId)}/research`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** POST /games — track a game by NAME (find-or-create), so it can be researched without a store link. */
export function trackGame(
  name: string,
): Promise<ApiResponse<{ id: string; name: string; created: boolean }>> {
  return call('/games', { method: 'POST', body: JSON.stringify({ name }) });
}

// ---- Inspiration edge review (P4 — POST /inspiration-edges/{id}/review) ----

export interface ReviewEdgeBody {
  action: 'approve' | 'reject';
  ethical_note?: string; // required to approve a close structural borrow (§19.1 ethical-note gate)
  reason?: string; // required for reject
}

/** POST /inspiration-edges/{id}/review — approve/reject an inspiration edge (PR-006). */
export function reviewInspirationEdge(
  id: string,
  body: ReviewEdgeBody,
): Promise<ApiResponse<{ id: string; status: string }>> {
  return call(`/inspiration-edges/${encodeURIComponent(id)}/review`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

// ---- Projects registry (P3/P8 — GET /projects, POST /projects) ----

export interface ProjectItem {
  id: string;
  name: string;
  slug: string;
  engine: string | null;
  local_path: string | null;
  description: string | null;
  default_boundary: string;
  updated_at: string | null;
  asset_count: string;
  code_count: string;
}

/** GET /projects — the internal-project registry. */
export function listProjects(): Promise<ApiResponse<{ projects: ProjectItem[]; count: number }>> {
  return call('/projects');
}

export interface RegisterProjectBody {
  name: string;
  engine?: 'godot' | 'unity' | 'roblox' | 'other';
  local_path?: string;
  description?: string;
}

/** POST /projects — register a local engine project (read-only root) for indexing. */
export function registerProject(
  body: RegisterProjectBody,
): Promise<ApiResponse<{ id: string; name: string; slug: string }>> {
  return call('/projects', { method: 'POST', body: JSON.stringify(body) });
}

// ---- Inspiration graph (P4/P8 — GET /inspiration-edges) ----

export interface InspirationEdgeItem {
  id: string;
  from_kind: string;
  from_id: string;
  to_kind: string;
  to_id: string;
  edge_type: string;
  rationale: string | null;
  ethical_note: string | null;
  evidence_claim_ids: string[];
  confidence: string;
  status: string;
  created_at: string;
}

/** GET /inspiration-edges — external→internal inspiration edges + approval state (PR-006). */
export function listInspirationEdges(
  params: { status?: string; limit?: number } = {},
): Promise<ApiResponse<{ edges: InspirationEdgeItem[]; count: number }>> {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.limit) qs.set('limit', String(params.limit));
  const s = qs.toString();
  return call(`/inspiration-edges${s ? `?${s}` : ''}`);
}

// ---- Project index (P3 — POST /projects/{id}/index) ----

export interface IndexProjectBody {
  root_path: string;
  engine?: 'godot' | 'unity' | 'roblox' | 'auto';
  mode: 'full' | 'incremental';
}

/** POST /projects/{id}/index — read-only, hash-based index of a registered project (PR-005). */
export function indexProject(
  projectId: string,
  body: IndexProjectBody,
): Promise<ApiResponse<unknown>> {
  return call(`/projects/${encodeURIComponent(projectId)}/index`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** POST /projects/{id}/link — run the asset/code linker: propose inspiration edges to a game (PR-006). */
export function linkProject(
  projectId: string,
  gameId: string,
): Promise<
  ApiResponse<{
    edges_proposed: number;
    implied_capabilities: string[];
    missing_capabilities: string[];
  }>
> {
  return call(`/projects/${encodeURIComponent(projectId)}/link`, {
    method: 'POST',
    body: JSON.stringify({ game_id: gameId }),
  });
}

// ---- Admin (P6/P7 — GET /metrics, POST /settings/providers, /backup, /restore) ----

export interface ObservabilityMetrics {
  [k: string]: unknown;
}

/** GET /metrics — the observability dashboard numbers (admin). */
export function getMetrics(): Promise<ApiResponse<ObservabilityMetrics>> {
  return call('/metrics');
}

/** Live interpretive-enrichment status (the `claude setup-token` gate, with API-key fallback). */
export interface EnrichmentStatus {
  defaultProvider: string;
  available: boolean;
  installed: boolean;
  authenticated: boolean;
  apiKeyConfigured: boolean;
  message: string;
}

/** GET /settings/providers/status — is live LLM enrichment authorized right now? (admin). */
export function getProviderStatus(): Promise<ApiResponse<EnrichmentStatus>> {
  return call('/settings/providers/status');
}

export interface ConfigureProviderBody {
  provider: string;
  enabled: boolean;
  is_default?: boolean;
  api_key?: string; // accepted ONCE → keychain handle; never stored/echoed (13-security §2)
  models?: { synthesis?: string; verifier?: string; embeddings?: string };
}

/** POST /settings/providers — configure an adapter + key (via keychain handle) (PR-008). */
export function configureProvider(
  body: ConfigureProviderBody,
): Promise<
  ApiResponse<{ provider: string; enabled: boolean; secret_ref: string; rotated: boolean }>
> {
  return call('/settings/providers', { method: 'POST', body: JSON.stringify(body) });
}
