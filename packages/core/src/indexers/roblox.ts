/**
 * Roblox engine parser (Phase 3 — 07-internal-library-indexers.md §5.3). PURE: IndexedFile[] →
 * ParsedProject. No filesystem, no DB, no network — the read-only walk + sha256 + secret scan already
 * happened in index-base.readOnlyWalk (decisions-log D-009); this module only parses the file list.
 *
 * §5.3 mapping (load-bearing per §23 "client/server separation matters [S31]"):
 *   - Parse the Rojo `*.project.json` tree → filesystem path ⇒ Roblox service location
 *     (ServerScriptService / ReplicatedStorage / StarterPlayer…). The service location drives the
 *     runtime boundary `environment` = server | client | shared.
 *   - File-suffix convention ⇒ instance class: `*.server.luau` → Script (environment=server),
 *     `*.client.luau` → LocalScript (environment=client), `*.luau` → ModuleScript (environment=shared);
 *     a ModuleScript's `public_api.returns` is the table it `return`s.
 *   - Build the ModuleScript require() graph from `require(...)` calls → dependencies (relation
 *     'requires'). Record RemoteEvent / RemoteFunction (and BindableEvent) usage in
 *     `public_api.remotes` and DataStoreService access in `public_api.datastores`.
 *   - MarketplaceService / product / gamepass IDs are non-secret identifiers → captured as metadata,
 *     not blocked (only Open Cloud / API keys are secrets, handled upstream by the §5.4 scanner).
 *
 * Invariants honored here (§1): READ-ONLY (pure fn), SECRET-AWARE (NEVER read a body when
 * file.uploadBlocked or file.content === '' — those were withheld by the scanner; we still emit a
 * metadata-only row carrying path + hash + uploadBlocked), HASH-BASED (contentHash = file.hash),
 * and licensing defaults to restricted unless a LICENSE/SPDX is found (§5.5). Summaries/reuse/quality
 * prose stays null — those are LLM-adapter outputs added later (PR-008); we never fabricate them.
 */
import {
  capabilityTagsFor,
  type EngineParser,
  type IndexedFile,
  type ParsedAsset,
  type ParsedCodeBlock,
  type ParsedDependency,
} from './index-base.js';

/** A withheld file (secret found upstream, or binary) must never have its body parsed. */
function isBodyAvailable(file: IndexedFile): boolean {
  return !file.uploadBlocked && file.content !== '';
}

/** A LICENSE / COPYING / SPDX marker promotes license_status to 'permissive' (§5.5). */
function findLicense(files: IndexedFile[]): boolean {
  return files.some((f) => {
    const base = f.relPath.split('/').pop() ?? '';
    if (/^(LICENSE|LICENCE|COPYING)(\.|$)/i.test(base)) return true;
    if (isBodyAvailable(f) && /\bSPDX-License-Identifier:/.test(f.content)) return true;
    return false;
  });
}

/* -------------------------------------------------------------------------- */
/* Rojo project tree → service-location map (§5.3).                            */
/* -------------------------------------------------------------------------- */

type Environment = 'server' | 'client' | 'shared';

/** Roblox service locations that pin a runtime boundary (anything else defaults to shared). */
const SERVER_SERVICES = new Set(['ServerScriptService', 'ServerStorage']);
const CLIENT_SERVICES = new Set([
  'StarterPlayer',
  'StarterPlayerScripts',
  'StarterCharacterScripts',
  'StarterGui',
  'StarterPack',
]);

/** One filesystem path the Rojo tree binds to a service, with the resolved runtime boundary. */
interface RojoBinding {
  /** Project-relative path the Rojo node's `$path` points at (normalized, no leading "./"). */
  path: string;
  /** The top-level service this subtree lands under (e.g. 'ServerScriptService'). */
  service: string;
  environment: Environment;
}

function environmentForService(service: string): Environment {
  if (SERVER_SERVICES.has(service)) return 'server';
  if (CLIENT_SERVICES.has(service)) return 'client';
  return 'shared';
}

