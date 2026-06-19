"""`document_file` adapter — documents / files (docs/plan/04-source-adapters.md §3.14, S43).

PDF, DOCX, Markdown, CSV, images, notes, user-provided research packs. Uses Unstructured (Python)
for deterministic parsing first; OCR only where unavoidable, with confidence labels. Preserve the
original file; immutable per hash (re-index on hash change). Malicious file -> terminal block.

> Honest stub: no real parsing yet. Deterministic-first is the rule; when only OCR could apply, the
> extracted fields must carry confidence/uncertainty labels and never be stated as confirmed facts.
"""

from __future__ import annotations

from .base import Adapter, AdapterContext, FetchStatus, make_error, policy_note


class DocumentFileAdapter(Adapter):
    name = "document_file"
    version = "0.1.0"

    def gate_secret_scan(self, ctx: AdapterContext, result: dict) -> None:
        # The Rust walker secret-scans before Python sees a body (§23). If the manifest flagged this
        # file (payload.upload_blocked), do not read/forward the body.
        if ctx.payload.get("upload_blocked"):
            result["errors"].append(
                make_error(
                    category="secret_detected",
                    code="upload_blocked",
                    message="file flagged by secret scanner; body withheld",
                    dead_letter=True,
                )
            )
            result["policy_notes"].append(
                policy_note("secret_scan", "block", "upload_blocked=true; no body parsed")
            )

    def _fetch(self, ctx: AdapterContext, result: dict) -> None:
        if any(e.get("category") == "secret_detected" for e in result["errors"]):
            result["fetch_status"] = str(FetchStatus.FAILED_TERMINAL)
            return
        # TODO(parse): Unstructured partition() -> text, tables, pages/chunks, metadata, media refs.
        # TODO(ocr): only if direct extraction fails; label OCR-derived fields with confidence (§3.14).
        # TODO(hash): file_hash drives idempotency + immutability (re-index on hash change).
        result["external_ids"] = {"file_hash": ctx.file_hash or ""}
        result["fetch_status"] = str(FetchStatus.FETCHED)
        result["policy_notes"].append(
            policy_note("fetch", "stub", "document parse not implemented; deterministic-first TODO")
        )
        result["extracted_text"] = None  # never fabricate document text
