"""Unity indexer (docs/plan/07-internal-library-indexers.md §5.2; adapters §3.12).

Read-only indexing of Assets, Packages/manifest.json, ProjectSettings, .meta GUIDs, YAML
scenes/prefabs, C# scripts, materials/shaders, ScriptableObjects, asmdefs. Hard rules:
  - **Ignore Library/Temp/Obj/Logs/UserSettings** (generated; excluded at the Rust walk layer).
  - **.meta files are source truth for GUIDs** — never separate a .meta from its asset.
  - Cross-file references are {fileID, guid} -> dependency_edges(relation='references_guid').
  - A missing .meta -> na_reason='meta_missing' (not dropped). Binary YAML -> na_reason='binary_yaml'.

> Honest stubs: YAML/.meta parsing is TODO. GUID-keying, Library exclusion, and the .meta/asset
> pairing rules are encoded structurally so the contract is correct.
"""

from __future__ import annotations

from .base import Indexer, ManifestEntry, ParseResult

_UNITY_KINDS = frozenset(
    {
        "unity_project",
        "unity_meta",
        "unity_scene",
        "unity_prefab",
        "unity_asset",  # material/shader/ScriptableObject/etc.
        "csharp",
        "unity_asmdef",
        "unity_manifest",
    }
)
# Directories Unity generates; excluded by the Rust walker but guarded here too (§5.2).
_IGNORED_DIRS = ("Library/", "Temp/", "Obj/", "Logs/", "UserSettings/")


class UnityIndexer(Indexer):
    engine = "unity"

    def _claims_entry(self, entry: ManifestEntry) -> bool:
        if any(seg in entry.rel_path.replace("\\", "/") for seg in _IGNORED_DIRS):
            return False  # never index generated dirs
        return entry.file_kind in _UNITY_KINDS

    def _parse_entry(self, entry: ManifestEntry, result: ParseResult) -> None:
        kind = entry.file_kind
        if kind == "unity_meta":
            self._parse_meta(entry, result)
        elif kind in ("unity_scene", "unity_prefab", "unity_asset"):
            self._parse_yaml_asset(entry, result)
        elif kind == "csharp":
            self._parse_csharp(entry, result)
        elif kind == "unity_asmdef":
            self._parse_asmdef(entry, result)
        elif kind in ("unity_project", "unity_manifest"):
            self._parse_project(entry, result)

    def _parse_meta(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(unity): parse YAML .meta for `guid` + import settings. The GUID is the asset identity.
        # The .meta is indexed AS PART OF its asset (do not separate); here we record the GUID so
        # references_guid edges can resolve. Missing .meta on a sibling asset -> na_reason='meta_missing'.
        ...

    def _parse_yaml_asset(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(unity): parse Unity YAML (multi-doc, !u! tags). If force-text serialization is off the
        # file is binary -> na_reason='binary_yaml', metadata only. Extract {fileID, guid} refs ->
        # dependency_edges(relation='references_guid'). Addressables/AssetBundle markers -> tags.
        result.assets.append(self._asset_stub(entry))

    def _parse_csharp(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(unity): summarize namespaces, MonoBehaviour/ScriptableObject classes, public+serialized
        # fields, deps, tests. Owning asmdef goes in dependencies; Packages/ code -> is_package_code.
        result.code_blocks.append(self._code_stub(entry))

    def _parse_asmdef(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(unity): asmdef/asmref define assembly boundaries -> attach to code_blocks.dependencies.
        ...

    def _parse_project(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(unity): ProjectSettings/ProjectVersion.txt -> engine version;
        # Packages/manifest.json -> package list; TagManager.asset -> tags/layers.
        ...

    def _asset_stub(self, entry: ManifestEntry) -> dict:
        return {
            "engine": self.engine,
            "asset_type": entry.file_kind,
            "path_or_uri": entry.rel_path,
            "content_hash": entry.content_hash,
            "external_ids": {},  # GUID lands here once .meta is parsed
            "tags": [],
            "dependencies": [],
            "license_status": "restricted",
            "na_reason": "not_parsed_stub",
            "upload_blocked": entry.upload_blocked,
        }

    def _code_stub(self, entry: ManifestEntry) -> dict:
        return {
            "engine": self.engine,
            "language": "csharp",
            "module_name": None,
            "file_path": entry.rel_path,
            "content_hash": entry.content_hash,
            "summary": None,
            "public_api": {},
            "dependencies": {},  # owning asmdef once parsed
            "capability_tags": [],
            "na_reason": "not_parsed_stub",
            "upload_blocked": entry.upload_blocked,
        }
