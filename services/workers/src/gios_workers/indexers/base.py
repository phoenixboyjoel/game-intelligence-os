"""Indexer ABC — consumes the Rust FileManifest, produces asset/code proposals.

docs/plan/07-internal-library-indexers.md §2 pins the boundary: Rust walks + hashes + secret-scans
and emits a `FileManifest` (one row per file); Python parsers turn changed files into `assets` /
`code_blocks` / `dependency_edges` / `capability_tags`. The five hard invariants (§1) are enforced
here structurally:

  - Read-only      — indexers receive a manifest; they open files O_RDONLY for parsing only and
                     never write to the project tree (PR-005 "no project file changes after scan").
  - Local-first    — parsing is on-machine; nothing leaves without explicit opt-in (data boundary).
  - Hash-based     — re-index is a hash diff; unchanged files are skipped by the orchestrator.
  - Secret-aware   — a manifest entry with upload_blocked=true never has its body parsed/summarized.
  - Unreleased-safe— projects default to data_boundary='local_only'.
"""

from __future__ import annotations

import abc
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..config import get_logger

log = get_logger("gios_workers.indexers")


@dataclass(frozen=True)
class ManifestEntry:
    """One file from the Rust-produced FileManifest (§2 diagram; §3.3 file_manifest table)."""

    rel_path: str
    abs_path: str
    file_kind: str  # 'godot_scene' | 'unity_meta' | 'luau_module' | ...
    size_bytes: int
    content_hash: str  # BLAKE3 hex
    is_binary: bool = False
    upload_blocked: bool = False  # positive secret finding (§5.4) — body withheld by Rust
    secret_findings: tuple[dict[str, Any], ...] = ()

    @property
    def path(self) -> Path:
        return Path(self.abs_path)

    @property
    def parseable(self) -> bool:
        """A file is parseable only if it is text, not binary, and not secret-blocked."""
        return not self.is_binary and not self.upload_blocked

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> ManifestEntry:
        return cls(
            rel_path=row["rel_path"],
            abs_path=row.get("abs_path") or row.get("path") or row["rel_path"],
            file_kind=row.get("file_kind", "unknown"),
            size_bytes=int(row.get("size_bytes", 0)),
            content_hash=row.get("content_hash", ""),
            is_binary=bool(row.get("is_binary", False)),
            upload_blocked=bool(row.get("upload_blocked", False)),
            secret_findings=tuple(row.get("secret_findings") or ()),
        )


@dataclass
class ParseResult:
    """What an indexer proposes for one project scan. All rows are *proposals* (humans approve)."""

    project_id: str
    engine: str
    assets: list[dict[str, Any]] = field(default_factory=list)
    code_blocks: list[dict[str, Any]] = field(default_factory=list)
    dependency_edges: list[dict[str, Any]] = field(default_factory=list)
    parse_errors: list[dict[str, Any]] = field(default_factory=list)

    def add_parse_error(self, rel_path: str, na_reason: str, detail: str = "") -> None:
        # NA-with-reason, never a silent drop (§9 failure table).
        self.parse_errors.append({"rel_path": rel_path, "na_reason": na_reason, "detail": detail})


class Indexer(abc.ABC):
    """Base class for engine indexers."""

    engine: str = "base"

    def index(self, project_id: str, manifest: list[ManifestEntry]) -> ParseResult:
        """Parse the relevant manifest entries for this engine into a ParseResult.

        Skips binary/secret-blocked files (records them as NA), delegates per-file parsing to
        `_parse_entry`. Read-only throughout.
        """
        result = ParseResult(project_id=project_id, engine=self.engine)
        for entry in manifest:
            if not self._claims_entry(entry):
                continue
            if entry.upload_blocked:
                # §5.4 hard gate: body withheld; record it, never parse it.
                result.add_parse_error(
                    entry.rel_path,
                    "secret_blocked",
                    "upload_blocked=true; body withheld by Rust scanner",
                )
                log.warning("indexer_skip_secret", engine=self.engine, rel_path=entry.rel_path)
                continue
            if entry.is_binary:
                result.add_parse_error(entry.rel_path, "binary", "binary file; metadata only")
                continue
            try:
                self._parse_entry(entry, result)
            except Exception as exc:  # noqa: BLE001 - one bad file must not fail the whole scan
                result.add_parse_error(entry.rel_path, "parse_error", type(exc).__name__)
                log.warning(
                    "indexer_parse_error",
                    engine=self.engine,
                    rel_path=entry.rel_path,
                    error_type=type(exc).__name__,
                )
        return result

    @abc.abstractmethod
    def _claims_entry(self, entry: ManifestEntry) -> bool:
        """Return True if this indexer is responsible for the given manifest entry."""
        raise NotImplementedError

    @abc.abstractmethod
    def _parse_entry(self, entry: ManifestEntry, result: ParseResult) -> None:
        """Parse one file (read-only) and append proposals to `result`."""
        raise NotImplementedError
