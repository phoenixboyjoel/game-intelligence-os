/**
 * Claude-Code provider adapter (PR-008) — Claude WITHOUT an API key.
 *
 * Instead of an Anthropic API key, this routes structured completions through the locally-installed
 * `claude` CLI in headless/print mode (`claude -p --output-format json`), which authenticates with the
 * user's existing Claude Code / subscription login. So the studio plugs into Claude via Claude Code —
 * no key to paste, nothing to configure (the user's standing request). It is the Claude-first default
 * in the registry; the API-key ClaudeAdapter remains a fallback when a key IS configured.
 *
 * Determinism + the contract are preserved: the internal zod `request.schema` becomes a JSON Schema
 * (shared `toJsonSchema`), the model is told to return ONLY that JSON, and the CLI's result is
 * re-validated against the same zod schema before returning. A non-logged-in CLI, a non-JSON answer,
 * or a refusal all surface as `refused:true` → the agent maps it to NA, never fabricated content.
 *
 * The CLI subprocess is the ONLY external surface; like every adapter it imports no vendor SDK. The
 * runner is injectable so tests exercise the parse/validate path without spawning a real process.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { toJsonSchema } from '@gios/shared';
import type { z } from 'zod';
import type {
  CompleteStructuredRequest,
  CompleteStructuredResult,
  ProviderAdapter,
  ProviderIdentity,
  ProviderUsage,
} from './provider-adapter.js';

/** The `claude -p --output-format json` result envelope (the fields we read). */
interface ClaudeCliEnvelope {
  result?: string;
  structured_output?: unknown;
  is_error?: boolean;
  api_error_status?: number;
  subtype?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export interface ClaudeRunInput {
  args: string[];
  stdin: string;
}
export interface ClaudeRunOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}
/** Runs the `claude` CLI. Injected in tests; the default spawns the real binary. */
export type ClaudeRunner = (input: ClaudeRunInput) => Promise<ClaudeRunOutput>;

