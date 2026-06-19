/**
 * Unity engine parser (Phase 3 — 07-internal-library-indexers.md §5.2). PURE function over an
 * already-walked IndexedFile[] (no filesystem, no DB, no network) → ParsedProject. The Rust walker
 * (§2) already did the read-only walk + sha256 + secret scan and excluded Library/Temp/Obj/Logs/
 * UserSettings; this module only classifies + parses the text bodies it was handed.
 *
 * What it extracts (per §5.2 "Unity indexer"):
 *   - `.meta`  → GUID source-of-truth. Each `.meta` carries a `guid:`; we build a guid→assetPath map
 *                so cross-file `{fileID, guid}` references resolve. `.meta` is NOT its own row — it is
 *                folded into the asset it shadows (§6 "Do not separate `.meta` from its asset"). A
 *                bare `<asset>.meta` whose `<asset>` was not walked is still indexed as a metadata row.
 *   - `.unity` → ParsedAsset assetType='scene'   (taxonomy: Prototype / scene).
 *   - `.prefab`→ ParsedAsset assetType='prefab'.
 *   - `.mat`   → ParsedAsset assetType='material'.
 *   - `.cs`    → ParsedCodeBlock language='csharp', moduleName=class name,
 *                publicApi={ namespace, class, public_methods[], serialized_fields[] }.
 *   - `.asmdef`→ assembly-definition; its name + referenced assemblies are dependencies a C# block in
 *                the same assembly folder carries (§5.2 "C# code_blocks carry the owning asmdef").
 *
 * Dependency edges (§5.6):
 *   - scene/prefab referencing a script by `{fileID, guid}` → relation 'references_guid'
 *     (resolved=false when no `.meta` in the project declares that guid).
 *   - a `.cs` file's `using` directives + its owning `.asmdef` → relation 'requires' / 'uses_asset'.
 *
 * Secret-awareness (§5.4): when file.uploadBlocked is true or file.content is '', the body is
 * SECRET-WITHHELD — we never read it; the file is still indexed as a metadata-only row (path + hash)
 * with uploadBlocked=true. Licensing (§5.5): license defaults restricted unless a LICENSE / SPDX
 * header is found, then permissive. Summaries are LLM-authored later, never fabricated here (summary
 * / reusablePattern / qualityNotes stay null).
 */
import {
  capabilityTagsFor,
  type EngineParser,
  type IndexedFile,
  type ParsedAsset,
  type ParsedCodeBlock,
  type ParsedDependency,
} from './index-base.js';

const ENGINE = 'unity' as const;

/** Asset extension → §23.1 taxonomy assetType. */
const ASSET_TYPE_BY_EXT: ReadonlyArray<{ ext: string; assetType: string }> = [
  { ext: '.unity', assetType: 'scene' },
  { ext: '.prefab', assetType: 'prefab' },
  { ext: '.mat', assetType: 'material' },
  { ext: '.asset', assetType: 'resource' },
];

function assetTypeFor(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  for (const { ext, assetType } of ASSET_TYPE_BY_EXT) {
    if (lower.endsWith(ext)) return assetType;
  }
  return null;
}

/** A LICENSE/COPYING file or an SPDX header → permissive; otherwise restricted (§5.5). */
function projectIsPermissive(files: IndexedFile[]): boolean {
  return files.some((f) => {
    const name = f.relPath.toLowerCase();
    if (/(^|\/)(license|licence|copying)(\.[a-z0-9]+)?$/.test(name)) return true;
    // SPDX headers only count when we can actually read the body (not secret-withheld / binary).
    if (!f.uploadBlocked && !f.isBinary && f.content) {
      return /SPDX-License-Identifier:\s*\S+/.test(f.content);
    }
    return false;
  });
}

