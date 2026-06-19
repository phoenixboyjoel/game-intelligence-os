/**
 * OpenAI provider adapter (STUB). Second provider behind the PR-008 interface
 * (02-architecture row "Providers": "Claude-first behind adapter; OpenAI second").
 *
 * Real behavior (TODO): call the official OpenAI Responses API with Structured Outputs bound to
 * the JSON Schema of `request.schema`, plus web/file search + function calling where configured.
 * Map the response into the normalized CompleteStructuredResult so its output is comparable with
 * Claude's (05-agent-system §8). zod-parse before returning.
 *
 * SDK boundary: the ONLY layer permitted to import the OpenAI SDK. Not imported here yet (stub).
 * The credential is injected at the HTTP boundary via `credentialHandle`; never in prompt/trace/log.
 */
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type {
  CompleteStructuredRequest,
  CompleteStructuredResult,
  ProviderAdapter,
  ProviderIdentity,
} from './provider-adapter.js';

export class OpenAIAdapter implements ProviderAdapter {
  readonly identity: ProviderIdentity = {
    providerKey: 'openai',
    displayName: 'OpenAI',
  };

  async isAvailable(): Promise<boolean> {
    // TODO: ask the Rust keychain whether an 'openai' credential handle exists.
    return false;
  }

  async completeStructured<TSchema extends z.ZodTypeAny>(
    request: CompleteStructuredRequest<TSchema>,
  ): Promise<CompleteStructuredResult<z.infer<TSchema>>> {
    // TODO: import the official openai SDK here ONLY; use Responses + Structured Outputs bound to
    // JSON Schema of request.schema; normalize to the common result; zod-parse output.
    void request;
    throw new Error(
      'OpenAIAdapter.completeStructured is not implemented yet (provider stub). ' +
        'TODO: wire the official OpenAI Responses API behind this interface (PR-008).',
    );
  }

  protected hashOutput(output: unknown): string {
    return createHash('sha256').update(JSON.stringify(output)).digest('hex');
  }
}
