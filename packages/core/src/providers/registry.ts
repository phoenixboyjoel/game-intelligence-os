/**
 * Provider registry: Claude-first ordering + provider selection/fallback.
 *
 * Source: 02-architecture row "Providers" ("Claude-first behind adapter; OpenAI second"),
 * 05-agent-system §8 ("enables provider fallback as a Phase 6 hardening item"), and
 * 09-data-model §10.1 `provider_settings` (priority / is_fallback / enabled drive ordering).
 *
 * The registry is the single place that picks WHICH ProviderAdapter runs a given agent call.
 * Agents never name a provider; they ask the registry for "the default" or "the verifier model"
 * (PR-008). Ordering: Claude is the default; OpenAI is the configured fallback.
 */
import type { z } from 'zod';
import { pool } from '../db/pool.js';
import { assertEgressAllowed } from '../services/data-boundary.js';
import type {
  CompleteStructuredRequest,
  CompleteStructuredResult,
  ProviderAdapter,
} from './provider-adapter.js';
import { ClaudeCodeAdapter } from './claude-code-adapter.js';
import { ClaudeAdapter } from './claude-adapter.js';
import { OpenAIAdapter } from './openai-adapter.js';

/**
 * Built-in adapters in Claude-first order. In production the ENABLED set + priority comes from
 * the `provider_settings` table (Admin, 12-api-spec §3.12); this static order is the default
 * applied before/absent any DB override.
 */
const BUILTIN_ADAPTERS: ProviderAdapter[] = [
  // priority 0 — default: Claude via the user's Claude Code login (no API key; decisions-log D-014).
  new ClaudeCodeAdapter(),
  new ClaudeAdapter(), // priority 1 — Claude via an API key, when one is configured
  new OpenAIAdapter(), // priority 2 — fallback (OpenAI second)
];

const byKey = new Map<string, ProviderAdapter>(
  BUILTIN_ADAPTERS.map((a) => [a.identity.providerKey, a]),
);

/** Look up a specific adapter by provider key ('claude' | 'openai' | ...). */
export function getAdapter(providerKey: string): ProviderAdapter | undefined {
  return byKey.get(providerKey);
}

/** All adapters in Claude-first default order. */
export function listAdapters(): ProviderAdapter[] {
  return [...BUILTIN_ADAPTERS];
}

interface ProviderSetting {
  enabled: boolean;
  isFallback: boolean;
}

/**
 * Per-provider Admin config from `provider_settings` (09-data-model §10.1), keyed by provider_key.
 * Returns an empty map when the table is empty/unavailable (fresh install / a test DB) so the caller
 * uses the pure built-in order. Never throws — provider selection must stay robust.
 */
async function providerSettings(): Promise<Map<string, ProviderSetting>> {
  try {
    const rows = (
      await pool.query<{ provider_key: string; enabled: boolean; is_fallback: boolean }>(
        `SELECT provider_key, enabled, is_fallback FROM provider_settings`,
      )
    ).rows;
    return new Map(
      rows.map((r) => [r.provider_key, { enabled: r.enabled, isFallback: r.is_fallback }]),
    );
  } catch {
    return new Map();
  }
}

/**
 * Select the adapter to use, honoring Admin config WITHOUT losing the Claude-first default. The order
 * STARTS from the built-in priority (claude_code → claude → openai); `provider_settings` only toggles
 * each provider (drop when explicitly disabled) and demotes fallbacks to the end — it never reorders by
 * alphabet or drops a provider that has no DB row. So the keyless `claude_code` default (which never has
 * a row) always stays first unless explicitly disabled, even after an Admin configures the API-key
 * `claude` provider (the D-014 / non-negotiable #9 guarantee). First AVAILABLE adapter wins; a
 * `preferred` hint jumps the queue when itself available.
 */
export async function selectAdapter(opts?: { preferred?: string }): Promise<ProviderAdapter> {
  if (opts?.preferred) {
    const preferred = byKey.get(opts.preferred);
    if (preferred && (await preferred.isAvailable())) return preferred;
    // fall through to default ordering if the preferred one is unavailable (fallback path).
  }
  const settings = await providerSettings();
  const order = BUILTIN_ADAPTERS.map((a) => a.identity.providerKey)
    .filter((k) => settings.get(k)?.enabled !== false) // drop only EXPLICITLY-disabled providers
    .sort((a, b) => {
      // Stable within group (built-in priority preserved); fallback providers move to the end.
      const fa = settings.get(a)?.isFallback ? 1 : 0;
      const fb = settings.get(b)?.isFallback ? 1 : 0;
      return fa - fb;
    });
  for (const key of order) {
    const adapter = byKey.get(key);
    if (adapter && (await adapter.isAvailable())) return adapter;
  }
  // beyond-spec: no provider available yet. Return the Claude default so callers get a single honest
  // "not implemented / no key" error from completeStructured rather than an empty choice.
  const fallback = BUILTIN_ADAPTERS[0];
  if (!fallback) throw new Error('No provider adapters are registered.');
  return fallback;
}

