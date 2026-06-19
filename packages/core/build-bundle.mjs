/**
 * esbuild the core into a single `dist/gios-core.cjs` the Tauri Rust core spawns as its API sidecar
 * (02-architecture §9.2). The SQL migrations are EMBEDDED into the bundle (read here at build time and
 * injected via useEmbeddedMigrations) so the one file carries the schema — no .sql files on disk.
 *
 * First-party TS (core + @gios/db + @gios/shared) and pure-JS deps are bundled — including pg and
 * pg-boss, which are STATICALLY imported in the boot graph (db/pool.ts, queue/boss.ts); bundling them
 * means a shipped app never crashes on a missing `require('pg')` even though the embedded PGlite path
 * never calls into them. Two deps stay EXTERNAL: `@electric-sql/*` ships its own .wasm/.data and is
 * loaded by a dynamic import on the pglite path (it must be a real file beside the bundle — staged
 * into resources/core/node_modules by apps/desktop/scripts/stage-core.mjs), and `@anthropic-ai/sdk`
 * is dynamically imported ONLY by the API-key fallback adapter (the default is the keyless CLI
 * adapter), so the keyless shipped app neither bundles nor ships it.
 */
import { build } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '..', 'db', 'migrations');

// Read + split each migration into {name, up, down} exactly as the runner does.
const UP = '-- @UP';
const DOWN = '-- @DOWN';
const embedded = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => {
    const text = readFileSync(join(migrationsDir, f), 'utf8');
    const upIdx = text.indexOf(UP);
    const downIdx = text.indexOf(DOWN);
    if (upIdx === -1) throw new Error(`Migration ${f} missing ${UP}`);
    const up = (downIdx === -1 ? text.slice(upIdx) : text.slice(upIdx, downIdx))
      .replace(UP, '')
      .trim();
    const down = downIdx === -1 ? '' : text.slice(downIdx).replace(DOWN, '').trim();
    return { name: f.replace(/\.sql$/, ''), up, down };
  });

// Generated entry: inject the embedded migrations, then boot the standalone core.
const entry = `
import { useEmbeddedMigrations } from '@gios/db';
import { bootStandalone } from './src/api/server.ts';
useEmbeddedMigrations(${JSON.stringify(embedded)});
bootStandalone().catch((e) => {
  console.error('[gios-core] sidecar boot failed:', e && e.message ? e.message : e);
  process.exit(1);
});
`;

const result = await build({
  stdin: { contents: entry, resolveDir: here, sourcefile: 'gios-core-entry.ts', loader: 'ts' },
  outfile: 'dist/gios-core.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // Only genuinely-unbundleable deps stay external (see the header note). pg's optional native driver
  // (pg-native) and the cloudflare socket shim are runtime-optional requires we never hit on the node
  // embedded path — mark them external so esbuild doesn't fail trying to resolve absent packages.
  external: ['@electric-sql/*', '@anthropic-ai/sdk', 'pg-native', 'cloudflare:sockets'],
  logLevel: 'info',
  banner: {
    js: '/* Game Intelligence OS — core API sidecar (esbuild bundle, embedded migrations). */',
  },
});

if (result.errors.length) {
  console.error(result.errors);
  process.exit(1);
}
console.log(`[gios-core] bundled ${embedded.length} migrations → dist/gios-core.cjs`);
