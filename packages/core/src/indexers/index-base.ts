/**
 * Read-only engine-indexer foundation (Phase 3 — 07-internal-library-indexers.md). The five hard
 * invariants (§1): READ-ONLY (never write a project file), LOCAL-FIRST (default local_only),
 * RESPECTFUL of unreleased work, HASH-BASED (content hash per file; re-index is a hash diff), and
 * SECRET-AWARE (scan text files BEFORE any summarization/upload; block on a positive finding).
 *
 * Division of labor (§2): in production the Rust native-core does the walk/hash/secret-scan and the
 * Python fleet parses; for the headless, testable in-process path (decisions-log D-009) this TS
 * module does a read-only walk + sha256 + secret scan and hands an IndexedFile[] to a pure per-engine
 * parser. Parsers never touch the filesystem — they are pure functions over the file list.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';

export type Engine = 'godot' | 'unity' | 'roblox' | 'other';

/** One file the walker surfaced: read-only content + its content hash + binary/secret flags. */
export interface IndexedFile {
  relPath: string;
  absPath: string;
  /** UTF-8 content for text files; '' for binary (body never parsed). */
  content: string;
  /** sha256 hex of the raw bytes (§9 hash-based; provenance + change detection). */
  hash: string;
  isBinary: boolean;
  /** True when a secret was detected — body is withheld from any summarization/upload (§5.4). */
  uploadBlocked: boolean;
  /** Redacted secret findings (never the raw secret) for secret_scan_findings (§5.4). */
  secretFindings: SecretFinding[];
}

export interface SecretFinding {
  ruleId: string;
  severity: 'high' | 'medium' | 'low';
  redactedExcerpt: string;
  suggestedAction: string;
}

/** A dependency edge a parser emits (resolved later against the row ids). */
export interface ParsedDependency {
  /** Path/GUID/require target as written in the source. */
  target: string;
  relation: 'requires' | 'instances' | 'extends' | 'references_guid' | 'uses_asset';
}

export interface ParsedAsset {
  engine: Engine;
  assetType: string; // taxonomy item (§23.1): sprite|model|material|shader|scene|prefab|audio|font|resource|plugin
  pathOrUri: string; // project-relative
  contentHash: string;
  license: string | null;
  licenseStatus: 'restricted' | 'permissive' | 'proprietary' | 'unknown' | 'cleared';
  tags: string[];
  dependencies: ParsedDependency[];
  reuseNotes: string | null;
  uploadBlocked: boolean;
  /** Engine-native stable id this row is referenced by (Unity `.meta` GUID) — drives GUID edge
   *  resolution (§5.6). Set when the parser knows it; absent otherwise. */
  guid?: string;
}

export interface ParsedCodeBlock {
  engine: Engine;
  language: string; // gdscript|gdshader|csharp|luau
  moduleName: string;
  filePath: string;
  contentHash: string;
  summary: string | null;
  publicApi: Record<string, unknown>;
  reusablePattern: string | null;
  dependencies: ParsedDependency[];
  testsPresent: boolean | null;
  qualityNotes: string | null;
  capabilityTags: string[];
  uploadBlocked: boolean;
  /** Engine-native stable id (Unity `.cs.meta` GUID) so a scene/prefab `{fileID, guid}` reference can
   *  resolve to this code block (§5.6 GUID edges). Absent for engines without GUIDs. */
  guid?: string;
}

export interface ParsedProject {
  engine: Engine;
  assets: ParsedAsset[];
  codeBlocks: ParsedCodeBlock[];
}

/** A pure per-engine parser: IndexedFile[] → ParsedProject. No filesystem access. */
export type EngineParser = (files: IndexedFile[]) => ParsedProject;

/* -------------------------------------------------------------------------- */
/* Cross-engine capability tags (§5.6 normalization set).                      */
/* -------------------------------------------------------------------------- */

export const CAPABILITY_TAGS = [
  'movement',
  'camera',
  'inventory',
  'dialogue',
  'ai',
  'save',
  'procedural_generation',
  'ui',
  'networking',
  'audio',
  'animation',
  'physics',
  'input',
  'shader',
  'minigame',
] as const;

