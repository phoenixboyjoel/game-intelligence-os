"""Cross-language contract tests — the reason the Python fleet exists (locked architecture §8).

`@gios/shared` defines the contracts once in zod and emits them as JSON Schema to
packages/shared/dist/schema/*.json. The TS core (dispatch.ts) parses the `jobPayload` union before
enqueue; this fleet must validate the SAME shape on consume. These tests prove the bridge holds: a
payload the TS side produces validates here, and a malformed one is rejected (not silently passed).
"""

from gios_workers.schemas import available_contracts, validate

CONTRACTS = (
    "source-item",
    "claim",
    "adapter-result",
    "dossier",
    "verifier-report",
    "job-payload",
)


def test_all_contracts_are_emitted() -> None:
    """Every shared contract has its JSON Schema on disk (pnpm -F @gios/shared build:schema ran)."""
    avail = available_contracts()
    missing = [name for name in CONTRACTS if not avail.get(name)]
    assert not missing, f"missing emitted schemas: {missing} (run @gios/shared schema emit)"


def test_valid_fetch_job_payload_passes() -> None:
    """A fetch payload shaped exactly as the TS enqueue produces validates against the contract."""
    payload = {
        "job_type": "fetch",
        "adapter": "steam_store",
        "adapter_version": "0.0.0",
        "source_item_id": "00000000-0000-0000-0000-000000000000",
        "canonical_url": "https://store.steampowered.com/app/1/",
        "file_hash": None,
        "force_new_snapshot": False,
        "data_boundary": "metadata_only",
        "rbac_roles": [],
        "credential_ref": None,
    }
    result = validate("job-payload", payload)
    assert result.validated, f"expected valid, got errors: {result.errors}"


def test_malformed_job_payload_is_rejected() -> None:
    """A fetch payload missing required fields fails the contract (real failure, not deferred)."""
    result = validate("job-payload", {"job_type": "fetch"})  # missing adapter + source_item_id
    assert not result.ok, "malformed payload must not validate"
    assert not result.deferred, (
        "schema is present, so this is a real validation failure, not deferred"
    )


def test_unknown_job_type_is_rejected() -> None:
    """An unknown discriminant value matches no variant of the union."""
    result = validate("job-payload", {"job_type": "not_a_real_verb"})
    assert not result.ok and not result.deferred
