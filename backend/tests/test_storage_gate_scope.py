# SPDX-License-Identifier: AGPL-3.0-only
"""The storage gate is decided per scope (#166).

The state under test is the one a ``--no-minio`` install is in after its
administrator follows the installer's advice and configures storage under
Settings: **one organisation row active, no platform row, no
``EVIDENCE_BUCKET``**. Before #166 every organisation-scoped operation was
gated on the platform scope and refused there, and the platform scope itself
had no way to get a store.
"""
from __future__ import annotations

import uuid

import pytest

from services import s3_service, storage_config, storage_service
from services.storage_config import SSE_NONE, StorageNotConfigured, StoredConfigRow

ORG = "11111111-1111-1111-1111-111111111111"
OTHER_ORG = "22222222-2222-2222-2222-222222222222"

_ENV = (
    "EVIDENCE_BUCKET",
    "EVIDENCE_BUCKET_FILE",
    "AWS_ENDPOINT_URL",
    "EVIDENCE_PUBLIC_ENDPOINT",
    "AZURE_STORAGE_ACCOUNT_NAME",
    "OSS_SINGLE_TENANT",
)


def _row(**overrides) -> StoredConfigRow:
    base = dict(
        config_id=str(uuid.uuid4()),
        organization_id=ORG,
        provider="aws_s3",
        bucket="org-bucket",
        region="eu-west-2",
        endpoint_url="",
        public_endpoint="",
        path_style=False,
        sse_mode=SSE_NONE,
        access_key_id="AKIAORG",
        secret_access_key="org-secret",
        key_version="1",
        is_bundled=False,
    )
    base.update(overrides)
    return StoredConfigRow(**base)


@pytest.fixture
def org_row_only(monkeypatch):
    """One organisation row, no platform row, nothing in the environment."""
    for name in _ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(storage_config, "_get_redis", lambda: None)
    rows = [_row()]
    storage_config.use_loader(lambda: rows)
    storage_service.invalidate()
    try:
        yield rows
    finally:
        storage_config.use_loader(lambda: [])
        storage_service.invalidate()


# ---------------------------------------------------------------------------
# A. Organisation-scoped operations are decided by the organisation's store
# ---------------------------------------------------------------------------


def test_the_state_under_test_is_what_the_issue_describes(org_row_only):
    assert storage_config.resolve(ORG).is_configured is True
    assert storage_config.resolve(ORG).source == storage_config.SOURCE_ORG
    assert storage_config.resolve_platform().is_configured is False
    assert storage_service.get_backend() == "none"


def test_an_organisation_upload_is_signed_against_its_own_store(org_row_only, monkeypatch):
    seen = {}

    def _presign(org_id, filename, content_type, config=None):
        seen["bucket"] = config.bucket
        return {"url": "u", "fields": {}, "file_key": "k", "expires_in": 1}

    monkeypatch.setattr(s3_service, "generate_upload_presigned_post", _presign)
    storage_service.generate_upload_presigned_post(ORG, "probe.txt", "text/plain")
    assert seen == {"bucket": "org-bucket"}


@pytest.mark.parametrize(
    "name, call",
    [
        (
            "generate_download_url",
            lambda: storage_service.generate_download_url(ORG, "k", "f.txt"),
        ),
        ("tag_evidence_object", lambda: storage_service.tag_evidence_object("k", ORG)),
        ("move_to_quarantine", lambda: storage_service.move_to_quarantine("k", ORG)),
        (
            "write_inbox_payload",
            lambda: storage_service.write_inbox_payload("k", b"x", ORG),
        ),
        (
            "put_bytes",
            lambda: storage_service.put_bytes("k", b"x", "text/plain", ORG),
        ),
        (
            "download_blob_stream",
            lambda: storage_service.download_blob_stream("k", org_id=ORG),
        ),
        (
            "check_object_exists",
            lambda: storage_service.check_object_exists("k", org_id=ORG),
        ),
    ],
)
def test_every_organisation_scoped_operation_reaches_the_driver(
    org_row_only, monkeypatch, name, call
):
    seen = {}

    def _driver(*args, config=None, **kwargs):
        seen["bucket"] = config.bucket
        return True

    monkeypatch.setattr(s3_service, name, _driver)
    call()
    assert seen == {"bucket": "org-bucket"}, name