/** Parse the `guid:` out of a `.meta` body. Returns null when withheld/binary/absent. */
function guidFromMeta(file: IndexedFile): string | null {
  if (file.uploadBlocked || !file.content) return null;
  const m = /^\s*guid:\s*([0-9a-fA-F]+)\s*$/m.exec(file.content);
  return m?.[1] ?? null;
}

/** All `{fileID: .., guid: <hex>, ...}` references in a scene/prefab body → unique guids. */
function guidRefsFromYaml(content: string): string[] {
  const guids = new Set<string>();
  const re = /\{fileID:\s*-?\d+\s*,\s*guid:\s*([0-9a-fA-F]+)\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const g = m[1];
    if (g) guids.add(g);
  }
  return [...guids];
}

interface AsmdefInfo {
  /** Folder prefix (relPath up to and including the trailing '/') the asmdef governs. */
  dir: string;
  name: string;
  references: string[];
}

/** Parse a `.asmdef` (JSON) into {name, references}. Best-effort; never throws on bad JSON. */
function parseAsmdef(file: IndexedFile): AsmdefInfo | null {
  if (file.uploadBlocked || !file.content) return null;
  const slash = file.relPath.lastIndexOf('/');
  const dir = slash >= 0 ? file.relPath.slice(0, slash + 1) : '';
  try {
    const json = JSON.parse(file.content) as { name?: unknown; references?: unknown };
    const name = typeof json.name === 'string' ? json.name : file.relPath;
    const references = Array.isArray(json.references)
      ? json.references.filter((r): r is string => typeof r === 'string')
      : [];
    return { dir, name, references };
  } catch {
    return { dir, name: file.relPath, references: [] };
  }
}

/** The nearest enclosing asmdef for a `.cs` file: the asmdef whose folder is the longest prefix. */
function owningAsmdef(relPath: string, asmdefs: AsmdefInfo[]): AsmdefInfo | null {
  let best: AsmdefInfo | null = null;
  for (const a of asmdefs) {
    if (relPath.startsWith(a.dir) && (best === null || a.dir.length > best.dir.length)) best = a;
  }
  return best;
}

interface CsharpApi {
  namespace: string | null;
  class: string | null;
  public_methods: string[];
  serialized_fields: string[];
}

/** Extract namespace, first class, public method names, and serialized field names from C#. */
function parseCsharp(content: string): CsharpApi {
  const namespace = /^\s*namespace\s+([A-Za-z_][\w.]*)/m.exec(content)?.[1] ?? null;
  // First top-level class/struct name (the module's primary type).
  const cls =
    /\b(?:public|internal|sealed|abstract|partial|static|\s)*\bclass\s+([A-Za-z_]\w*)/.exec(
      content,
    )?.[1] ??
    /\b(?:public|internal|\s)*\bstruct\s+([A-Za-z_]\w*)/.exec(content)?.[1] ??
    null;

  const public_methods = new Set<string>();
  const methodRe =
    /\bpublic\s+(?:static\s+|virtual\s+|override\s+|async\s+|sealed\s+)*[A-Za-z_][\w.<>,[\]\s]*?\s+([A-Za-z_]\w*)\s*\(/g;
  let mm: RegExpExecArray | null;
  while ((mm = methodRe.exec(content)) !== null) {
    const name = mm[1];
    // Filter out C# keywords that can slip past the loose type pattern.
    if (name && !CS_KEYWORDS.has(name)) public_methods.add(name);
  }

  const serialized_fields = new Set<string>();
  // public fields → serialized by Unity; [SerializeField] private fields → also serialized.
  const pubFieldRe = /\bpublic\s+[A-Za-z_][\w.<>,[\]]*\s+([A-Za-z_]\w*)\s*(?:=|;)/g;
  let pf: RegExpExecArray | null;
  while ((pf = pubFieldRe.exec(content)) !== null) {
    const name = pf[1];
    if (name && !CS_KEYWORDS.has(name)) serialized_fields.add(name);
  }
  const serFieldRe =
    /\[SerializeField\][\s\S]{0,80}?\b[A-Za-z_][\w.<>,[\]]*\s+([A-Za-z_]\w*)\s*(?:=|;)/g;
  let sf: RegExpExecArray | null;
  while ((sf = serFieldRe.exec(content)) !== null) {
    const name = sf[1];
    if (name) serialized_fields.add(name);
  }

  return {
    namespace,
    class: cls,
    public_methods: [...public_methods],
    serialized_fields: [...serialized_fields],
  };
}

const CS_KEYWORDS = new Set([
  'if',
  'for',
  'foreach',
  'while',
  'switch',
  'return',
  'using',
  'lock',
  'catch',
  'class',
  'struct',
  'new',
  'get',
  'set',
]);

/** `using Foo.Bar;` directives → dependency targets (relation 'requires'). */
function usingsFromCsharp(content: string): string[] {
  const out = new Set<string>();
  const re = /^\s*using\s+(?:static\s+)?([A-Za-z_][\w.]*)\s*;/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const ns = m[1];
    if (ns) out.add(ns);
  }
  return [...out];
}

