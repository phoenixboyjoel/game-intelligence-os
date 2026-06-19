"""Engine indexers — read-only, local-first, hash-based, secret-aware (docs/plan/07-...indexers.md).

PR-005: index Godot, Unity, Roblox projects read-only; **no project file changes after scan**.

Division of labor (§2): the Rust walker (Tauri core) does the read-only walk, BLAKE3 hashing, and
secret scanning, then emits a `FileManifest`. These Python indexers are *parsers only* — they
consume the manifest and produce `assets` / `code_blocks` / `dependency_edges` / `capability_tags`
proposals. They open nothing for write, never see a body the scanner flagged (upload_blocked), and
never mutate the project tree.
"""

from __future__ import annotations

from .base import Indexer, ManifestEntry, ParseResult

__all__ = ["Indexer", "ManifestEntry", "ParseResult"]
