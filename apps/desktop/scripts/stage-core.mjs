/**
 * Stage the core sidecar + its unbundleable runtime deps into `src-tauri/resources/core/` so the
 * Tauri bundler can ship them (tauri.conf.json → bundle.resources). At runtime the Rust core
 * (core_sidecar.rs) resolves `<resource_dir>/core/gios-core.cjs` and runs it with the host Node;
 * Node then resolves the dynamic `import('@electric-sql/pglite*')` from the sibling `node_modules`.
 *
 * What ships (see build-bundle.mjs header): the esbuild bundle `gios-core.cjs` (pg/pg-boss inlined),
 * plus the two `@electric-sql` packages, which are zero-dependency and carry their own .wasm/.data —
 * esbuild cannot inline those, so they must be real files beside the bundle. We copy each package's
 * full directory (so subpath exports like `@electric-sql/pglite/contrib/pg_trgm` resolve) but drop
 * `*.map` sourcemaps, which are ~half the bytes and never needed at runtime. `@anthropic-ai/sdk` is
 * deliberately NOT staged — it is only used by the API-key fallback adapter; the shipped app is the
 * keyless Claude-Code-login path (decisions-log D-014).
 *
 * Idempotent: wipes resources/core first, then re-stages. Run via `pnpm -F @gios/desktop stage:core`
 * (wired into tauri.conf.json beforeBuildCommand after `@gios/core build:bundle`).
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..'); // scripts → desktop → apps → repo
const coreBundle = join(repoRoot, 'packages', 'core', 'dist', 'gios-core.cjs');
const stageDir = join(repoRoot, 'apps', 'desktop', 'src-tauri', 'resources', 'core');
const stageModules = join(stageDir, 'node_modules', '@electric-sql');

// Resolve from @gios/core, which declares the pglite deps directly (build-bundle externalizes them).
const require = createRequire(pathToFileURL(join(repoRoot, 'packages', 'core', 'package.json')));

/** Walk up from a resolved entry file to the package root whose package.json `name` matches. */
function packageRoot(name) {
  let dir = dirname(require.resolve(name));
  while (dir !== dirname(dir)) {
    const pj = join(dir, 'package.json');
    if (existsSync(pj)) {
      try {
        if (JSON.parse(readFileSync(pj, 'utf8')).name === name) return dir;
      } catch {
        // keep walking
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`could not locate the package root for ${name}`);
}

function dirSizeMb(p) {
  let bytes = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    const st = statSync(cur);
    if (st.isDirectory()) {
      for (const e of readdirSync(cur)) stack.push(join(cur, e));
    } else {
      bytes += st.size;
    }
  }
  return (bytes / 1024 / 1024).toFixed(1);
}

if (!existsSync(coreBundle)) {
  throw new Error(
    `core bundle not found at ${coreBundle} — run \`pnpm -F @gios/core build:bundle\` first.`,
  );
}

// 1. Clean + recreate the stage dir (idempotent).
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageModules, { recursive: true });

// 2. Copy the sidecar bundle.
cpSync(coreBundle, join(stageDir, 'gios-core.cjs'));

// 3. Copy each unbundleable package, dereferencing pnpm symlinks and dropping sourcemaps.
const PACKAGES = ['@electric-sql/pglite', '@electric-sql/pglite-pgvector'];
for (const name of PACKAGES) {
  const src = packageRoot(name);
  const dest = join(stageDir, 'node_modules', name);
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (from) => !from.endsWith('.map'),
  });
}

console.log(`[stage-core] staged → ${stageDir} (${dirSizeMb(stageDir)} MB)`);
for (const name of PACKAGES) {
  console.log(`[stage-core]   • ${name}`);
}
