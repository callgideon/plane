# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Plane's own page history (bitcafe/apps.py repairs it)."""

import json

import pytest

from plane.bgtasks.page_version_task import track_page_version
from plane.db.models import Page, PageVersion, User, Workspace


@pytest.mark.django_db
def test_each_save_of_another_writer_becomes_a_version():
    ana, ben = (User.objects.create(email=f"{n}@bitcafe.example", username=n) for n in ("ana", "ben"))
    ws = Workspace.objects.create(name="w", slug="w", owner=ana)
    page = Page.objects.create(name="Plan", workspace=ws, owned_by=ana, description_html="<p>one</p>")

    def save(html, by):
        was = json.dumps({"description_html": page.description_html})
        page.description_html, page.description_json = html, {"text": html}
        page.save()
        track_page_version(str(page.id), was, str(by.id))

    save("<p>two</p>", ana)
    save("<p>three</p>", ana)  # the same writer within ten minutes: Plane keeps one version
    save("<p>four</p>", ben)
    save("<p>four</p>", ana)  # nothing new
    kept = PageVersion.objects.filter(page=page).order_by("last_saved_at")
    assert [(v.description_html, v.description_json, v.owned_by) for v in kept] == [
        ("<p>three</p>", {"text": "<p>three</p>"}, ana),
        ("<p>four</p>", {"text": "<p>four</p>"}, ben),
    ]
