# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""PLANE_S3_PREFIX: every key S3Storage sends to S3 is under it; without it S3Storage is Plane's own."""

from unittest.mock import MagicMock

import pytest
from django.core.exceptions import ImproperlyConfigured
from django.db.models.fields.files import FieldFile, FileField

from bitcafe import storage as bitcafe_storage
from plane.settings import storage


def plane_s3():
    """Plane's own class, even if pytest started with PLANE_S3_PREFIX set (the module then holds the subclass)."""
    cls = storage.S3Storage
    while cls.__name__ == "PrefixedS3Storage":
        cls = cls.__bases__[0]
    return cls


@pytest.fixture
def s3(monkeypatch):
    monkeypatch.setenv("PLANE_S3_PREFIX", "plane/")
    monkeypatch.setenv("AWS_S3_BUCKET_NAME", "bucket")
    monkeypatch.setenv("AWS_REGION", "ap-south-1")
    s = bitcafe_storage.prefixed(plane_s3())()
    s.s3_client = s.presign_client = MagicMock()
    s.s3_client.generate_presigned_post.return_value = {"url": "u", "fields": {}}
    s.s3_client.head_object.return_value = {
        "ContentLength": 1,
        "ContentType": "x",
        "LastModified": None,
        "Metadata": {},
    }
    return s


@pytest.mark.unit
def test_every_key_is_under_the_prefix(s3):
    c = s3.s3_client
    s3.generate_presigned_post("ws/a.png", "image/png", 10)
    post = c.generate_presigned_post.call_args.kwargs
    assert post["Key"] == "plane/ws/a.png" and post["Fields"]["key"] == "plane/ws/a.png"
    assert {"key": "plane/ws/a.png"} in post["Conditions"]
    s3.generate_presigned_url("ws/a.png")
    assert c.generate_presigned_url.call_args.kwargs["Params"]["Key"] == "plane/ws/a.png"
    s3.get_object_metadata("ws/a.png")
    assert c.head_object.call_args.kwargs["Key"] == "plane/ws/a.png"
    s3.copy_object(FieldFile(None, FileField(), "ws/a.png"), "ws/b.png")  # as the asset copy callers pass it
    copy = c.copy_object.call_args.kwargs
    assert (copy["CopySource"]["Key"], copy["Key"]) == ("plane/ws/a.png", "plane/ws/b.png")
    s3.upload_file(b"x", "ws/c.png")
    assert c.upload_fileobj.call_args.args[2] == "plane/ws/c.png"
    s3.delete_files(["ws/a.png", "ws/b.png"])
    assert c.delete_objects.call_args.kwargs["Delete"]["Objects"] == [
        {"Key": "plane/ws/a.png"},
        {"Key": "plane/ws/b.png"},
    ]
    assert s3._normalize_name("ws/d.png") == "plane/ws/d.png"  # FileField reads and writes


@pytest.mark.unit
def test_no_prefix_is_plane_unchanged_and_a_bad_one_is_refused(monkeypatch):
    monkeypatch.delenv("PLANE_S3_PREFIX", raising=False)
    assert bitcafe_storage.prefixed(plane_s3()) is plane_s3()
    for bad in ("plane", "/plane/", "../plane/", "a b/"):
        monkeypatch.setenv("PLANE_S3_PREFIX", bad)
        with pytest.raises(ImproperlyConfigured):
            bitcafe_storage.prefixed(plane_s3())