/** Live enrichment status for the Admin status surface (UI-spec §6.11). */
export interface EnrichmentStatus {
  /** The provider that would actually run an enrichment call right now ('claude_code'|'claude'|'none'). */
  defaultProvider: string;
  /** True when SOME provider can complete a real call now (else dossiers compose deterministically). */
  available: boolean;
  /** claude_code: the `claude` CLI is installed/on PATH. */
  installed: boolean;
  /** claude_code: a real headless `claude -p` call is authorized (the setup-token gate). */
  authenticated: boolean;
  /** The API-key fallback (ANTHROPIC_API_KEY) is configured. */
  apiKeyConfigured: boolean;
  /** Human-readable one-liner for the banner. */
  message: string;
}

/**
 * Probe whether interpretive enrichment is LIVE right now (Admin Settings banner). Honest about the
 * exact state the user cares about: keyless Claude-Code login authorized vs. installed-but-needs-
 * setup-token vs. not installed; falls back to the API-key adapter when present. Does a real auth probe
 * (claude_code) — only called from the status endpoint / a manual re-test, never a hot path.
 */
export async function probeEnrichmentStatus(
  opts: { claudeCode?: ClaudeCodeAdapter } = {},
): Promise<EnrichmentStatus> {
  const settings = await providerSettings();
  const apiKeyConfigured = !!process.env.ANTHROPIC_API_KEY;
  const ccDisabled = settings.get('claude_code')?.enabled === false;
  // Tests inject a claude_code adapter backed by a fake runner; production uses the built-in (which
  // spawns the real `claude` CLI). This keeps the probe hermetic in tests without spawning a process.
  const cc =
    opts.claudeCode ?? BUILTIN_ADAPTERS.find((a) => a.identity.providerKey === 'claude_code');

  if (cc instanceof ClaudeCodeAdapter && !ccDisabled) {
    const probe = await cc.probeAuth();
    if (probe.authenticated) {
      return {
        defaultProvider: 'claude_code',
        available: true,
        installed: probe.installed,
        authenticated: true,
        apiKeyConfigured,
        message: probe.message,
      };
    }
    // claude_code not live → the API-key adapter is the live fallback if a key is set.
    if (apiKeyConfigured) {
      return {
        defaultProvider: 'claude',
        available: true,
        installed: probe.installed,
        authenticated: false,
        apiKeyConfigured,
        message:
          'Live via ANTHROPIC_API_KEY. (Your Claude Code login is not authorized for headless use; run `claude setup-token` to go keyless.)',
      };
    }
    return {
      defaultProvider: 'claude_code',
      available: false,
      installed: probe.installed,
      authenticated: false,
      apiKeyConfigured,
      message: probe.message,
    };
  }

  // claude_code disabled → API key is the only live path.
  if (apiKeyConfigured) {
    return {
      defaultProvider: 'claude',
      available: true,
      installed: false,
      authenticated: false,
      apiKeyConfigured,
      message: 'Live via ANTHROPIC_API_KEY (the keyless Claude Code provider is disabled).',
    };
  }
  return {
    defaultProvider: 'none',
    available: false,
    installed: false,
    authenticated: false,
    apiKeyConfigured,
    message:
      'Enrichment offline — no provider available. Run `claude setup-token` (keyless) or set ANTHROPIC_API_KEY.',
  };
}

export interface FallbackResult<TOutput> {
  result: CompleteStructuredResult<TOutput>;
  providerKey: string;
}

/**
 * Run a structured completion with PROVIDER FALLBACK (Phase 6 — PR-008 extension; roadmap P6-T10).
 * Tries available adapters in Claude-first order; on a refusal, error, or unavailable provider it
 * fails over to the next. The agent calls THIS — adding/reordering providers is pure config, never
 * an agent change (PR-008: "swapping Claude↔OpenAI requires no agent change"). Tests inject their
 * own `adapters`; production uses the registry's Claude-first built-ins.
 */
export async function completeWithFallback<TSchema extends z.ZodTypeAny>(
  request: CompleteStructuredRequest<TSchema>,
  opts: { adapters?: ProviderAdapter[] } = {},
): Promise<FallbackResult<z.infer<TSchema>>> {
  // THE egress chokepoint (13-security §4.4): if this request carries source-derived content, assert
  // the data boundary allows it BEFORE any adapter sees it. A BoundaryViolationError / HumanGateRequired
  // propagates to the caller (the composer maps it to honest NA cells), so private content never leaves
  // the machine even if a provider is available (non-negotiable #7/#8; fixes the gate being dead code).
  if (request.egress) {
    await assertEgressAllowed({
      payload: {
        kind: request.egress.kind,
        sourceItemIds: request.egress.sourceItemIds,
        ...(request.egress.projectId ? { projectId: request.egress.projectId } : {}),
      },
      destination: 'external_model',
    });
  }

  const adapters = opts.adapters ?? BUILTIN_ADAPTERS;
  const attempts: string[] = [];
  for (const adapter of adapters) {
    if (!(await adapter.isAvailable())) {
      attempts.push(`${adapter.identity.providerKey}:unavailable`);
      continue;
    }
    try {
      const result = await adapter.completeStructured(request);
      if (result.refused) {
        attempts.push(`${adapter.identity.providerKey}:refused`);
        continue; // a refusal is a fail-over trigger, not a final answer
      }
      return { result, providerKey: adapter.identity.providerKey };
    } catch (err) {
      attempts.push(
        `${adapter.identity.providerKey}:error(${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }
  throw new Error(`all providers failed or refused: ${attempts.join(', ') || 'none registered'}`);
}