/** Default runner: spawn the local `claude` CLI, feed the prompt on stdin, collect stdout. */
const defaultRunner: ClaudeRunner = ({ args, stdin }) =>
  new Promise<ClaudeRunOutput>((resolve) => {
    // Run in an empty temp cwd so no project CLAUDE.md/hooks bleed into a pure completion. shell:true
    // so the npm-installed `claude` shim resolves on Windows. The prompt rides stdin (no arg-escaping).
    const child = spawn('claude', args, { cwd: tmpdir(), shell: true, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', (e) => resolve({ stdout, stderr: stderr + String(e), code: -1 }));
    child.on('close', (code) => resolve({ stdout, stderr, code }));
    const timer = setTimeout(() => child.kill(), 180_000); // 3-min ceiling
    timer.unref?.();
    child.on('close', () => clearTimeout(timer));
    child.stdin.write(stdin);
    child.stdin.end();
  });

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly identity: ProviderIdentity = {
    providerKey: 'claude_code',
    displayName: 'Claude (via Claude Code login)',
  };

  private readonly runner: ClaudeRunner;
  private readonly forced: boolean | undefined;
  private availableCache: boolean | undefined;
  private authHintShown = false;

  constructor(opts: { runner?: ClaudeRunner; forceAvailable?: boolean } = {}) {
    this.runner = opts.runner ?? defaultRunner;
    this.forced = opts.forceAvailable;
  }

  /**
   * Liveness probe for the status surface (Admin Settings): distinguishes INSTALLED (CLI on PATH) from
   * AUTHENTICATED (a real headless `claude -p` call is authorized). isAvailable() only checks `--version`
   * — it can't tell "installed but 401" from "live", which is exactly the state a user hits before
   * running `claude setup-token`. This does a minimal 1-token completion and reads the auth status. It is
   * NOT on any hot path (only the status endpoint / a manual re-test), so its tiny cost is acceptable; a
   * 401 costs $0 (it fails before any tokens). On a definite result it also heals `availableCache` so a
   * mid-session auth fix is picked up by the composer without a restart.
   */
  async probeAuth(): Promise<{ installed: boolean; authenticated: boolean; message: string }> {
    let installed = false;
    try {
      const v = await this.runner({ args: ['--version'], stdin: '' });
      installed = v.code === 0 && /claude/i.test(v.stdout);
    } catch {
      installed = false;
    }
    if (!installed) {
      return {
        installed: false,
        authenticated: false,
        message: 'The `claude` CLI is not installed or not on PATH.',
      };
    }
    let run: ClaudeRunOutput;
    try {
      run = await this.runner({ args: ['-p', '--output-format', 'json'], stdin: 'Reply with: ok' });
    } catch {
      return { installed, authenticated: false, message: 'Could not run the `claude` CLI.' };
    }
    if (run.code !== 0) {
      return {
        installed,
        authenticated: false,
        message:
          'The `claude` CLI exited with an error on a headless call — usually a missing/expired login. Run `claude setup-token` (or set ANTHROPIC_API_KEY).',
      };
    }
    let env: ClaudeCliEnvelope;
    try {
      env = JSON.parse(run.stdout) as ClaudeCliEnvelope;
    } catch {
      return { installed, authenticated: false, message: 'Unparseable `claude` CLI response.' };
    }
    const authErr =
      env.api_error_status === 401 ||
      env.api_error_status === 403 ||
      /authenticat|invalid.*credential|\b40[13]\b/i.test(env.result ?? '');
    if (authErr) {
      this.availableCache = false;
      return {
        installed,
        authenticated: false,
        message:
          'Installed but not authorized for headless use. Run `claude setup-token` once (or set ANTHROPIC_API_KEY).',
      };
    }
    if (env.is_error) {
      return {
        installed,
        authenticated: false,
        message: `Headless call failed: ${env.subtype ?? 'error'}.`,
      };
    }
    this.availableCache = true; // heal the cache: a prior 401 this session is now resolved
    return {
      installed,
      authenticated: true,
      message: 'Live — your Claude Code login is authorized for headless enrichment.',
    };
  }

  /** Available when the `claude` CLI responds to `--version` (i.e. installed + on PATH). Cached. */
  async isAvailable(): Promise<boolean> {
    if (this.forced !== undefined) return this.forced;
    if (this.availableCache !== undefined) return this.availableCache;
    try {
      const r = await this.runner({ args: ['--version'], stdin: '' });
      this.availableCache = r.code === 0 && /claude/i.test(r.stdout);
    } catch {
      this.availableCache = false;
    }
    return this.availableCache;
  }

  async completeStructured<TSchema extends z.ZodTypeAny>(
    request: CompleteStructuredRequest<TSchema>,
  ): Promise<CompleteStructuredResult<z.infer<TSchema>>> {
    const schema = toJsonSchema(request.schema);
    // Fold the system prompt + the strict JSON-Schema instruction + the user turns into one prompt on
    // stdin (keeps CLI args trivial → shell-safe cross-platform). The model must answer JSON only.
    const userText = request.messages
      .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
      .join('\n\n');
    const prompt =
      `${request.system ? request.system + '\n\n' : ''}` +
      `Return ONLY a single JSON object that validates against this JSON Schema. No prose, no code fences:\n` +
      `${JSON.stringify(schema)}\n\n${userText}`;

    const args = ['-p', '--output-format', 'json'];
    if (request.model && request.model !== 'default') args.push('--model', request.model);

    const usage: ProviderUsage = {
      provider: 'claude_code',
      model: request.model && request.model !== 'default' ? request.model : 'claude-code-default',
      tokensIn: 0,
      tokensOut: 0,
      costUsdEstimate: 0,
    };

    let run: ClaudeRunOutput;
    try {
      run = await this.runner({ args, stdin: prompt });
    } catch {
      return this.refusal(usage);
    }
    if (run.code !== 0) return this.refusal(usage); // not logged in / CLI error → NA, never fabricate

    let envelope: ClaudeCliEnvelope;
    try {
      envelope = JSON.parse(run.stdout) as ClaudeCliEnvelope;
    } catch {
      return this.refusal(usage);
    }
    usage.tokensIn = envelope.usage?.input_tokens ?? 0;
    usage.tokensOut = envelope.usage?.output_tokens ?? 0;
    usage.costUsdEstimate = envelope.total_cost_usd ?? 0;
    if (envelope.is_error) {
      // An AUTH failure (no headless credential) is sticky: back off so we don't spawn a failing
      // `claude` on every compose, and show a one-time hint. The studio then runs deterministic-only
      // (interpretive cells NA) — honest, never fabricated — until the user enables headless auth.
      const authErr =
        envelope.api_error_status === 401 ||
        envelope.api_error_status === 403 ||
        /authenticat|401|403|invalid.*credential/i.test(envelope.result ?? '');
      if (authErr) {
        this.availableCache = false; // future isAvailable() → false; composer skips the provider
        if (!this.authHintShown) {
          this.authHintShown = true;
          process.stderr.write(
            '[gios] Claude Code headless auth failed (no API key, and `claude -p` is not authorized ' +
              'for non-interactive use here). Run `claude setup-token` once to mint a subscription-backed ' +
              'token for headless calls, or set ANTHROPIC_API_KEY. Until then, dossiers compose ' +
              'deterministically and interpretive cells stay NA.\n',
          );
        }
      }
      return this.refusal(usage);
    }

    // Prefer the CLI's validated structured_output; else parse the result text as JSON.
    const raw = envelope.structured_output ?? extractJson(envelope.result ?? '');
    if (raw === undefined) return this.refusal(usage);
    let output: z.infer<TSchema>;
    try {
      output = request.schema.parse(raw) as z.infer<TSchema>;
    } catch {
      return this.refusal(usage);
    }
    return {
      output,
      citations: [],
      policyNotes: [],
      usage,
      outputHash: hashOutput(output),
      refused: false,
    };
  }

  private refusal(usage: ProviderUsage): CompleteStructuredResult<never> {
    return {
      output: undefined as never,
      citations: [],
      policyNotes: [],
      usage,
      outputHash: '',
      refused: true,
    };
  }
}

/** Extract a JSON value from model text: strip ``` fences, then take the outermost { … } / [ … ]. */
export function extractJson(text: string): unknown {
  let t = text.trim();
  if (!t) return undefined;
  const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(t);
  if (fence?.[1]) t = fence[1].trim();
  const firstObj = t.indexOf('{');
  const firstArr = t.indexOf('[');
  const start = firstArr >= 0 && (firstObj < 0 || firstArr < firstObj) ? firstArr : firstObj;
  if (start < 0) return undefined;
  const close = start === firstArr ? t.lastIndexOf(']') : t.lastIndexOf('}');
  if (close <= start) return undefined;
  try {
    return JSON.parse(t.slice(start, close + 1));
  } catch {
    return undefined;
  }
}

function hashOutput(output: unknown): string {
  return createHash('sha256').update(JSON.stringify(output)).digest('hex');
}