/** Tag a code module by keyword over its name + content (§5.6; never asserts portability). */
export function capabilityTagsFor(name: string, content: string): string[] {
  const hay = `${name}\n${content}`.toLowerCase();
  const hits: string[] = [];
  const test = (tag: string, re: RegExp) => {
    if (re.test(hay)) hits.push(tag);
  };
  // Precision matters: a coarse term (bare "run"/"move"/"ai") matches almost any script and produces
  // noisy edges (P10 dogfood: a DialogueParser was mis-tagged 'movement' off a stray "run"). Each
  // pattern requires a capability-SPECIFIC token (engine idioms like move_and_slide / navmesh /
  // AudioStreamPlayer). NOTE: NO trailing \b on the group — real engine class names append a 2D/3D or
  // camelCase suffix (CharacterBody2D, AudioStreamPlayer, shader_type), so a closing \b would never
  // land and the canonical idiom would silently miss (P10 review). Short common words keep inner
  // \b…\b. beyond-spec: true semantic (embedding) matching is the next step and needs a provider; this
  // is the provider-free keyword floor.
  test(
    'movement',
    /\b(movement|velocity|locomot|character ?controller|characterbody|rigidbody|move_and_slide|move_toward)/,
  );
  test('camera', /\b(camera|cinemachine)/);
  test('inventory', /\b(inventory|backpack|item ?slot|loadout|hotbar)/);
  test('dialogue', /\b(dialogue|dialog|conversation|speaker|cutscene|narrative)/);
  test(
    'ai',
    /\b(enemy ?ai|behavio(u)?r ?tree|pathfind|navmesh|navigation ?agent|state ?machine|\bnpc\b)/,
  );
  test('save', /\b(save ?game|save_file|persistence|datastore|serializ|config_file)/);
  test(
    'procedural_generation',
    /\b(procedural|proc ?gen|wave ?function ?collapse|wfc|generate ?level)/,
  );
  test('ui', /\b(\bhud\b|main ?menu|widget|tooltip|control ?node|canvaslayer)/);
  test('networking', /\b(network|replicat|remote ?event|\brpc\b|multiplayer|enetmultiplayer)/);
  test(
    'audio',
    /\b(audiostream|audioplayer|audiolistener|\bsfx\b|soundtrack|\bmusic\b|audio ?bus)/,
  );
  test('animation', /\b(animationplayer|animationtree|\btween\b|spritesheet|animatedsprite)/);
  test(
    'physics',
    /\b(\bphysics\b|collisionshape|collision ?shape|raycast|area2d|area3d|kinematic|characterbody|physicsbody)/,
  );
  test(
    'input',
    /\b(input ?map|input_event|inputevent|keybind|keymap|gamepad|joypad|is_action_pressed|userinputservice)/,
  );
  test('shader', /\b(shader|viewport ?texture|subviewport|gdshader)/);
  test('minigame', /\bmini ?game/);
  return [...new Set(hits)];
}

/* -------------------------------------------------------------------------- */
/* Secret scanner (§5.4) — runs on text files before any parse/summarize.      */
/* -------------------------------------------------------------------------- */

