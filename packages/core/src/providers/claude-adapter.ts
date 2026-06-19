/**
 * Claude provider adapter (real). Claude-first per the locked architecture (ADR-0005). This is the
 * ONLY module permitted to import the Anthropic SDK; it is loaded dynamically so the mock/registry
 * paths never pull the SDK into memory (PR-008).
 *
 * Structured output: the internal zod `request.schema` is converted to a JSON Schema via the shared
 * `toJsonSchema` helper (@gios/shared — the project pins zod v3, while the SDK's `zodOutputFormat`
 * helper is typed for zod/v4, so we drive the provider with a raw JSON-Schema `format` instead) and
 * passed to the Messages API through `output_config.format`. The returned text is re-validated
 * against the SAME zod schema before returning — exactly the normalization the ProviderAdapter
 * contract requires (05-agent-system §8). The API key is read from the environment
 * (`ANTHROPIC_API_KEY`); it never enters a prompt, trace, or log (13-security §2 — the SDK uses it
 * only for the Authorization header). This adapter is a FALLBACK: the default keyless Claude-Code
 * adapter (claude-code-adapter.ts, D-014) needs no key. The SDK is a direct dependency of @gios/core,
 * so this path works in the dev/repo run; the PACKAGED desktop app ships keyless and does NOT bundle
 * the SDK, so selecting this adapter there surfaces a one-time "SDK not in this build" notice and the
 * studio composes deterministically (honest NA cells) rather than crashing (see completeStructured).
 *
 * Model: defaults to claude-opus-4-8 (the current most-capable model) unless the caller/Admin pins
 * another via request.model / provider_settings. Adaptive thinking is on (the locked default for
 * 4.8); effort is held LOW because the only P1 call is speculative Tier-5 interpretation enrichment
 * and the studio runs frugal on spend — Admin can raise it later via provider_settings.
 */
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

const DEFAULT_MODEL = 'claude-opus-4-8';

export class ClaudeAdapter implements ProviderAdapter {
  readonly identity: ProviderIdentity = {
    providerKey: 'claude',
    displayName: 'Claude (Anthropic)',
  };

  private static sdkWarned = false;
  /** One-time stderr notice when the SDK is absent (the keyless packaged build) — never per-call spam. */
  private static warnSdkMissingOnce(): void {
    if (ClaudeAdapter.sdkWarned) return;
    ClaudeAdapter.sdkWarned = true;
    process.stderr.write(
      '[gios] @anthropic-ai/sdk is not installed in this build; the API-key Claude adapter is ' +
        'unavailable. The studio composes deterministically (NA interpretive cells). For Claude ' +
        'enrichment with no API key, run `claude setup-token` once.\n',
    );
  }

  async isAvailable(): Promise<boolean> {
    // Presence of ANTHROPIC_API_KEY in the env = this fallback is selectable. We never read the value
    // here beyond existence. (Admin sets it for a dev/repo run; the packaged app ships keyless.)
    return Boolean(process.env.ANTHROPIC_API_KEY);
  }

  async completeStructured<TSchema extends z.ZodTypeAny>(
    request: CompleteStructuredRequest<TSchema>,
  ): Promise<CompleteStructuredResult<z.infer<TSchema>>> {
    // SDK boundary: import only inside the concrete adapter, lazily (PR-008). The packaged desktop app
    // ships keyless and does NOT bundle the SDK, so surface a clear one-time notice (the callers catch
    // and degrade to NA) rather than letting a bare ERR_MODULE_NOT_FOUND vanish silently.
    let Anthropic: typeof import('@anthropic-ai/sdk').default;
    try {
      ({ default: Anthropic } = await import('@anthropic-ai/sdk'));
    } catch (err) {
      ClaudeAdapter.warnSdkMissingOnce();
      throw new Error(
        'Claude API-key provider selected, but @anthropic-ai/sdk is not present in this build. ' +
          'Use the keyless Claude-Code login instead (run `claude setup-token`). Composing without enrichment.',
        { cause: err },
      );
    }

    const client = new Anthropic(); // ANTHROPIC_API_KEY from env
    const model = request.model && request.model !== 'default' ? request.model : DEFAULT_MODEL;

    const response = await client.messages.create({
      model,
      max_tokens: request.maxOutputTokens ?? 4096,
      thinking: { type: 'adaptive' }, // locked default for 4.8 (claude-api skill)
      ...(request.system ? { system: request.system } : {}),
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      output_config: {
        effort: 'low', // frugal: P1 enrichment is speculative Tier-5 interpretation, not fact
        format: { type: 'json_schema', schema: toJsonSchema(request.schema) },
      },
    });

    const usage: ProviderUsage = {
      provider: 'claude',
      model,
      tokensIn: response.usage.input_tokens,
      tokensOut: response.usage.output_tokens,
      costUsdEstimate: 0, // TODO: derive from provider_settings.cost_ceilings + token counts
    };

    // Refusal → signal refusal; the agent treats it as NA, never fabricates content
    // (05-agent-system Verifier guardrail; the spec's "prefer NA over plausible unsupported").
    const text = extractText(response.content);
    if (response.stop_reason === 'refusal' || !text) {
      return this.refusal(usage);
    }

    // Parse the structured JSON then re-validate against the internal schema (defense in depth).
    let output: z.infer<TSchema>;
    try {
      output = request.schema.parse(JSON.parse(text)) as z.infer<TSchema>;
    } catch {
      // Malformed/non-conforming output is treated as a refusal, not fabricated content.
      return this.refusal(usage);
    }

    return {
      output,
      citations: [],
      policyNotes: [],
      usage,
      outputHash: this.hashOutput(output),
      refused: false,
    };
  }

  /** A refusal/non-conforming result: no output, agent maps to NA (never fabricates). */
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

  /** sha256 of the structured output for the trace (15-job-queue §12 output_hash). */
  protected hashOutput(output: unknown): string {
    return createHash('sha256').update(JSON.stringify(output)).digest('hex');
  }
}

/** Concatenate the text blocks of a Messages response (skips thinking/tool blocks). */
function extractText(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter(
      (b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('')
    .trim();
}
