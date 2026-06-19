/**
 * @gios/shared — to-json-schema.ts
 *
 * Convert a *runtime* zod schema into a self-contained JSON Schema object suitable for a provider's
 * structured-output `format` (Anthropic `output_config.format` / OpenAI Structured Outputs). This is
 * the cross-package contract helper the provider adapters use so that agent output schemas — written
 * once in zod (PR-008) — drive the provider's native structured-output mechanism without any agent
 * knowing which provider runs (05-agent-system §8).
 *
 * Distinct from `emit-json-schema.ts`, which writes the FROZEN cross-language contract files to disk
 * for the Python fleet. This is the in-memory, per-call conversion used at request time.
 */
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ZodTypeAny } from 'zod';

/**
 * Returns a bare JSON Schema object (root `type: 'object'`, refs inlined) for a zod schema.
 *
 * - `$refStrategy: 'none'` inlines every sub-schema → a self-contained object, the shape
 *   structured-output formats expect (no `$defs`/`$ref` indirection a provider might reject).
 * - The `$schema` dialect marker is stripped: the format field wants a schema body, not a document.
 * - zod-to-json-schema emits `additionalProperties: false` + a `required` list for plain objects,
 *   which is exactly what strict structured outputs need.
 */
export function toJsonSchema(schema: ZodTypeAny): Record<string, unknown> {
  const js = zodToJsonSchema(schema, {
    target: 'jsonSchema2019-09',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}
