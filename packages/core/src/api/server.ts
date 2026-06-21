/**
 * HTTP transport for the core API (12-api-spec §1: "the same handlers can be re-exposed as HTTP").
 *
 * The Tauri desktop frontend (apps/desktop) reaches the ledger by calling this localhost server;
 * the Rust core spawns it as a sidecar and injects the DB driver/config (02-architecture §9.2).
 * Native-only capabilities (read-only file walk, hashing, OS keychain, secret scan) stay as Rust
 * Tauri commands — they are NOT served here. This server owns the data/canonical-write paths
 * (the API "owns permissions and canonical write paths", 02-architecture §3).
 *
 * Built on node:http — no framework dependency. Loopback-only by default (a single-user desktop
 * app); never bind a public interface without auth (13-security).
 */
import http from 'node:http';
import { createDb, migrateUp } from '@gios/db';
import { setDbHandle } from '../db/pool.js';
import { drain, type Fetcher } from '../queue/worker.js';
import type { ProviderAdapter } from '../providers/provider-adapter.js';
import { selectAdapter, listAdapters, probeEnrichmentStatus } from '../providers/registry.js';
import { makeP1Fetcher } from '../adapters/index.js';
import {
  postSources,
  getSource,
  getSourcesList,
  getGames,
  getDossier,
  getDossierForGame,
  postApproveDossier,
  postResearch,
  postTrackGame,
  postReviewClaim,
  postResolveFinding,
  postConfigureProvider,
  getJobsSummary,
  getVerifierQueue,
  getProjects,
  registerProject,
  postLinkProject,
  postIndexProject,
  getAssets,
  getCodeBlocks,
  getMarketSignals,
  getInspirationEdges,
  postReviewInspirationEdge,
  type ApiResponse,
  type ApiError,
  type ApproveDossierBody,
  type ReviewClaimBody,
  type ResolveFindingBody,
  type ReviewEdgeBody,
  type StartResearchBody,
  type TrackGameBody,
  type ConfigureProviderBody,
  type IndexProjectBody,
  type RegisterProjectBody,
  type LinkProjectBody,
  type RequestContext,
  sanitizeError,
} from './handlers.js';
import { getObservabilityMetrics } from '../services/observability.js';
import { backupAll, restoreAll, type Backup } from '../services/backup.js';

const HOST = '127.0.0.1'; // loopback only (13-security): never expose the ledger off-host
const DEFAULT_PORT = 8787;

/**
 * Dev request context. TODO (P6): derive principal + scopes from a Tauri-issued local session token
 * (13-security §3). For local single-user dev we grant the read/write scopes the live endpoints use.
 */
function devContext(requestId: string): RequestContext {
  return {
    principalId: 'local-dev',
    scopes: [
      'source:write',
      'source:read',
      'dossier:read',
      'dossier:approve',
      'research:run',
      'claim:review',
      'verifier:read',
      'asset:read',
      'code:read',
      'index:run',
      'market:read',
      'inspiration:approve',
      'admin:providers',
      'admin:metrics',
      'admin:backup',
      // NOTE: analytics:private:read is intentionally NOT granted by default — own-app Steamworks
      // analytics stay behind an explicit role even in local dev (the §10/§20 data wall). Phase 9
      // replaces this hardcoded grant with a Tauri-issued, scoped session token (real auth).
    ],
    requestId,
  };
}