const SECRET_RULES: ReadonlyArray<{
  ruleId: string;
  severity: 'high' | 'medium';
  re: RegExp;
  action: string;
}> = [
  {
    ruleId: 'aws_access_key',
    severity: 'high',
    re: /AKIA[0-9A-Z]{16}/,
    action: 'rotate key; move to OS keychain; exclude from index',
  },
  {
    ruleId: 'private_key_block',
    severity: 'high',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    action: 'remove key from repo; rotate',
  },
  {
    ruleId: 'roblox_open_cloud',
    severity: 'high',
    re: /\b[A-Za-z0-9_-]*OpenCloud[A-Za-z0-9_-]*\s*[:=]\s*['"]?[A-Za-z0-9_-]{24,}/i,
    action: 'move Open Cloud key to keychain; rotate',
  },
  {
    ruleId: 'generic_api_key',
    severity: 'medium',
    // Allow a snake/camel prefix on the key name so client_secret / refresh_token / app_password /
    // api_secret are caught — a leading \b before 'secret' missed those (review MED). The trailing \b
    // still anchors the keyword end before the assignment.
    re: /(?:[a-z0-9_]*?(?:api[_-]?key|secret|token|password))\b\s*[:=]\s*['"]?[A-Za-z0-9_-]{16,}/i,
    action: 'move to .env excluded from index / keychain; rotate',
  },
];

/** Scan text for likely secrets. Returns redacted findings (never the raw secret). */
export function scanSecrets(text: string): SecretFinding[] {
  const out: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    const m = rule.re.exec(text);
    if (m) {
      const matched = m[0];
      const redacted = matched.slice(0, Math.min(6, matched.length)) + '••••';
      out.push({
        ruleId: rule.ruleId,
        severity: rule.severity,
        redactedExcerpt: redacted,
        suggestedAction: rule.action,
      });
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Read-only walk + hash (§2 Rust role, mirrored in TS for the in-process path).*/
/* -------------------------------------------------------------------------- */

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'Library',
  'Temp',
  'Obj',
  'Logs',
  'UserSettings',
  '.import',
  '.godot',
]);

// Includes compiled engine/web-export binaries (wasm/pck/bin) — text-scanning a 30 MB Godot HTML5
// export wastes memory AND produces secret false positives off byte sequences that happen to spell a
// PEM armor / key keyword (D-023 dogfood: Bonesmash's index.wasm tripped private_key_block off the
// engine's baked-in mbedTLS armor string). Binary bodies are never parsed; a real secret in a binary
// is a different detection problem, out of scope for the text scanner.
const BINARY_EXT =
  /\.(png|jpg|jpeg|gif|webp|bmp|ogg|wav|mp3|mp4|ttf|otf|res|ctex|fbx|obj|blend|rbxl|rbxm|psd|tga|dll|so|wasm|pck|bin)$/i;

function isBinaryName(name: string): boolean {
  return BINARY_EXT.test(name);
}

/**
 * Walk a project tree READ-ONLY: list every file, sha256 its bytes, scan text files for secrets.
 * Opens files only for reading (readFile); never creates/modifies/deletes anything (PR-005).
 */
export async function readOnlyWalk(root: string): Promise<IndexedFile[]> {
  const out: IndexedFile[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue;
        await walk(join(dir, e.name));
      } else if (e.isFile()) {
        const absPath = join(dir, e.name);
        const buf = await readFile(absPath);
        const hash = createHash('sha256').update(buf).digest('hex');
        const binary = isBinaryName(e.name);
        const content = binary ? '' : buf.toString('utf8');
        const findings = binary ? [] : scanSecrets(content);
        out.push({
          relPath: relative(root, absPath).split(sep).join('/'),
          absPath,
          content: findings.length ? '' : content, // §5.4: withhold body when a secret was found
          hash,
          isBinary: binary,
          uploadBlocked: findings.length > 0,
          secretFindings: findings,
        });
      }
    }
  }
  await walk(root);
  return out;
}

/** Hash every file under a root (read-only) — used by the PR-005 read-only acceptance audit. */
export async function hashTree(root: string): Promise<Record<string, string>> {
  const files = await readOnlyWalk(root);
  const map: Record<string, string> = {};
  for (const f of files) map[f.relPath] = f.hash;
  return map;
}

/** Detect the engine of a project from its marker files (§2 step: detect engine). */
export async function detectEngine(root: string): Promise<Engine> {
  const names = new Set<string>();
  try {
    for (const e of await readdir(root, { withFileTypes: true })) names.add(e.name);
  } catch {
    return 'other';
  }
  if (names.has('project.godot')) return 'godot';
  if (names.has('Assets') && (names.has('ProjectSettings') || names.has('Packages')))
    return 'unity';
  if ([...names].some((n) => n.endsWith('.project.json')) || names.has('default.project.json'))
    return 'roblox';
  // Fall back to a deep scan for a .rbxlx or *.uproject etc.
  try {
    const stats = await stat(join(root, 'Assets'));
    if (stats.isDirectory()) return 'unity';
  } catch {
    /* not unity */
  }
  return 'other';
}
