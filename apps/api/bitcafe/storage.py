# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Every object Plane writes to S3 lives under PLANE_S3_PREFIX (bitcafe: `plane/` in the artifact store's bucket).

Names in Plane's database stay as Plane writes them; the prefix is added on the way to S3, by S3Storage (rebound
to the subclass below at the end of plane/settings/storage.py) and by the export task. The IAM policy for Plane's
key allows only <bucket>/<prefix>*, so a path that missed the prefix fails instead of writing outside it.
"""

import os
import re

from django.core.exceptions import ImproperlyConfigured

PREFIX = re.compile(r"((?!\.{1,2}/)[A-Za-z0-9._-]+/)+")  # folder names, no . or .. part


def prefix():
    value = os.environ.get("PLANE_S3_PREFIX", "")
    if value and not PREFIX.fullmatch(value):
        raise ImproperlyConfigured("PLANE_S3_PREFIX is folder names ending in /, e.g. plane/")
    return value


def prefixed(base):
    """base itself without PLANE_S3_PREFIX, else a subclass that puts every key under it."""
    p = prefix()
    if not p:
        return base

    class PrefixedS3Storage(base):
        def __init__(self, request=None):
            super().__init__(request)
            self.location = p.rstrip("/")  # FileField reads and writes, through django-storages

        def generate_presigned_post(self, object_name, file_type, file_size, expiration=None):
            return super().generate_presigned_post(p + object_name, file_type, file_size, expiration)

        def generate_presigned_url(self, object_name, *args, **kwargs):
            return super().generate_presigned_url(p + str(object_name), *args, **kwargs)

        def get_object_metadata(self, object_name):
            return super().get_object_metadata(p + str(object_name))

        def copy_object(self, object_name, new_object_name):  # callers pass a FieldFile as the source
            return super().copy_object(p + str(object_name), p + str(new_object_name))

        def upload_file(self, file_obj, object_name, *args, **kwargs):
            return super().upload_file(file_obj, p + object_name, *args, **kwargs)

        def delete_files(self, object_names):
            return super().delete_files([p + str(name) for name in object_names])

    return PrefixedS3Storage