/** Map an ApiError code to an HTTP status (12-api-spec §2.5). */
function statusForError(error: ApiError | undefined): number {
  switch (error?.code) {
    case 'VALIDATION':
      return 400;
    case 'RBAC_DENIED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'POLICY_BLOCKED':
      return 409;
    case 'NOT_IMPLEMENTED':
      return 501;
    default:
      return 500;
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(json);
}

/**
 * Is this Origin our own WebView? The desktop WebView fetches the core CROSS-ORIGIN (dev: the Vite
 * server at http://localhost:1420; prod: the Tauri WebView at tauri://localhost or
 * http(s)://tauri.localhost) and sends an Authorization Bearer header — which makes the browser fire a
 * CORS preflight. Without matching CORS headers the WebView blocks every request and the app shows
 * "core unreachable". We reflect only loopback / Tauri origins; the real security is the loopback bind +
 * the per-launch session token, not CORS (a non-local page can't present the token anyway).
 */
function isAllowedOrigin(origin: string): boolean {
  return (
    /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?$/i.test(origin) ||
    /^tauri:\/\//i.test(origin)
  );
}

/** Set CORS response headers when the request comes from our WebView origin (no-op otherwise). */
function applyCors(req: http.IncomingMessage, res: http.ServerResponse): void {
  const raw = req.headers.origin;
  const origin = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const requestId = crypto.randomUUID();
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  const path = url.pathname;

  try {
    // CORS for the WebView (cross-origin loopback fetch with a Bearer header → needs preflight). Set
    // the headers on every response; answer the preflight OPTIONS up front (it carries no auth header,
    // so it must short-circuit before the token gate).
    applyCors(req, res);
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Liveness — used by the Rust sidecar supervisor to know the core is up. Stays UNauthenticated so
    // the supervisor can poll it without the token.
    if (method === 'GET' && path === '/health') {
      return send(res, 200, { ok: true, data: { status: 'ok' }, meta: { request_id: requestId } });
    }

    // Loopback auth (P9; 13-security §3 / 02-architecture §9.2 step 4): when the Rust core injects a
    // per-launch session token, EVERY data/canonical request must present it as a Bearer — this is
    // what stops any other local process from reading/writing the ledger over 127.0.0.1. The dev
    // `serve` CLI runs with no token (open) for convenience; the packaged app always injects one.
    const sessionToken = process.env.GIOS_SESSION_TOKEN;
    if (sessionToken) {
      const auth = req.headers['authorization'];
      const presented = (Array.isArray(auth) ? auth[0] : auth) ?? '';
      if (presented !== `Bearer ${sessionToken}`) {
        return send(res, 401, {
          ok: false,
          error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid session token.' },
          meta: { request_id: requestId },
        });
      }
    }

    const ctx = devContext(requestId);

    // GET /sources — the Evidence Library list (recent cards).
    if (method === 'GET' && path === '/sources') {
      const limitParam = url.searchParams.get('limit');
      const result = await getSourcesList(ctx, limitParam ? { limit: Number(limitParam) } : {});
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /sources — PR-001 immediate capture.
    if (method === 'POST' && path === '/sources') {
      const body = (await readJsonBody(req)) as Parameters<typeof postSources>[1];
      const result = await postSources(ctx, body);
      return send(res, result.ok ? 201 : statusForError(result.error), result);
    }

    // GET /sources/{id} — the source card.
    const sourceMatch = /^\/sources\/([^/]+)$/.exec(path);
    if (method === 'GET' && sourceMatch) {
      const result = await getSource(ctx, decodeURIComponent(sourceMatch[1]!));
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /jobs/summary — live worker-job counts for the global activity indicator (§19.2).
    if (method === 'GET' && path === '/jobs/summary') {
      const result = await getJobsSummary(ctx);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /verifier-queue — open verifier findings (PR-004).
    if (method === 'GET' && path === '/verifier-queue') {
      const limitParam = url.searchParams.get('limit');
      const result = await getVerifierQueue(ctx, limitParam ? { limit: Number(limitParam) } : {});
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /dossiers/{id}/approve — promote a verified dossier to canonical (§19.1).
    const approveMatch = /^\/dossiers\/([^/]+)\/approve$/.exec(path);
    if (method === 'POST' && approveMatch) {
      const body = (await readJsonBody(req)) as ApproveDossierBody;
      const result = await postApproveDossier(ctx, decodeURIComponent(approveMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /dossiers/{id} — the versioned, cited dossier + verifier report.
    const dossierMatch = /^\/dossiers\/([^/]+)$/.exec(path);
    if (method === 'GET' && dossierMatch) {
      const result = await getDossier(ctx, decodeURIComponent(dossierMatch[1]!));
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /assets — the Asset Library (P3 §3.9).
    if (method === 'GET' && path === '/assets') {
      const q = url.searchParams;
      const result = await getAssets(ctx, {
        ...(q.get('q') ? { q: q.get('q')! } : {}),
        ...(q.get('engine') ? { engine: q.get('engine')! } : {}),
        ...(q.get('project_id') ? { project_id: q.get('project_id')! } : {}),
        ...(q.get('tags') ? { tags: [q.get('tags')!] } : {}),
      });
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /code-blocks — the Code Library (P3 §3.10).
    if (method === 'GET' && path === '/code-blocks') {
      const q = url.searchParams;
      const result = await getCodeBlocks(ctx, {
        ...(q.get('q') ? { q: q.get('q')! } : {}),
        ...(q.get('engine') ? { engine: q.get('engine')! } : {}),
        ...(q.get('project_id') ? { project_id: q.get('project_id')! } : {}),
      });
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /market/signals — sourced, fresh, confidence-bearing signals (PR-007; P5 §3.11).
    if (method === 'GET' && path === '/market/signals') {
      const q = url.searchParams;
      const result = await getMarketSignals(ctx, {
        ...(q.get('entity_id') ? { entity_id: q.get('entity_id')! } : {}),
        ...(q.get('game_id') ? { game_id: q.get('game_id')! } : {}),
      });
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /projects — the internal-project registry; POST /projects — register a project (UI-spec §6.9).
    if (method === 'GET' && path === '/projects') {
      const result = await getProjects(ctx);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }
    if (method === 'POST' && path === '/projects') {
      const body = (await readJsonBody(req)) as RegisterProjectBody;
      const result = await registerProject(ctx, body);
      return send(res, result.ok ? 201 : statusForError(result.error), result);
    }

    // GET /inspiration-edges — the inspiration graph (external→internal edges + approval state).
    if (method === 'GET' && path === '/inspiration-edges') {
      const q = url.searchParams;
      const result = await getInspirationEdges(ctx, {
        ...(q.get('status') ? { status: q.get('status')! } : {}),
        ...(q.get('limit') ? { limit: Number(q.get('limit')) } : {}),
      });
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /projects/{id}/link — run the asset/code linker to propose inspiration edges (P4/P10).
    const linkMatch = /^\/projects\/([^/]+)\/link$/.exec(path);
    if (method === 'POST' && linkMatch) {
      const body = (await readJsonBody(req)) as LinkProjectBody;
      const result = await postLinkProject(ctx, decodeURIComponent(linkMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /projects/{id}/index — read-only engine index of a registered project (P3, PR-005).
    const indexMatch = /^\/projects\/([^/]+)\/index$/.exec(path);
    if (method === 'POST' && indexMatch) {
      const body = (await readJsonBody(req)) as IndexProjectBody;
      const result = await postIndexProject(ctx, decodeURIComponent(indexMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /inspiration-edges/{id}/review — approve/reject an inspiration edge (P4, PR-006).
    const edgeMatch = /^\/inspiration-edges\/([^/]+)\/review$/.exec(path);
    if (method === 'POST' && edgeMatch) {
      const body = (await readJsonBody(req)) as ReviewEdgeBody;
      const result = await postReviewInspirationEdge(ctx, decodeURIComponent(edgeMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /games — the tracked-game catalog (each with its latest dossier state + claim count).
    if (method === 'GET' && path === '/games') {
      const q = url.searchParams;
      const result = await getGames(ctx, {
        ...(q.get('q') ? { q: q.get('q')! } : {}),
        ...(q.get('limit') ? { limit: Number(q.get('limit')) } : {}),
      });
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /games/{id}/dossier — the latest (or ?version=N) dossier for a game (Dossier View routes by game).
    const gameDossierMatch = /^\/games\/([^/]+)\/dossier$/.exec(path);
    if (method === 'GET' && gameDossierMatch) {
      const v = url.searchParams.get('version');
      const result = await getDossierForGame(
        ctx,
        decodeURIComponent(gameDossierMatch[1]!),
        v ? { version: Number(v) } : {},
      );
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /games — track a game by NAME (find-or-create the entity) so it can be researched even when
    // the user only knows the name (saw it on a feed), not a store link.
    if (method === 'POST' && path === '/games') {
      const body = (await readJsonBody(req)) as TrackGameBody;
      const result = await postTrackGame(ctx, body);
      return send(res, result.ok ? 201 : statusForError(result.error), result);
    }

    // POST /games/{id}/research — start a bounded research run: broaden sources + recompose (§3.3).
    const researchMatch = /^\/games\/([^/]+)\/research$/.exec(path);
    if (method === 'POST' && researchMatch) {
      const body = (await readJsonBody(req)) as StartResearchBody;
      const result = await postResearch(ctx, decodeURIComponent(researchMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /claims/{id}/review — approve/reject/mark_na/request_source/refresh a claim (§3.6).
    const claimMatch = /^\/claims\/([^/]+)\/review$/.exec(path);
    if (method === 'POST' && claimMatch) {
      const body = (await readJsonBody(req)) as ReviewClaimBody;
      const result = await postReviewClaim(ctx, decodeURIComponent(claimMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /verifier-findings/{id}/resolve — resolve a finding by id (incl. contradictions) (PR-004).
    const findingMatch = /^\/verifier-findings\/([^/]+)\/resolve$/.exec(path);
    if (method === 'POST' && findingMatch) {
      const body = (await readJsonBody(req)) as ResolveFindingBody;
      const result = await postResolveFinding(ctx, decodeURIComponent(findingMatch[1]!), body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // POST /settings/providers — configure an adapter + key (via keychain handle) (PR-008; §3.12).
    if (method === 'POST' && path === '/settings/providers') {
      const body = (await readJsonBody(req)) as ConfigureProviderBody;
      const result = await postConfigureProvider(ctx, body);
      return send(res, result.ok ? 200 : statusForError(result.error), result);
    }

    // GET /settings/providers/status — is interpretive enrichment LIVE? (admin). Real auth probe of the
    // Claude-Code login (the setup-token gate), with API-key fallback. Drives the Admin status banner.
    if (method === 'GET' && path === '/settings/providers/status') {
      if (!ctx.scopes.includes('admin:providers')) {
        return send(res, 403, {
          ok: false,
          error: { code: 'RBAC_DENIED', message: "Missing required scope 'admin:providers'." },
          meta: { request_id: requestId },
        });
      }
      const status = await probeEnrichmentStatus();
      return send(res, 200, { ok: true, data: status, meta: { request_id: requestId } });
    }

    // GET /metrics — observability dashboard numbers (admin). Read-only aggregates over the ledger.
    if (method === 'GET' && path === '/metrics') {
      if (!ctx.scopes.includes('admin:metrics')) {
        return send(res, 403, {
          ok: false,
          error: { code: 'RBAC_DENIED', message: "Missing required scope 'admin:metrics'." },
          meta: { request_id: requestId },
        });
      }
      const metrics = await getObservabilityMetrics();
      return send(res, 200, { ok: true, data: metrics, meta: { request_id: requestId } });
    }

    // POST /backup — a logical JSON snapshot of the canonical tables (admin). §P6 backup/restore.
    if (method === 'POST' && path === '/backup') {
      if (!ctx.scopes.includes('admin:backup')) {
        return send(res, 403, {
          ok: false,
          error: { code: 'RBAC_DENIED', message: "Missing required scope 'admin:backup'." },
          meta: { request_id: requestId },
        });
      }
      const snapshot = await backupAll();
      return send(res, 200, { ok: true, data: snapshot, meta: { request_id: requestId } });
    }

    // POST /restore — restore a logical JSON snapshot (admin). Body is a Backup from POST /backup.
    if (method === 'POST' && path === '/restore') {
      if (!ctx.scopes.includes('admin:backup')) {
        return send(res, 403, {
          ok: false,
          error: { code: 'RBAC_DENIED', message: "Missing required scope 'admin:backup'." },
          meta: { request_id: requestId },
        });
      }
      const body = (await readJsonBody(req)) as Backup;
      const result = await restoreAll(body);
      return send(res, 200, { ok: true, data: result, meta: { request_id: requestId } });
    }

    // Everything else: not wired into HTTP. Return an honest 404 rather than a fake success.
    const notFound: ApiResponse<never> = {
      ok: false,
      error: { code: 'NOT_FOUND', message: `No route for ${method} ${path}.` },
      meta: { request_id: requestId },
    };
    return send(res, 404, notFound);
  } catch (err) {
    // Client-safe error (raw INTERNAL text can leak SQL/paths/the submitted body) — shared with the
    // per-handler catches so the redaction policy can't drift (handlers.sanitizeError; review M1).
    const { code, message } = sanitizeError(err, requestId);
    return send(res, statusForError({ code } as ApiError), {
      ok: false,
      error: { code, message },
      meta: { request_id: requestId },
    });
  }
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

export interface ServeOptions {
  /** If > 0, run the in-process Phase-0 worker on this interval (ms) to drain captured jobs. */
  workerTickMs?: number;
  /** Fetcher for the worker (P1+ adapters / tests). Omitted in bare Phase 0 (intake only). */
  fetcher?: Fetcher;
  /** Provider for LLM-backed agents (composer/verifier enrichment). Omitted → deterministic-only. */
  provider?: ProviderAdapter;
  /** Ordered Claude-first provider chain the composer fails over across (PR-008 / M12). */
  providerChain?: ProviderAdapter[];
}

/**
 * Start the HTTP server. `port` 0 binds an ephemeral port (used by tests). Assumes a DB handle is
 * already bound via setDbHandle() (the CLI entry below does this); tests bind their own embedded DB.
 * `opts.workerTickMs` runs the in-process worker so captured sources get classified/processed.
 */
export function startServer(
  port: number = DEFAULT_PORT,
  opts: ServeOptions = {},
): Promise<RunningServer> {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;

      let timer: ReturnType<typeof setInterval> | null = null;
      if (opts.workerTickMs && opts.workerTickMs > 0) {
        const workerOpts = {
          ...(opts.fetcher ? { fetcher: opts.fetcher } : {}),
          ...(opts.provider ? { provider: opts.provider } : {}),
          ...(opts.providerChain ? { providerChain: opts.providerChain } : {}),
        };
        const tick = () => {
          void drain(workerOpts).catch(() => {});
        };
        timer = setInterval(tick, opts.workerTickMs);
        if (typeof timer.unref === 'function') timer.unref(); // don't keep the process alive for the tick alone
      }

      resolve({
        port: boundPort,
        close: () =>
          new Promise<void>((res, rej) => {
            if (timer) clearInterval(timer);
            server.close((e) => (e ? rej(e) : res()));
          }),
      });
    });
  });
}

/**
 * Boot the standalone core: bind the embedded PGlite DB (no Docker), migrate, select the Claude-first
 * provider, and serve with the in-process worker tick (intake → fetch → extract → resolve → compose →
 * verify). This is what both the `tsx` dev CLI and the bundled Tauri sidecar (`main-sidecar`) call, so
 * the desktop app launches the exact same core. The provider is the Claude-Code-login adapter when the
 * `claude` CLI is present (no API key) — else the API-key adapter, else a stub; the composer only
 * uses it when isAvailable() is true, so a machine with neither still yields deterministic dossiers.
 */
export async function bootStandalone(): Promise<RunningServer> {
  const db = await createDb();
  await migrateUp(db); // idempotent — ensures the schema on a fresh embedded (in-memory/file) DB
  setDbHandle(db);
  const provider = await selectAdapter();
  const available = await provider.isAvailable();
  const server = await startServer(Number(process.env.PORT) || DEFAULT_PORT, {
    workerTickMs: 1500,
    fetcher: makeP1Fetcher(),
    provider, // single selected adapter — vision/extractor path
    providerChain: listAdapters(), // Claude-first chain — composer fails over across it (M12)
  });
  process.stdout.write(
    `[gios-core] API listening on http://${HOST}:${server.port} (worker tick on, Steam adapter; ` +
      `provider=${provider.identity.providerKey}${available ? '' : ' [unavailable → deterministic-only]'})\n`,
  );

  // Graceful shutdown (P9): flush + close the HTTP server AND the embedded DB on a stop signal so a
  // daily quit/relaunch never corrupts PGlite (the prior hard SIGKILL risked an unflushed write). The
  // Rust supervisor signals shutdown by CLOSING our stdin — cross-platform, since Windows has no
  // parent-sent SIGTERM; SIGTERM/SIGINT additionally cover the dev `serve` CLI (Ctrl-C).
  let shuttingDown = false;
  const shutdown = async (why: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[gios-core] graceful shutdown (${why}) — closing server + DB…\n`);
    try {
      await server.close();
    } catch {
      /* already closing */
    }
    try {
      await db.close(); // PGlite flushes its WAL/data to disk on close
    } catch {
      /* best-effort */
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.stdin.on('end', () => void shutdown('parent closed stdin'));
  process.stdin.on('error', () => {}); // ignore EPIPE if the parent vanished
  process.stdin.resume(); // flow stdin so 'end' fires when the Rust parent drops the pipe

  return server;
}

// CLI entry: run when invoked directly via `tsx src/api/server.ts` (the dev `serve` script). The
// bundled Tauri sidecar boots via its own generated entry (build-bundle.mjs → dist/gios-core.cjs),
// which calls bootStandalone() after injecting embedded migrations — so this guard stays dev-only.
const invokedDirectly = /[\\/]server\.(ts|js)$/.test(process.argv[1] ?? '');
if (invokedDirectly) {
  bootStandalone().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
