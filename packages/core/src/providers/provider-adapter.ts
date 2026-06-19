/**
 * The provider abstraction (PR-008): the ONE interface every LLM provider sits behind.
 *
 * Source: 05-agent-system.md §8 (Provider normalization) + 02-architecture row "Providers"
 * (Claude-first behind adapter; OpenAI second). The non-negotiable: "no agent directly depends
 * on one SDK" (PR-008). Agents speak our zod/JSON-Schema contracts; the provider adapter is the
 * only place that knows whether a call was Claude tool-use or OpenAI Responses/Structured Outputs.
 *
 * CRITICAL: this file imports NO provider SDK. It depends only on zod (for the schema-bound
 * structured-output contract) and on @gios/shared types. Concrete adapters
 * (claude-adapter.ts / openai-adapter.ts) are the only modules that may import a vendor SDK.
 */
import type { z } from 'zod';
import type { PayloadKind } from '../services/data-boundary.js';

/**
 * Provenance of the source content a request is about to send to an external model — the input the
 * data-boundary gate (13-security §4.4) needs to decide if egress is allowed. When present, the
 * registry's completeWithFallback runs assertEgressAllowed BEFORE any adapter sees the content, so a
 * source/project the user marked private (local_only / metadata_only / summaries_allowed) blocks the
 * call instead of silently shipping its content (non-negotiable #7/#8). Type-only import keeps this
 * interface SDK-free.
 */
export interface EgressDescriptor {
  /** What is being sent (composer fact values / a screenshot description = 'verbatim_text'). */
  kind: PayloadKind;
  /** Every source whose content backs the payload (each carries its own boundary). */
  sourceItemIds: string[];
  /** The internal project in scope, if any — its boundary tightens the effective level. */
  projectId?: string;
}

/** Identifies the provider behind the adapter; the secret is referenced by keychain handle only. */
export interface ProviderIdentity {
  /** Stable key: 'claude' | 'openai' | ... (matches provider_settings.provider_key, 09-data-model §10.1). */
  readonly providerKey: string;
  readonly displayName: string;
}

/**
 * A request for a schema-bound structured completion. The schema is a zod schema; the adapter
 * maps it to the provider's native mechanism (Claude tool-use / OpenAI Structured Outputs) and
 * MUST return output that parses against it (05-agent-system §3 step 4 "Emit structured output").
 */
export interface CompleteStructuredRequest<TSchema extends z.ZodTypeAny> {
  /** The internal output schema the result must conform to (normalized, never provider-shaped). */
  schema: TSchema;
  /** Model id chosen by Admin config (provider_settings.config), never hard-coded here. */
  model: string;
  /** Assembled prompt parts. Secrets are NEVER here (13-security §2): injected at the HTTP boundary. */
  system?: string;
  messages: ProviderMessage[];
  /** Least-privilege tool allow-list (05-agent-system §3.2); adapter maps to provider tool defs. */
  allowedTools?: string[];
  /** Trace anchors (15-job-queue §12) — recorded, not sent as content. */
  promptVersion: string;
  schemaVersion: string;
  /** Budget caps observed by the adapter (05-agent-system §4.2). */
  maxOutputTokens?: number;
  /** Keychain handle for the credential — NOT the secret value (13-security §2.1). */
  credentialHandle: string;
  /**
   * Source provenance for the data-boundary egress gate. When set, completeWithFallback asserts egress
   * is allowed before any provider call. Omit ONLY for calls that send no source-derived content.
   */
  egress?: EgressDescriptor;
}

export interface ProviderMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The normalized result. Provider-specific features (citations, tool-use blocks) are mapped into
 * these common fields so outputs are comparable across providers (20 Claude policy; PR-008).
 */
export interface CompleteStructuredResult<TOutput> {
  /** Parsed, schema-valid structured output. */
  output: TOutput;
  /** Provenance carried forward (Claude search citations / OpenAI sources) -> claim provenance. */
  citations: ProviderCitation[];
  /** Machine-readable policy decisions/notes the adapter made (mirrors adapter-result policy_notes). */
  policyNotes: unknown[];
  /** Usage for budgets + trace (mirrors §20.1 quota_usage / 15-job-queue §12 trace). */
  usage: ProviderUsage;
  /** sha256 of the structured output (15-job-queue §12 output_hash; enables regression replay). */
  outputHash: string;
  /** True if the provider refused; agents treat refusal as NA, never as fabricated content. */
  refused: boolean;
}

export interface ProviderCitation {
  sourceUrl?: string;
  quote?: string;
  /** Links into our evidence ledger when the cited source is already a source_item. */
  sourceItemId?: string;
}

export interface ProviderUsage {
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  costUsdEstimate: number;
}

/**
 * The interface. Every adapter implements exactly this. Adding a provider = adding a class that
 * implements ProviderAdapter; no agent or worker changes (PR-008).
 */
export interface ProviderAdapter {
  readonly identity: ProviderIdentity;

  /** Whether this provider is configured + has a key present (checked via Rust keychain, not value). */
  isAvailable(): Promise<boolean>;

  /**
   * Run a schema-bound completion. The implementation normalizes the provider's native
   * structured-output mechanism into CompleteStructuredResult and guarantees `output` parses
   * against `request.schema`.
   */
  completeStructured<TSchema extends z.ZodTypeAny>(
    request: CompleteStructuredRequest<TSchema>,
  ): Promise<CompleteStructuredResult<z.infer<TSchema>>>;
}
