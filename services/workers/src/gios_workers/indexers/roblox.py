"""Roblox indexer (docs/plan/07-internal-library-indexers.md §5.3; adapters §3.10 local mode).

Read-only indexing of Rojo project files (*.project.json), Luau scripts, the ModuleScript require
graph, services, remotes, datastores, and Open Cloud metadata. Runtime boundary matters:
  - Rojo project maps filesystem paths -> Roblox service locations (ServerScriptService,
    ReplicatedStorage, StarterPlayerScripts, ...) which set environment = server | client | shared.
  - File-suffix convention: *.server.luau -> Script, *.client.luau -> LocalScript, *.luau -> ModuleScript.
  - require(...) calls -> dependency_edges(relation='requires'). Remotes/DataStores -> public_api.
  - Product/gamepass IDs are non-secret identifiers; Open Cloud API keys are secrets (Rust scanner).
  - Cloud/local mismatch -> na_reason='cloud_local_mismatch' (reported, not asserted).

> Honest stubs: Rojo/Luau parsing is TODO. The suffix->class mapping and service-location modeling
> are encoded so the require graph / runtime boundary contract is correct.
"""

from __future__ import annotations

from .base import Indexer, ManifestEntry, ParseResult

_ROBLOX_KINDS = frozenset({"rojo_project", "luau_module", "luau_server", "luau_client"})


def _environment_for(rel_path: str, file_kind: str) -> str:
    # Suffix convention first; Rojo service-location mapping refines this later (TODO).
    if file_kind == "luau_server" or rel_path.endswith(".server.luau"):
        return "server"
    if file_kind == "luau_client" or rel_path.endswith(".client.luau"):
        return "client"
    return "shared"  # plain ModuleScript


class RobloxIndexer(Indexer):
    engine = "roblox"

    def _claims_entry(self, entry: ManifestEntry) -> bool:
        return entry.file_kind in _ROBLOX_KINDS or entry.rel_path.endswith(".luau")

    def _parse_entry(self, entry: ManifestEntry, result: ParseResult) -> None:
        if entry.file_kind == "rojo_project" or entry.rel_path.endswith(".project.json"):
            self._parse_rojo(entry, result)
        else:
            self._parse_luau(entry, result)

    def _parse_rojo(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(roblox): parse *.project.json tree -> map filesystem paths to Roblox service locations.
        # Service location determines the runtime boundary (environment) for each script (§5.3).
        # Detect cloud/local mismatch -> na_reason='cloud_local_mismatch' on affected rows.
        ...

    def _parse_luau(self, entry: ManifestEntry, result: ParseResult) -> None:
        # TODO(roblox): summarize the table the module returns (public_api), services used,
        # RemoteEvent/RemoteFunction/BindableEvent usage (public_api.remotes), DataStoreService
        # (public_api.datastores), MarketplaceService product/gamepass IDs (non-secret metadata).
        # Build the require() graph -> dependency_edges(relation='requires').
        env = _environment_for(entry.rel_path, entry.file_kind)
        result.code_blocks.append(
            {
                "engine": self.engine,
                "language": "luau",
                "module_name": None,
                "file_path": entry.rel_path,
                "content_hash": entry.content_hash,
                "summary": None,  # never fabricated
                "public_api": {"environment": env, "remotes": [], "datastores": []},
                "dependencies": {"requires": []},
                "capability_tags": [],
                "na_reason": "not_parsed_stub",
                "upload_blocked": entry.upload_blocked,
            }
        )