function normalizeRelPath(p: string): string {
  return p.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Walk a parsed Rojo `tree` object collecting every `$path` binding under its owning top-level
 * service. The top-level keys of `tree` are service names; each node may carry `$path` (a folder or
 * file) and/or nested child instance keys. We only need the path → service mapping to resolve a
 * source file's runtime boundary, so we record each `$path` with the service at the root of its branch.
 */
function collectRojoBindings(tree: Record<string, unknown>): RojoBinding[] {
  const bindings: RojoBinding[] = [];
  for (const [serviceName, node] of Object.entries(tree)) {
    if (serviceName.startsWith('$')) continue; // $className / $properties on the DataModel itself
    const environment = environmentForService(serviceName);
    visit(node, serviceName, environment, bindings);
  }
  return bindings;
}

function visit(node: unknown, service: string, environment: Environment, out: RojoBinding[]): void {
  if (node === null || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  const path = obj['$path'];
  if (typeof path === 'string') {
    out.push({ path: normalizeRelPath(path), service, environment });
  }
  for (const [key, child] of Object.entries(obj)) {
    if (key.startsWith('$')) continue; // $path/$className/$properties handled above / not recursable
    visit(child, service, environment, out);
  }
}

/** Resolve a source file's environment from the Rojo bindings (longest matching `$path` wins). */
function environmentFromBindings(relPath: string, bindings: RojoBinding[]): Environment | null {
  let best: RojoBinding | null = null;
  for (const b of bindings) {
    if (b.path === '') continue;
    const underBranch = relPath === b.path || relPath.startsWith(`${b.path}/`);
    if (!underBranch) continue;
    if (!best || b.path.length > best.path.length) best = b;
  }
  return best ? best.environment : null;
}

/* -------------------------------------------------------------------------- */
/* Luau classification + lightweight body inspection.                          */
/* -------------------------------------------------------------------------- */

type InstanceClass = 'Script' | 'LocalScript' | 'ModuleScript';

interface LuauKind {
  instanceClass: InstanceClass;
  /** Environment from the file-suffix convention; the Rojo binding overrides this when present. */
  suffixEnvironment: Environment;
  moduleName: string;
}

/** Classify a `.luau` file by its filename suffix (§5.3 suffix → instance class). */
function classifyLuau(relPath: string): LuauKind | null {
  const base = relPath.split('/').pop() ?? '';
  if (!base.toLowerCase().endsWith('.luau')) return null;
  if (/\.server\.luau$/i.test(base)) {
    return { instanceClass: 'Script', suffixEnvironment: 'server', moduleName: stripLuau(base) };
  }
  if (/\.client\.luau$/i.test(base)) {
    return {
      instanceClass: 'LocalScript',
      suffixEnvironment: 'client',
      moduleName: stripLuau(base),
    };
  }
  return {
    instanceClass: 'ModuleScript',
    suffixEnvironment: 'shared',
    moduleName: stripLuau(base),
  };
}

/** Module name = the filename without the `.server`/`.client` qualifier and the `.luau` extension. */
function stripLuau(base: string): string {
  return base.replace(/\.(server|client)\.luau$/i, '').replace(/\.luau$/i, '');
}

/** Parse every `require(...)` target written in the source → dependency targets (relation requires). */
function extractRequires(content: string): string[] {
  const out: string[] = [];
  const re = /\brequire\s*\(\s*([^)]*?)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const target = (m[1] ?? '').trim();
    if (target) out.push(target);
  }
  return [...new Set(out)];
}

/**
 * Collect the table-keyed function/value names a ModuleScript exposes. We scan for the common Luau
 * "return a table" patterns: `Foo.bar = function(...)`, `function Foo.bar(...)`, `function Foo:bar(...)`,
 * and entries inside an inline `return { bar = ..., baz = ... }`. This is a structural heuristic, not a
 * full Luau parse — it never fabricates an API; it only reports identifiers literally present.
 */
function extractReturnedApi(content: string): string[] {
  const names = new Set<string>();

  // `Module.foo = function` / `function Module.foo(` / `function Module:foo(`
  const dotAssign = /(?:^|\n)\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*=\s*function\b/g;
  const fnDecl = /\bfunction\s+([A-Za-z_]\w*)[.:]([A-Za-z_]\w*)\s*\(/g;
  for (const re of [dotAssign, fnDecl]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const member = m[2];
      if (member) names.add(member);
    }
  }

  // Inline `return { a = ..., b = function ... }` — capture the keys of the returned literal.
  const ret = /\breturn\s*\{([\s\S]*?)\}/.exec(content);
  if (ret && ret[1]) {
    const body = ret[1];
    const keyRe = /(?:^|[,{\s])([A-Za-z_]\w*)\s*=/g;
    let km: RegExpExecArray | null;
    while ((km = keyRe.exec(body)) !== null) {
      const key = km[1];
      if (key) names.add(key);
    }
  }

  return [...names];
}

/** Roblox networking instances surfaced into public_api.remotes (§5.3). */
function extractRemotes(content: string): string[] {
  const kinds = [
    'RemoteEvent',
    'RemoteFunction',
    'BindableEvent',
    'BindableFunction',
    'UnreliableRemoteEvent',
  ];
  return kinds.filter((k) => new RegExp(`\\b${k}\\b`).test(content));
}

/** DataStore access surfaced into public_api.datastores (§5.3; §5.6 'save' capability). */
function extractDatastores(content: string): string[] {
  const out = new Set<string>();
  if (/\bDataStoreService\b/.test(content)) out.add('DataStoreService');
  if (/\bGetDataStore\b/.test(content)) out.add('GetDataStore');
  if (/\bGetOrderedDataStore\b/.test(content)) out.add('GetOrderedDataStore');
  if (/\bMemoryStoreService\b/.test(content)) out.add('MemoryStoreService');
  return [...out];
}

/** Monetization references — captured as metadata (§5.3), NOT secrets. */
function extractMonetization(content: string): string[] {
  const out = new Set<string>();
  if (/\bMarketplaceService\b/.test(content)) out.add('MarketplaceService');
  if (/\bPromptProductPurchase\b/.test(content)) out.add('PromptProductPurchase');
  if (/\bPromptGamePassPurchase\b/.test(content)) out.add('PromptGamePassPurchase');
  return [...out];
}

/** Roblox services referenced via GetService("X") or game:GetService(X). */
function extractServices(content: string): string[] {
  const out = new Set<string>();
  const re = /GetService\s*\(\s*['"]?([A-Za-z]\w*)['"]?\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const svc = m[1];
    if (svc) out.add(svc);
  }
  return [...out];
}

/** A `.spec.luau` sibling (TestEZ convention) or describe()/it() markers signal tests present. */
function hasTestMarker(relPath: string, content: string): boolean {
  if (/\.spec\.luau$/i.test(relPath)) return true;
  return /\b(describe|it|expect)\s*\(/.test(content);
}

/* -------------------------------------------------------------------------- */
/* Parser entry point.                                                         */
/* -------------------------------------------------------------------------- */

export const parseRoblox: EngineParser = (files) => {
  // 1. Build the Rojo service map from the first parseable *.project.json (default.project.json wins).
  const bindings = buildBindings(files);

  const assets: ParsedAsset[] = [];
  const codeBlocks: ParsedCodeBlock[] = [];
  const licensePresent = findLicense(files);
  const licenseStatus: ParsedAsset['licenseStatus'] = licensePresent ? 'permissive' : 'restricted';

  for (const file of files) {
    const base = file.relPath.split('/').pop() ?? '';
    const isProjectJson = /\.project\.json$/i.test(base);
    const luau = classifyLuau(file.relPath);

    if (isProjectJson) {
      // The Rojo project file is a project-config asset (taxonomy 'resource').
      assets.push(makeAsset(file, 'resource', ['rojo', 'project-config'], licenseStatus));
      continue;
    }

    if (luau) {
      codeBlocks.push(makeCodeBlock(file, luau, bindings));
      continue;
    }

    // Any other file the walker surfaced (models, audio, etc.) is recorded as a metadata asset row.
    assets.push(classifyOtherAsset(file, licenseStatus));
  }

  return { engine: 'roblox', assets, codeBlocks };
};

/** Find the first parseable Rojo project file and collect its path→service bindings. */
function buildBindings(files: IndexedFile[]): RojoBinding[] {
  const projectFiles = files
    .filter((f) => /\.project\.json$/i.test(f.relPath.split('/').pop() ?? ''))
    .sort((a, b) => {
      // Prefer default.project.json, then shallower paths, for a deterministic primary tree.
      const aDefault = /(^|\/)default\.project\.json$/i.test(a.relPath) ? 0 : 1;
      const bDefault = /(^|\/)default\.project\.json$/i.test(b.relPath) ? 0 : 1;
      if (aDefault !== bDefault) return aDefault - bDefault;
      return a.relPath.split('/').length - b.relPath.split('/').length;
    });

  for (const pf of projectFiles) {
    if (!isBodyAvailable(pf)) continue; // withheld (secret/binary) — cannot read the tree
    let parsed: unknown;
    try {
      parsed = JSON.parse(pf.content);
    } catch {
      continue; // §9 parse_error: skip; the file is still indexed as an asset row above
    }
    if (parsed && typeof parsed === 'object') {
      const tree = (parsed as Record<string, unknown>)['tree'];
      if (tree && typeof tree === 'object') {
        return collectRojoBindings(tree as Record<string, unknown>);
      }
    }
  }
  return [];
}

function makeAsset(
  file: IndexedFile,
  assetType: string,
  tags: string[],
  licenseStatus: ParsedAsset['licenseStatus'],
): ParsedAsset {
  return {
    engine: 'roblox',
    assetType,
    pathOrUri: file.relPath,
    contentHash: file.hash,
    license: null,
    licenseStatus,
    tags,
    dependencies: [],
    reuseNotes: null,
    uploadBlocked: file.uploadBlocked,
  };
}

/** Map a non-Luau, non-project file to an asset taxonomy item from its extension. */
function classifyOtherAsset(
  file: IndexedFile,
  licenseStatus: ParsedAsset['licenseStatus'],
): ParsedAsset {
  const base = file.relPath.split('/').pop() ?? '';
  const ext = base.includes('.') ? (base.split('.').pop() ?? '').toLowerCase() : '';
  let assetType = 'resource';
  const tags: string[] = [];
  if (/^(png|jpg|jpeg|gif|webp|bmp|tga|psd)$/.test(ext)) assetType = 'sprite';
  else if (/^(ogg|wav|mp3)$/.test(ext)) assetType = 'audio';
  else if (/^(fbx|obj|mesh)$/.test(ext)) assetType = 'model';
  else if (/^(rbxm|rbxmx)$/.test(ext)) {
    assetType = 'model';
    tags.push('roblox-model');
  } else if (/^(ttf|otf)$/.test(ext)) assetType = 'font';
  if (file.isBinary) tags.push('binary');
  return makeAsset(file, assetType, tags, licenseStatus);
}

function makeCodeBlock(
  file: IndexedFile,
  luau: LuauKind,
  bindings: RojoBinding[],
): ParsedCodeBlock {
  // The Rojo service location is authoritative for environment; fall back to the suffix convention.
  const fromTree = environmentFromBindings(file.relPath, bindings);
  const environment: Environment = fromTree ?? luau.suffixEnvironment;

  const bodyOk = isBodyAvailable(file);
  const content = bodyOk ? file.content : '';

  const dependencies: ParsedDependency[] = bodyOk
    ? extractRequires(content).map((target) => ({ target, relation: 'requires' as const }))
    : [];

  // public_api: always carry the structural facts (instanceClass + environment). Body-derived fields
  // (returns/remotes/datastores/services) are only populated when the body was NOT withheld.
  const publicApi: Record<string, unknown> = {
    instanceClass: luau.instanceClass,
    environment,
  };
  if (luau.instanceClass === 'ModuleScript') {
    publicApi['returns'] = bodyOk ? extractReturnedApi(content) : [];
  }
  if (bodyOk) {
    const remotes = extractRemotes(content);
    const datastores = extractDatastores(content);
    const monetization = extractMonetization(content);
    const services = extractServices(content);
    if (remotes.length) publicApi['remotes'] = remotes;
    if (datastores.length) publicApi['datastores'] = datastores;
    if (monetization.length) publicApi['monetization'] = monetization;
    if (services.length) publicApi['services'] = services;
  }

  const testsPresent = bodyOk ? hasTestMarker(file.relPath, content) : null;

  return {
    engine: 'roblox',
    language: 'luau',
    moduleName: luau.moduleName,
    filePath: file.relPath,
    contentHash: file.hash,
    summary: null, // LLM-adapter output (PR-008) — never fabricated here
    publicApi,
    reusablePattern: null,
    dependencies,
    testsPresent,
    qualityNotes: file.uploadBlocked ? 'body withheld: secret finding (upload_blocked)' : null,
    // Tag from name + (available) body; a withheld body contributes only the name (no leaked content).
    capabilityTags: capabilityTagsFor(luau.moduleName, content),
    uploadBlocked: file.uploadBlocked,
  };
}
