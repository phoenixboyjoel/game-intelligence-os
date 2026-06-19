/**
 * Godot engine parser (Phase 3 — 07-internal-library-indexers.md §5.1).
 *
 * PURE function over the already-walked `IndexedFile[]` (the Rust walker / `readOnlyWalk` did the FS
 * read + sha256 + secret scan). This module NEVER touches the filesystem and is fully deterministic
 * (decisions-log D-009 in-process testable path). It maps Godot source files onto the §9/§11 field
 * sets: `.tscn` → scene assets (with `[ext_resource]` dependency edges), `.gd` → gdscript code blocks
 * (class_name / extends / functions / signals, preload+extends dependencies), `.gdshader` → shader
 * assets, source media (`.png`/`.svg`/`.ogg`/…) → sprite/audio assets, and `project.godot` autoloads
 * → global code blocks.
 *
 * Secret-aware (§5.4): when `file.uploadBlocked` is true the walker already withheld the body
 * (`file.content === ''`). This parser NEVER reads such bodies — it still emits a metadata-only row
 * (path + hash) with `uploadBlocked: true` so the secret-scan gate has a row to block on. Likewise
 * `summary` is always null here — natural-language summaries are added later by the provider adapter
 * (PR-008), never fabricated in the parser.
 */
import {
  capabilityTagsFor,
  type EngineParser,
  type IndexedFile,
  type ParsedAsset,
  type ParsedCodeBlock,
  type ParsedDependency,
  type ParsedProject,
} from './index-base.js';

const ENGINE = 'godot' as const;

/* -------------------------------------------------------------------------- */
/* File-kind classification (§5.1 "what to inspect").                          */
/* -------------------------------------------------------------------------- */

const SCENE_RE = /\.tscn$/i;
const SCRIPT_RE = /\.gd$/i;
const SHADER_RE = /\.gdshader$/i;
const RESOURCE_RE = /\.tres$/i;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|tga)$/i;
const AUDIO_RE = /\.(ogg|wav|mp3)$/i;
const FONT_RE = /\.(ttf|otf|woff2?)$/i;
const PROJECT_FILE = 'project.godot';
/** Godot config/settings files (INI). These hold export creds → common secret home (§5.1 risk row). */
const CONFIG_RE = /(?:^|\/)(?:export_presets\.cfg|export_credentials\.cfg|\.cfg)$/i;

/** A LICENSE/COPYING/SPDX marker anywhere flips assets from 'restricted' to 'permissive' (§5.5). */
function detectPermissiveLicense(files: IndexedFile[]): boolean {
  return files.some((f) => {
    if (/(?:^|\/)(?:LICENSE|COPYING)(?:\.[A-Za-z0-9]+)?$/i.test(f.relPath)) return true;
    if (f.uploadBlocked || f.content === '') return false; // never read a withheld body (§5.4)
    return /SPDX-License-Identifier:\s*\S+/.test(f.content);
  });
}

/* -------------------------------------------------------------------------- */
/* project.godot (INI-like) parsing (§5.1 implementation notes).               */
/* -------------------------------------------------------------------------- */

interface GodotProjectInfo {
  configName: string | null;
  /** autoload name → target path/script as written (e.g. "*res://globals/game.gd"). */
  autoloads: Array<{ name: string; target: string }>;
  /** input map action names (the [input] section keys). */
  inputActions: string[];
  /** addon plugin directories referenced under addons/. */
  addons: string[];
}

/** Parse the relevant sections of a `project.godot` INI body. Body must already be vetted (§5.4). */
function parseProjectGodot(content: string): GodotProjectInfo {
  const info: GodotProjectInfo = { configName: null, autoloads: [], inputActions: [], addons: [] };
  let section = '';
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec?.[1]) {
      section = sec[1].toLowerCase();
      continue;
    }
    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (!kv?.[1]) continue;
    const key = kv[1].trim();
    const value = (kv[2] ?? '').trim();
    if (section === 'application' && key === 'config/name') {
      info.configName = stripQuotes(value);
    } else if (section === 'autoload') {
      info.autoloads.push({ name: key, target: stripQuotes(value) });
    } else if (section === 'input') {
      info.inputActions.push(key);
    } else if (section === 'editor_plugins' && key === 'enabled') {
      // enabled=PackedStringArray("res://addons/foo/plugin.cfg", ...)
      for (const m of value.matchAll(/res:\/\/addons\/([^/"]+)\//g)) {
        if (m[1]) info.addons.push(m[1]);
      }
    }
  }
  return info;
}

function stripQuotes(s: string): string {
  const m = /^"(.*)"$/.exec(s.trim());
  return m?.[1] ?? s.trim();
}

/* -------------------------------------------------------------------------- */
/* .tscn scene parsing (§5.1: [ext_resource] → dependency edges).              */
/* -------------------------------------------------------------------------- */

/** Extract `[ext_resource ... path="res://..."]` targets and classify the dependency relation. */
function parseSceneDependencies(content: string): ParsedDependency[] {
  const deps: ParsedDependency[] = [];
  const seen = new Set<string>();
  for (const m of content.matchAll(/\[ext_resource\b([^\]]*)\]/g)) {
    const attrs = m[1] ?? '';
    const pathMatch = /\bpath="([^"]+)"/.exec(attrs);
    const typeMatch = /\btype="([^"]+)"/.exec(attrs);
    const target = pathMatch?.[1];
    if (!target || seen.has(target)) continue;
    seen.add(target);
    // A PackedScene ext_resource is an instanced sub-scene; everything else is an asset use (§5.1).
    const relation = typeMatch?.[1] === 'PackedScene' ? 'instances' : 'uses_asset';
    deps.push({ target, relation });
  }
  return deps;
}

