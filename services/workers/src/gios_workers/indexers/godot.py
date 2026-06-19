"""Godot indexer (docs/plan/07-internal-library-indexers.md §5.1; adapters §3.11).

Read-only indexing of project.godot, .tscn scenes, .tres/.res resources, .gd scripts, .gdshader,
addons, autoloads, input map, import metadata. Respect .gdignore. Skip .import-generated artifacts
and binary .res. Prefer metadata/summaries over raw upload.

> Honest stubs: parsing routines are TODOs. The classification and skip rules are real so the
> structure is correct; field extraction returns shaped-but-empty rows rather than fabricated data.
"""

from __future__ import annotations

from .base import Indexer, ManifestEntry, ParseResult

# File kinds this indexer owns (set by the Rust walker's classifier).
_GODOT_KINDS = frozenset(
    {"godot_project", "godot_scene", "godot_resource", "gdscript", "gdshader", "godot_import"}
)
# Generated artifacts to never index as source (§5.1 risk row).
_SKIP_SUFFIXES = (".ctex", ".res")  # binary resources / import outputs


class GodotIndexer(Indexer):
    engine = "godot"

    def _claims_entry(self, entry: ManifestEntry) -> bool:
        if entry.rel_path.endswith(_SKIP_SUFFIXES):
            return False
        return entry.file_kind in _GODOT_KINDS

    def _parse_entry(self, entry: ManifestEntry, result: ParseResult) -> None:
        kind = entry.file_kind
        if kind == "godot_project":
            self._parse_project_godot(entry, result)
        elif kind == "godot_scene":
            self._parse_tscn(entry, result)
        elif kind in ("gdscript",):
            self._parse_gd(entry, result)
        elif kind == "gdshader":
            self._parse_shader(entry, result)
        elif kind == "godot_resource":
            self._parse_tres(entry, result)
        # godot_import metadata is attached to its source asset, not indexed standalone.

    def _parse_project_godot(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(godot): parse INI-like project.godot for config/name, config/features (engine version),
        # [autoload] (-> code_blocks with module_name=autoload name), [input] (input map), [application],
        # and addons under addons/. Honor .gdignore subtrees (excluded at the Rust walk layer).
        ...

    def _parse_tscn(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(godot): .tscn is text with [gd_scene],[ext_resource],[sub_resource],[node],[connection].
        # [ext_resource] -> dependency_edges(relation='instances'|'uses_asset');
        # [connection] -> public_api.signals. Summarize root node + child tree.
        result.assets.append(self._asset_stub(entry, asset_type="godot_scene"))

    def _parse_gd(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(godot): summarize class_name, extends, funcs, signals, exported vars, TODOs, patterns.
        # @tool scripts and addons/*/plugin.gd -> is_editor_code=true (reusable-package candidates).
        result.code_blocks.append(self._code_stub(entry, language="gdscript"))

    def _parse_shader(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(godot): .gdshader -> art asset / code_block hybrid; store uniforms as public_api.
        result.code_blocks.append(self._code_stub(entry, language="gdshader"))

    def _parse_tres(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(godot): text .tres custom resources -> asset row; binary .res handled by skip rule.
        result.assets.append(self._asset_stub(entry, asset_type="godot_resource"))

    # --- shaped-but-empty proposal builders (no fabricated field values) ----------------------

    def _asset_stub(self, entry: ManifestEntry, *, asset_type: str) -> dict:
        return {
            "engine": self.engine,
            "asset_type": asset_type,
            "path_or_uri": entry.rel_path,
            "content_hash": entry.content_hash,
            "tags": [],
            "dependencies": [],
            "license_status": "restricted",  # §5.5 unknown license defaults to restricted
            "na_reason": "not_parsed_stub",
            "upload_blocked": entry.upload_blocked,
        }

    def _code_stub(self, entry: ManifestEntry, *, language: str) -> dict:
        return {
            "engine": self.engine,
            "language": language,
            "module_name": None,
            "file_path": entry.rel_path,
            "content_hash": entry.content_hash,
            "summary": None,  # provider-adapter generated later; never fabricated here
            "public_api": {},
            "dependencies": {},
            "capability_tags": [],  # §5.6 cross-engine tags (no false equivalence)
            "na_reason": "not_parsed_stub",
            "upload_blocked": entry.upload_blocked,
        }