/** Is this `.cs` a test file/marker (§3.2 tests_present)? Path heuristic + NUnit attributes. */
function detectTests(relPath: string, content: string): boolean {
  if (/(^|\/)tests?\//i.test(relPath) || /tests?\.cs$/i.test(relPath)) return true;
  return /\[(Test|TestFixture|UnityTest|TestCase)\b/.test(content);
}

/** Derive a module name for a `.cs` block: class name → file stem fallback. */
function moduleNameFor(relPath: string, className: string | null): string {
  if (className) return className;
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  return base.replace(/\.cs$/i, '');
}

export const parseUnity: EngineParser = (files) => {
  const permissive = projectIsPermissive(files);
  const licenseStatus: ParsedAsset['licenseStatus'] = permissive ? 'permissive' : 'restricted';

  // 1. GUID source-of-truth: map every guid declared by a `.meta` → the asset path it shadows.
  const guidByAssetPath = new Map<string, string>(); // assetRelPath → guid
  const knownGuids = new Set<string>();
  for (const f of files) {
    if (!f.relPath.toLowerCase().endsWith('.meta')) continue;
    const guid = guidFromMeta(f);
    if (!guid) continue;
    knownGuids.add(guid);
    const assetPath = f.relPath.slice(0, -'.meta'.length); // strip trailing `.meta`
    guidByAssetPath.set(assetPath, guid);
  }

  // 2. asmdefs (assembly boundaries) so C# blocks can carry their owning assembly.
  const asmdefs: AsmdefInfo[] = [];
  for (const f of files) {
    if (f.relPath.toLowerCase().endsWith('.asmdef')) {
      const info = parseAsmdef(f);
      if (info) asmdefs.push(info);
    }
  }

  // Track which `.meta` files were folded into an asset row, so a bare `.meta` (no walked asset)
  // is still surfaced as a metadata-only row rather than silently dropped.
  const assetPaths = new Set<string>();
  for (const f of files) {
    if (assetTypeFor(f.relPath) !== null) assetPaths.add(f.relPath);
  }

  const assets: ParsedAsset[] = [];
  const codeBlocks: ParsedCodeBlock[] = [];

  for (const f of files) {
    const lower = f.relPath.toLowerCase();
    const withheld = f.uploadBlocked || f.content === '';

    // ---- C# code blocks -------------------------------------------------
    if (lower.endsWith('.cs')) {
      const api: CsharpApi = withheld
        ? { namespace: null, class: null, public_methods: [], serialized_fields: [] }
        : parseCsharp(f.content);
      const className = api.class;
      const moduleName = moduleNameFor(f.relPath, className);
      // This `.cs`'s own GUID (from its sibling `.cs.meta`) — lets a scene/prefab {fileID, guid}
      // reference resolve to THIS code block in the linking layer (§5.6).
      const ownScriptGuid = guidByAssetPath.get(f.relPath) ?? null;

      const deps: ParsedDependency[] = [];
      if (!withheld) {
        for (const u of usingsFromCsharp(f.content)) {
          deps.push({ target: u, relation: 'requires' });
        }
      }
      const asm = owningAsmdef(f.relPath, asmdefs);
      if (asm) {
        deps.push({ target: asm.name, relation: 'requires' });
      }

      codeBlocks.push({
        engine: ENGINE,
        language: 'csharp',
        moduleName,
        filePath: f.relPath,
        contentHash: f.hash,
        summary: null, // LLM-authored later — never fabricated.
        publicApi: {
          namespace: api.namespace,
          class: className,
          public_methods: api.public_methods,
          serialized_fields: api.serialized_fields,
        },
        reusablePattern: null,
        dependencies: deps,
        testsPresent: withheld ? null : detectTests(f.relPath, f.content),
        qualityNotes: withheld ? 'secret-withheld: body not parsed' : null,
        capabilityTags: capabilityTagsFor(moduleName, withheld ? '' : f.content),
        uploadBlocked: f.uploadBlocked,
        ...(ownScriptGuid ? { guid: ownScriptGuid } : {}),
      });
      continue;
    }

    // ---- Assets (scene / prefab / material / resource) ------------------
    const assetType = assetTypeFor(f.relPath);
    if (assetType !== null) {
      const deps: ParsedDependency[] = [];
      // {fileID, guid} references → references_guid edges; resolved against known `.meta` guids.
      if (!withheld) {
        for (const g of guidRefsFromYaml(f.content)) {
          deps.push({ target: g, relation: 'references_guid' });
        }
      }
      const ownGuid = guidByAssetPath.get(f.relPath) ?? null;
      const metaMissing = ownGuid === null;
      const reuseNotes = withheld
        ? 'secret-withheld: body not parsed'
        : metaMissing
          ? 'meta_missing: no .meta GUID for this asset'
          : null;

      assets.push({
        engine: ENGINE,
        assetType,
        pathOrUri: f.relPath,
        contentHash: f.hash,
        license: null,
        licenseStatus,
        tags: ownGuid ? [`guid:${ownGuid}`] : [],
        dependencies: deps,
        reuseNotes,
        uploadBlocked: f.uploadBlocked,
        ...(ownGuid ? { guid: ownGuid } : {}),
      });
      continue;
    }

    // ---- Bare `.meta` whose shadowed asset was not walked --------------
    // (`.meta` for a walked asset is folded above via guidByAssetPath; only orphans land here.)
    if (lower.endsWith('.meta')) {
      const shadowed = f.relPath.slice(0, -'.meta'.length);
      if (assetPaths.has(shadowed)) continue; // already represented by its asset row
      // Skip folder/script `.meta` whose target is non-asset (e.g. .cs.meta, folder.meta) —
      // those are GUID carriers only, already consumed into the guid map.
      // Surface only genuinely orphaned ASSET `.meta` (a `.meta` for a missing scene/prefab/mat).
      if (assetTypeFor(shadowed) === null) continue;
      const guid = guidFromMeta(f);
      assets.push({
        engine: ENGINE,
        assetType: assetTypeFor(shadowed) ?? 'resource',
        pathOrUri: shadowed,
        contentHash: f.hash,
        license: null,
        licenseStatus,
        tags: guid ? [`guid:${guid}`] : [],
        dependencies: [],
        reuseNotes: 'asset_body_missing: indexed from .meta only',
        uploadBlocked: f.uploadBlocked,
        ...(guid ? { guid } : {}),
      });
    }
  }

  // Edge resolution (does a referenced guid exist? → dependency_edges.resolved) is a downstream
  // linking-layer concern; the parser records targets as-written. `knownGuids` is the resolution
  // set that layer consults — the §5.6 contract keeps the pure parser from asserting resolvability.
  void knownGuids;

  return { engine: ENGINE, assets, codeBlocks };
};