/* -------------------------------------------------------------------------- */
/* .gd GDScript parsing (§5.1: class_name/extends/functions/signals + deps).    */
/* -------------------------------------------------------------------------- */

interface GdPublicApi {
  extends: string | null;
  class_name: string | null;
  functions: string[];
  signals: string[];
  [key: string]: unknown;
}

function parseGdScript(content: string): { api: GdPublicApi; dependencies: ParsedDependency[] } {
  let extendsName: string | null = null;
  let className: string | null = null;
  const functions: string[] = [];
  const signals: string[] = [];
  const dependencies: ParsedDependency[] = [];
  const depSeen = new Set<string>();
  const addDep = (target: string, relation: ParsedDependency['relation']) => {
    const key = `${relation}:${target}`;
    if (depSeen.has(key)) return;
    depSeen.add(key);
    dependencies.push({ target, relation });
  };

  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    const ext = /^extends\s+([A-Za-z_][\w.]*|"[^"]+")/.exec(line);
    if (ext?.[1]) {
      extendsName = stripQuotes(ext[1]);
      // `extends "res://foo.gd"` is a script-inheritance dependency (§5.1).
      if (/^res:\/\//.test(extendsName)) addDep(extendsName, 'extends');
      continue;
    }
    const cn = /^class_name\s+([A-Za-z_]\w*)/.exec(line);
    if (cn?.[1]) {
      className = cn[1];
      continue;
    }
    // Only public functions (no leading underscore) go in the public API surface.
    const fn = /^(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+)?func\s+([A-Za-z_]\w*)/.exec(line);
    if (fn?.[1] && !fn[1].startsWith('_')) {
      functions.push(fn[1]);
      continue;
    }
    const sig = /^signal\s+([A-Za-z_]\w*)/.exec(line);
    if (sig?.[1]) {
      signals.push(sig[1]);
      continue;
    }
    // preload()/load() of another resource is a 'requires' dependency edge.
    for (const m of line.matchAll(/\b(?:preload|load)\(\s*"([^"]+)"\s*\)/g)) {
      if (m[1]) addDep(m[1], 'requires');
    }
  }

  return {
    api: {
      extends: extendsName,
      class_name: className,
      functions,
      signals,
    },
    dependencies,
  };
}