def test_is_configured_answers_for_the_scope_it_is_asked_about(org_row_only):
    assert storage_service.is_configured(ORG) is True
    assert storage_service.is_configured() is False
    assert storage_service.is_configured(OTHER_ORG) is False


def test_an_organisation_without_a_store_is_still_refused(org_row_only):
    with pytest.raises(StorageNotConfigured):
        storage_service.generate_upload_presigned_post(OTHER_ORG, "p.txt", "text/plain")


def test_the_two_refusals_are_logged_differently(org_row_only, caplog):
    with caplog.at_level("WARNING", logger="services.storage_service"):
        storage_service.is_configured(OTHER_ORG)
        storage_service.is_configured()
    org_line, platform_line = [r.getMessage() for r in caplog.records]
    assert OTHER_ORG in org_line
    assert "Settings, Evidence storage" in org_line
    assert "No platform evidence store" in platform_line
    assert "EVIDENCE_BUCKET" in platform_line


# ---------------------------------------------------------------------------
# B. The platform scope on a single-organisation install
# ---------------------------------------------------------------------------


def test_multi_tenant_platform_scope_never_borrows_a_tenant_store(org_row_only):
    with pytest.raises(StorageNotConfigured):
        storage_service.put_bytes(
            "_catalog-upgrade/r/workbook.xlsx",
            b"x",
            "application/octet-stream",
            storage_service.PLATFORM_ORG_TAG,
        )


def test_single_tenant_platform_scope_uses_the_sole_organisation_store(
    org_row_only, monkeypatch
):
    monkeypatch.setenv("OSS_SINGLE_TENANT", "1")
    written, read = {}, {}

    def _put(key, body, content_type, org_id, config=None):
        written.update(bucket=config.bucket, key=key, tag=org_id)

    def _get(key, config=None):
        read.update(bucket=config.bucket, key=key)
        return iter([b"x"])

    monkeypatch.setattr(s3_service, "put_bytes", _put)
    monkeypatch.setattr(s3_service, "download_blob_stream", _get)

    key = "_catalog-upgrade/r/workbook.xlsx"
    storage_service.put_bytes(
        key, b"x", "application/octet-stream", storage_service.PLATFORM_ORG_TAG
    )
    storage_service.download_blob_stream(key)

    # Written and read back in the same place, which is the whole hand-off.
    assert written == {"bucket": "org-bucket", "key": key, "tag": "platform"}
    assert read == {"bucket": "org-bucket", "key": key}
    assert storage_service.evidence_storage_health() == {
        "status": "ok",
        "source": "organisation",
        "provider": "aws_s3",
    }


def test_single_tenant_fallback_needs_exactly_one_organisation_row(
    org_row_only, monkeypatch
):
    monkeypatch.setenv("OSS_SINGLE_TENANT", "1")
    org_row_only.append(_row(organization_id=OTHER_ORG, bucket="other-bucket"))
    storage_service.invalidate()
    assert storage_config.resolve_platform().is_configured is False


def test_the_environment_store_still_wins_over_the_fallback(org_row_only, monkeypatch):
    monkeypatch.setenv("OSS_SINGLE_TENANT", "1")
    monkeypatch.setenv("EVIDENCE_BUCKET", "env-bucket")
    storage_service.invalidate()
    assert storage_config.resolve_platform().bucket == "env-bucket"


# ---------------------------------------------------------------------------
# The catalogue upgrade upload says what is missing
# ---------------------------------------------------------------------------


def test_the_platform_refusal_is_a_409_that_names_the_platform_store():
    from api.storage_gate import platform_storage_not_configured

    exc = platform_storage_not_configured()
    assert exc.status_code == 409
    assert exc.detail["error"] == "platform_storage_not_configured"
    assert "platform store" in exc.detail["message"]
    assert "catalog-importer" in exc.detail["message"]
