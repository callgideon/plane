# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
from celery.signals import before_task_publish
from django.apps import AppConfig


class BitcafeConfig(AppConfig):
    name = "bitcafe"
    default_auto_field = "django.db.models.BigAutoField"

    def ready(self):
        from bitcafe.changes import touched
        from plane.db.models import Page

        before_task_publish.connect(touched)

        # Upstream renamed Page.description to description_json, but its version task still reads the old name and
        # fails on every save (makeplane/plane issue 10150): without this no page ever gets a version.
        if not hasattr(Page, "description"):
            Page.description = property(lambda page: page.description_json)
