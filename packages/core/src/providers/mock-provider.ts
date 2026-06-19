/**
 * Deterministic mock provider — implements ProviderAdapter for tests and offline development.
 * It validates the responder's output against the SAME zod schema a real adapter must satisfy
 * (so a passing mock proves the agent's schema contract), and never touches the network.
 */
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type {
  CompleteStructuredRequest,
  CompleteStructuredResult,
  ProviderAdapter,
  ProviderIdentity,
} from './provider-adapter.js';

export type MockResponder = (req: CompleteStructuredRequest<z.ZodTypeAny>) => unknown;

export class MockProvider implements ProviderAdapter {
  readonly identity: ProviderIdentity = {
    providerKey: 'mock',
    displayName: 'Mock Provider (deterministic)',
  };

  constructor(
    private readonly responder: MockResponder,
    private readonly available = true,
  ) {}

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async completeStructured<TSchema extends z.ZodTypeAny>(
    request: CompleteStructuredRequest<TSchema>,
  ): Promise<CompleteStructuredResult<z.infer<TSchema>>> {
    const raw = this.responder(request as unknown as CompleteStructuredRequest<z.ZodTypeAny>);
    // Parse against the requested schema — exactly what a real adapter guarantees.
    const output = request.schema.parse(raw) as z.infer<TSchema>;
    return {
      output,
      citations: [],
      policyNotes: [],
      usage: {
        provider: 'mock',
        model: request.model,
        tokensIn: 0,
        tokensOut: 0,
        costUsdEstimate: 0,
      },
      outputHash: createHash('sha256').update(JSON.stringify(output)).digest('hex'),
      refused: false,
    };
  }
}