/** True when a `.gd` file is a GUT/GdUnit test or otherwise looks like a test (§ tests_present). */
function looksLikeTest(relPath: string, content: string): boolean {
  if (/(?:^|\/)test[_/].*\.gd$|_test\.gd$|(?:^|\/)tests?\//i.test(relPath)) return true;
  if (content === '') return false; // withheld body — cannot inspect (§5.4)
  return /\bextends\s+(?:"?res:\/\/addons\/(?:gut|gdUnit4)\/|GutTest\b|GdUnitTestSuite\b)/.test(
    content,
  );
}

/* -------------------------------------------------------------------------- */
/* Asset-type classification for media/resource files (§23.1 taxonomy).        */
/* -------------------------------------------------------------------------- */

function classifyAssetType(relPath: string): string | null {
  if (SCENE_RE.test(relPath)) return 'scene';
  if (SHADER_RE.test(relPath)) return 'shader';
  if (IMAGE_RE.test(relPath)) return 'sprite';
  if (AUDIO_RE.test(relPath)) return 'audio';
  if (FONT_RE.test(relPath)) return 'font';
  if (RESOURCE_RE.test(relPath)) return 'resource';
  return null;
}

function moduleNameFromPath(relPath: string): string {
  const base = relPath.split('/').pop() ?? relPath;
  return base.replace(/\.[^.]+$/, '');
}

/* -------------------------------------------------------------------------- */
/* The parser (the exported contract).                                         */
/* -------------------------------------------------------------------------- */

export const parseGodot: EngineParser = (files): ParsedProject => {
  const permissive = detectPermissiveLicense(files);
  const licenseStatus: ParsedAsset['licenseStatus'] = permissive ? 'permissive' : 'restricted';
  const license: string | null = permissive ? 'permissive' : null;

  const assets: ParsedAsset[] = [];
  const codeBlocks: ParsedCodeBlock[] = [];

  const baseAsset = (
    file: IndexedFile,
    assetType: string,
    dependencies: ParsedDependency[],
    tags: string[],
    reuseNotes: string | null,
  ): ParsedAsset => ({
    engine: ENGINE,
    assetType,
    pathOrUri: file.relPath,
    contentHash: file.hash,
    license,
    licenseStatus,
    tags,
    dependencies,
    reuseNotes,
    uploadBlocked: file.uploadBlocked,
  });

  for (const file of files) {
    const rel = file.relPath;
    const withheld = file.uploadBlocked || file.content === '';

    /* --- project.godot: parse metadata; emit autoloads as global code blocks. --- */
    if (rel === PROJECT_FILE || rel.endsWith(`/${PROJECT_FILE}`)) {
      if (!withheld) {
        const info = parseProjectGodot(file.content);
        for (const autoload of info.autoloads) {
          const target = autoload.target.replace(/^\*/, ''); // leading * = "enabled" marker
          const deps: ParsedDependency[] = /^res:\/\//.test(target)
            ? [{ target, relation: 'requires' }]
            : [];
          codeBlocks.push({
            engine: ENGINE,
            language: 'gdscript',
            moduleName: autoload.name,
            filePath: rel,
            contentHash: file.hash,
            summary: null,
            publicApi: { autoload: true, target },
            reusablePattern: null,
            dependencies: deps,
            testsPresent: false,
            qualityNotes: 'autoload singleton (project.godot [autoload])',
            capabilityTags: capabilityTagsFor(autoload.name, target),
            uploadBlocked: file.uploadBlocked,
          });
        }
      }
      // The project settings file itself is a 'resource' asset row (metadata even if withheld).
      assets.push(
        baseAsset(
          file,
          'resource',
          [],
          ['project-settings'],
          'Godot project settings (project.godot)',
        ),
      );
      continue;
    }

    /* --- Config/settings (export_presets.cfg, *.cfg): common secret home (§5.4). --- */
    if (CONFIG_RE.test(rel)) {
      // NEVER read the body when withheld; still emit a metadata-only row to gate on.
      assets.push(
        baseAsset(
          file,
          'resource',
          [],
          ['config'],
          file.uploadBlocked
            ? 'config file withheld: secret detected (upload_blocked)'
            : 'Godot config/settings file',
        ),
      );
      continue;
    }

    /* --- .gd GDScript → code block. --- */
    if (SCRIPT_RE.test(rel)) {
      const parsed = withheld
        ? { api: { extends: null, class_name: null, functions: [], signals: [] }, dependencies: [] }
        : parseGdScript(file.content);
      const moduleName = parsed.api.class_name ?? moduleNameFromPath(rel);
      codeBlocks.push({
        engine: ENGINE,
        language: 'gdscript',
        moduleName,
        filePath: rel,
        contentHash: file.hash,
        summary: null,
        publicApi: parsed.api,
        reusablePattern: null,
        dependencies: parsed.dependencies,
        testsPresent: withheld ? null : looksLikeTest(rel, file.content),
        qualityNotes: file.uploadBlocked ? 'body withheld: secret detected (upload_blocked)' : null,
        capabilityTags: capabilityTagsFor(moduleName, withheld ? '' : file.content),
        uploadBlocked: file.uploadBlocked,
      });
      continue;
    }

    /* --- .tscn scene → asset with [ext_resource] dependency edges. --- */
    if (SCENE_RE.test(rel)) {
      const deps = withheld ? [] : parseSceneDependencies(file.content);
      assets.push(baseAsset(file, 'scene', deps, ['scene'], null));
      continue;
    }

    /* --- .gdshader → shader asset. --- */
    if (SHADER_RE.test(rel)) {
      assets.push(baseAsset(file, 'shader', [], ['shader'], null));
      continue;
    }

    /* --- media / .tres resource → asset. Skip .import sidecars (generated, §5.1). --- */
    if (/\.import$/i.test(rel)) continue;
    const assetType = classifyAssetType(rel);
    if (assetType) {
      assets.push(baseAsset(file, assetType, [], [assetType], null));
      continue;
    }
  }

  return { engine: ENGINE, assets, codeBlocks };
};
