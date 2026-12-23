# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe_admin: the workspace, a project per hub2 space, and agents with their own API key; each safe to rerun."""

import io

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from rest_framework.test import APIClient

from plane.db.models import Project, ProjectMember, State, User, WorkspaceMember
from plane.db.models.api import APIToken


def admin(*args):
    out, err = io.StringIO(), io.StringIO()
    call_command("bitcafe_admin", *args, stdout=out, stderr=err)
    return out.getvalue(), err.getvalue()


@pytest.mark.django_db
def test_setup_is_idempotent_and_the_key_is_the_only_stdout(settings):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    for _ in range(2):
        assert admin("workspace", "bitcafe", "Bitcafe", "Owner@Bitcafe.Example")[0] == ""
        assert admin("project", "bitcafe", "wb", "Whiteboard")[0] == ""
        assert admin("agent", "bitcafe", "wb-bitcafe", "--project", "WB")[0] == ""
    owner = User.objects.get(email="owner@bitcafe.example")
    project = Project.objects.get(identifier="WB")
    assert State.objects.filter(project=project).count() > 0
    assert ProjectMember.objects.get(project=project, member=owner).role == 20
    agent = User.objects.get(email="wb-bitcafe@agents.bitcafe.invalid")
    assert not agent.is_bot and not agent.has_usable_password()
    assert ProjectMember.objects.get(project=project, member=agent).role == 15
    assert WorkspaceMember.objects.filter(member=agent).count() == 1

    key, _ = admin("agent", "bitcafe", "wb-bitcafe", "--token")
    key = key.strip()
    assert APIToken.objects.get(token=key).user == agent and "\n" not in key
    with pytest.raises(CommandError):
        admin("agent", "bitcafe", "wb-bitcafe", "--token")  # one key unless --rotate
    new, _ = admin("agent", "bitcafe", "wb-bitcafe", "--token", "--rotate")
    assert not APIToken.objects.get(token=key).is_active and APIToken.objects.get(token=new.strip()).is_active

    client = APIClient()
    client.credentials(HTTP_X_API_KEY=new.strip())
    assert client.get(f"/api/v1/workspaces/bitcafe/projects/{project.id}/pages/").status_code == 200
    client.credentials(HTTP_X_API_KEY=key)
    assert client.get(f"/api/v1/workspaces/bitcafe/projects/{project.id}/pages/").status_code in (401, 403)


@pytest.mark.django_db
def test_refusals():
    with pytest.raises(CommandError):
        admin("project", "nope", "WB", "x")
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    for bad in (
        ("project", "bitcafe", "1X", "x"),
        ("agent", "bitcafe", "Bad Login"),
        ("agent", "bitcafe", "a", "--project", "ZZ"),
    ):
        with pytest.raises(CommandError):
            admin(*bad)
