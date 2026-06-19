# @gios/shared

The **cross-language contract package** for the Phoenix Feather Studios — Game Intelligence OS.

Every schema here is defined **once** as a [zod](https://zod.dev) schema (with an inferred
TypeScript type) and **emitted as JSON Schema** to `dist/schema/*.json`. The TypeScript core
(`@gios/core`), the Tauri desktop frontend (`@gios/desktop`), and the database layer (`@gios/db`)
import the zod schemas directly; the **Python worker fleet** (`services/workers`,
`gios-workers`) loads the emitted JSON Schemas so that **TS and Python validate the identical
contracts**. There is no second source of truth.

> Grounding: this package realizes the locked-architecture decision that the §20.1 adapter
> contract, the §8/§22 dossier, and the §25 Appendix B verifier report become shared zod +
> JSON Schemas in `packages/shared`. See `docs/plan/01-mission-principles-correctness.md`,
> `docs/plan/04-source-adapters.md` (§20.1), `docs/plan/06-dossier-spec.md` (§5.6),
> `docs/plan/18-appendices-reference.md` (Appendix B), and `docs/plan/09-data-model.md` (enums).

## The five canonical contracts

| File (`src/`) | Schema / type | Emitted JSON Schema | Spec anchor |
| --- | --- | --- | --- |
| `source-item.ts` | `sourceItem` / `SourceItem` | `dist/schema/source-item.schema.json` | PR-001; §11 `source_items` (data-model §3.2) |
| `claim.ts` | `claim` / `Claim` (+ `claimSource`) | `dist/schema/claim.schema.json` | §2.5 metadata contract; §11 `claims` / `claim_sources` |
| `adapter-result.ts` | `adapterResult` / `AdapterResult` | `dist/schema/adapter-result.schema.json` | **§20.1 canonical adapter output contract** (verbatim) |
| `dossier.ts` | `dossier` / `Dossier` (+ `fieldCell`, `mechanicRow`, `evidenceRow`, `openQuestion`) | `dist/schema/dossier.schema.json` | §8 skeleton + §22 field dictionary |
| `verifier-report.ts` | `verifierReport` / `VerifierReport` | `dist/schema/verifier-report.schema.json` | **§25 Appendix B** (verbatim top-level + findings shape) |

`src/enums.ts` holds the closed vocabularies every contract reuses — confidence labels, NA reason
codes, source tiers, claim classes, verifier verdict/finding/severity/action, fetch status, dossier
status, claim lifecycle state, and the canonical adapter-key registry. These **mirror the named
PostgreSQL ENUM types** in `docs/plan/09-data-model.md` §2.

## Non-negotiables encoded here

The shared contracts enforce the system's correctness model at the schema layer, not just in
application code:

- **NA-with-reason, not blanks.** A `claim` / `FieldCell` with `confidence === 'NA'` MUST carry a
  `na_reason`; a non-NA value MUST be scored. Enforced as zod refinements (`ck_na_reason`,
  `ck_na_value` analogs).
- **Facts cite sources; interpretations cite a basis.** `fact` cells require ≥1 `source_id`;
  `interpretation`/`prediction`/`internal` cells require an `analysis_basis`.
- **Facts / interpretations / predictions / internal are separated.** `claimClass` (DB casing) and
  `dossierClaimType` (dossier casing) partition the claim space; an explicit bidirectional map
  (`CLAIM_CLASS_TO_DOSSIER_TYPE`) bridges the two spellings.
- **Refreshability.** Mutable cells/claims carry `last_checked_at` + `stale_after`.
- **Candidates, not canon.** `adapterResult.entities_observed` / `claims_observed` are drafts;
  humans approve canonical truth (these stay loosely typed exactly as §20.1 specifies).
- **Secrets never in traces.** No contract carries key material; provider credentials are
  keychain references owned by `@gios/db` / Tauri, never modeled here.

## Build

```sh
# from the monorepo root (pnpm workspace)
pnpm --filter @gios/shared build      # tsx src/emit-json-schema.ts -> dist/schema/*.json
pnpm --filter @gios/shared typecheck  # tsc --noEmit
```

`build` only **writes files** (`dist/schema/*.json` + `dist/schema/index.json` manifest) — no
network, no installs. Re-run it whenever a schema changes; commit the emitted JSON if the Python
side consumes it from the package rather than rebuilding.

## Consuming the contracts

**TypeScript** (`@gios/core`, `@gios/desktop`, `@gios/db`):

```ts
import { adapterResult, dossier, claim, type AdapterResult } from '@gios/shared';

const parsed = adapterResult.parse(rawFromAdapter); // throws on contract violation
```

**Python** (`services/workers`): load `dist/schema/<contract>.schema.json` (paths in
`dist/schema/index.json`) into your JSON-Schema validator (e.g. `jsonschema`) or generate
pydantic models from them. The JSON Schema is the binding contract across the language boundary.

## Casing boundary (read before adding a field)

Some concepts have **two canonical spellings** by spec design — DB casing vs. dossier/JSON casing.
`enums.ts` encodes both and documents the divergence at each enum:

| Concept | DB / `claims` casing | Dossier / JSON casing |
| --- | --- | --- |
| Confidence "not applicable" | `'na'` (`dbConfidenceLabel`) | `'NA'` (`confidenceLabel`) |
| Source tier | `'tier_0'` (`dbSourceTier`) | `'tier0'` (`sourceTierKey`) / `0` (`sourceTierNumber`) |
| Claim epistemic class | `'factual'` (`claimClass`) | `'fact'` (`dossierClaimType`) |

Use the DB-cased enums when talking to Postgres; use the dossier/JSON-cased enums in the dossier
and adapter contracts. Never mix them silently.

## Beyond-spec markers

Where this package adds detail the spec leaves open, the code carries a `// beyond-spec` comment
citing the gap. The notable cases:

- `adapterError` / `policyNote` element shapes for §20.1's bare `errors: []` / `policy_notes: []`.
- `verifier-report.ts` element shapes for the four under-specified Appendix B arrays
  (`fields_forced_to_na`, `confidence_changes`, `recommended_additional_sources`,
  `approval_blockers`) — top-level names and `findings[]` are spec-verbatim.
- `adapterKey` registry — canonical machine-key strings the spec names only in prose
  (18-appendices Open Question 8).
- `fieldSpecificNaReasonCode` — the §22 field-specific NA codes layered over the 7 generic codes.

The §5.5 status-gated dossier rules (evidence-table minItems, open-questions non-empty,
engine-not-from-visuals, contradiction-blocks-approval) are **not** expressible in plain JSON
Schema and are enforced by the Composer/Verifier agents in `@gios/core` + `services/workers`, not
here. The cell-level invariants that *are* structurally expressible live in this package as zod
refinements.

## Cross-area assumptions

- Assumes `tsconfig.base.json` exists at the monorepo root (owned by the root-scaffold agent) and
  defines the `@gios/*` path aliases + strict `compilerOptions`; this package's `tsconfig.json`
  only overrides `rootDir`/`outDir`.
- The DB migration in `@gios/db` is the **authoritative DDL**; these schemas mirror it and may be
  slightly looser (e.g. open `source_type` string vs. a DB `CHECK`). When they disagree, the
  migration wins and this package is updated to match.
- `entities_observed` / `claims_observed` element schemas (the entity schema) are intentionally
  left loose here, matching §20.1; if a first-class `entity` contract is added later it should land
  in this package and be referenced from `adapter-result.ts`.
