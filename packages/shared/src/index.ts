/**
 * @gios/shared — public entrypoint.
 *
 * Re-exports every zod schema + inferred TS type that is a cross-package /
 * cross-language contract. The matching JSON Schemas are emitted to
 * dist/schema/*.json by `emit-json-schema.ts` (run `pnpm --filter @gios/shared build`).
 *
 * Schemas defined here (per the cross-package contract):
 *   - source-item    (the evidence ledger record; PR-001)
 *   - claim          (the claim ledger + claim_sources; §2.5 / §11)
 *   - adapter-result (the §20.1 canonical adapter output contract)
 *   - dossier        (the §8/§22 dossier; FieldCell + 16 sections + evidence + open questions)
 *   - verifier-report(the §25 Appendix B report)
 *   - job-payload    (the TS<->Python job hand-off contract; 15-job-queue §2/§3.1)
 * plus the shared enums (confidence, NA reasons, source tiers, claim classes, …).
 */

export * from './enums.js';
export * from './source-item.js';
export * from './claim.js';
export * from './adapter-result.js';
export * from './dossier.js';
export * from './verifier-report.js';
export * from './job-payload.js';
export * from './to-json-schema.js';
