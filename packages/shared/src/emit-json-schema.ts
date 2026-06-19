/**
 * @gios/shared — emit-json-schema.ts
 *
 * Emits JSON Schema for the canonical contracts into dist/schema/*.json so
 * the Python worker fleet (services/workers, pydantic/jsonschema) validates the
 * IDENTICAL contracts the TS core and Tauri frontend use. Run via:
 *   pnpm --filter @gios/shared build      (tsx src/emit-json-schema.ts)
 *
 * One file per top-level contract + an index.json manifest. We use JSON Schema
 * draft 2020-12 (the dossier doc's chosen draft, 06-dossier-spec.md §5.4).
 *
 * NOTE: this script only WRITES FILES — no network, no install, no build of
 * other packages. It is safe to run offline.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ZodTypeAny } from 'zod';

import { sourceItem } from './source-item.js';
import { claim } from './claim.js';
import { adapterResult } from './adapter-result.js';
import { dossier } from './dossier.js';
import { verifierReport } from './verifier-report.js';
import { jobPayload } from './job-payload.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/ -> ../dist/schema
const OUT_DIR = join(__dirname, '..', 'dist', 'schema');

/** (file name without extension, schema, JSON Schema $id title). */
const CONTRACTS: ReadonlyArray<readonly [string, ZodTypeAny, string]> = [
  ['source-item', sourceItem, 'SourceItem'],
  ['claim', claim, 'Claim'],
  ['adapter-result', adapterResult, 'AdapterResult'],
  ['dossier', dossier, 'GameDossier'],
  ['verifier-report', verifierReport, 'VerifierReport'],
  // The TS<->Python job hand-off contract (15-job-queue §2/§3.1). Emitted so the
  // Python fleet validates the IDENTICAL discriminated union the TS enqueue binds.
  ['job-payload', jobPayload, 'JobPayload'],
];

function main(): void {
  mkdirSync(OUT_DIR, { recursive: true });

  const manifest: Record<string, string> = {};

  for (const [fileBase, schema, name] of CONTRACTS) {
    const jsonSchema = zodToJsonSchema(schema, {
      name,
      // zod-to-json-schema supports up to the 2019-09 dialect ($defs); Python's jsonschema reads
      // the dialect from $schema, so this validates the same contracts cross-language.
      target: 'jsonSchema2019-09',
      // beyond-spec: $refStrategy 'root' keeps shared sub-schemas referenceable
      // by the Python side; the dossier doc references $defs (#/$defs/FieldCell).
      $refStrategy: 'root',
    });

    const fileName = `${fileBase}.schema.json`;
    const outPath = join(OUT_DIR, fileName);
    writeFileSync(outPath, `${JSON.stringify(jsonSchema, null, 2)}\n`, 'utf8');
    manifest[fileBase] = `./${fileName}`;

    console.log(`emitted ${fileName}`);
  }

  // index.json — the @gios/shared "./schema" export target; maps contract -> file.
  writeFileSync(
    join(OUT_DIR, 'index.json'),
    `${JSON.stringify(
      {
        $comment:
          'Cross-language contract manifest emitted by @gios/shared. Python workers load these to validate identical schemas. Generated — do not edit.',
        schemas: manifest,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  console.log(`emitted index.json (${Object.keys(manifest).length} schemas) -> ${OUT_DIR}`);
}

main();
