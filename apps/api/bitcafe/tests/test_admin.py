# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe_admin: the workspace, a project per hub2 space, and agents with their own API key; each safe to rerun."""

import errno
import io
import os
import threading

import pytest
from django.core.cache import cache
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection, transaction
from rest_framework.test import APIClient

from bitcafe.sso import person
from plane.db.models import Profile, Project, ProjectMember, State, User, Workspace, WorkspaceMember
from plane.db.models.api import APIToken
from plane.license.models import Instance, InstanceAdmin


def admin(*args):
    out, err = io.StringIO(), io.StringIO()
    call_command("bitcafe_admin", *args, stdout=out, stderr=err)
    return out.getvalue(), err.getvalue()


@pytest.mark.django_db
def test_setup_is_idempotent_and_the_key_is_the_only_stdout(settings):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    cache.clear()
    for _ in range(2):
        assert admin("workspace", "bitcafe", "Bitcafe", "Owner@Bitcafe.Example")[0] == ""
        assert admin("project", "bitcafe", "wb", "Whiteboard")[0] == ""
        assert admin("agent", "bitcafe", "wb-bitcafe", "--project", "WB")[0] == ""
    owner = User.objects.get(email="owner@bitcafe.example")
    inst_resp = APIClient().get("/api/instances/")
    assert inst_resp.status_code == 200
    inst_data = inst_resp.json()["instance"]
    assert inst_data["is_setup_done"] is True
    assert inst_data["is_signup_screen_visited"] is True
    assert inst_data["is_telemetry_enabled"] is False
    assert inst_data["is_support_required"] is False
    assert inst_data["instance_name"] == "Bitcafe"
    inst = Instance.objects.get()
    ia = InstanceAdmin.objects.get(instance=inst, user=owner)
    assert ia.role == 20 and ia.is_verified is True and InstanceAdmin.objects.count() == 1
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
    assert APIToken.objects.get(token=key).is_active  # the old key works until the new one is in place
    APIToken.objects.filter(token=key).update(label="renamed in Plane")  # a label never hides a key
    with pytest.raises(CommandError):
        admin("agent", "bitcafe", "wb-bitcafe", "--token")
    admin("agent", "bitcafe", "wb-bitcafe", "--retire-old")
    assert not APIToken.objects.get(token=key).is_active and APIToken.objects.get(token=new.strip()).is_active

    client = APIClient()
    client.credentials(HTTP_X_API_KEY=new.strip())
    assert client.get(f"/api/v1/workspaces/bitcafe/projects/{project.id}/pages/").status_code == 200
    client.credentials(HTTP_X_API_KEY=key)
    assert client.get(f"/api/v1/workspaces/bitcafe/projects/{project.id}/pages/").status_code in (401, 403)


@pytest.mark.django_db
def test_a_key_written_only_in_part_is_not_kept(tmp_path, monkeypatch):
    from bitcafe.management.commands import bitcafe_admin

    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    real, calls = os.write, []

    def short(fd, data):  # the first write takes 10 bytes, the next fails (a full disk or a size limit)
        calls.append(len(data))
        if len(calls) > 1:
            raise OSError(errno.EFBIG, "File too large")
        return real(fd, data[:10])

    monkeypatch.setattr(bitcafe_admin.os, "write", short)
    with open(tmp_path / "key", "w") as out, pytest.raises(OSError):
        call_command("bitcafe_admin", "agent", "bitcafe", "a", "--token", stdout=out, stderr=io.StringIO())
    assert not APIToken.objects.exists() and not User.objects.filter(email="a@agents.bitcafe.invalid").exists()
    monkeypatch.setattr(bitcafe_admin.os, "write", real)
    with open(tmp_path / "key2", "w") as out:
        call_command("bitcafe_admin", "agent", "bitcafe", "a", "--token", stdout=out, stderr=io.StringIO())
    assert APIToken.objects.get().token == (tmp_path / "key2").read_text().strip()


@pytest.mark.django_db
def test_retire_old_only_ends_keys(settings):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    admin("agent", "bitcafe", "a", "--token")
    admin("agent", "bitcafe", "a", "--token", "--rotate")
    WorkspaceMember.objects.filter(member__email="a@agents.bitcafe.invalid").update(is_active=False)
    admin("agent", "bitcafe", "a", "--retire-old")
    assert not WorkspaceMember.objects.get(member__email="a@agents.bitcafe.invalid").is_active
    assert APIToken.objects.filter(is_active=True).count() == 1
    for bad in (("agent", "bitcafe", "nobody", "--retire-old"), ("agent", "bitcafe", "a", "--retire-old", "--token")):
        with pytest.raises(CommandError):
            admin(*bad)
    assert not User.objects.filter(email="nobody@agents.bitcafe.invalid").exists()


@pytest.mark.django_db
def test_the_first_owner_lands_in_the_workspace(monkeypatch):
    monkeypatch.setenv("BITCAFE_WORKSPACE_SLUG", "bitcafe")
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    profile = Profile.objects.get(user__email="owner@bitcafe.example")
    assert profile.is_onboarded and profile.last_workspace_id == Workspace.objects.get(slug="bitcafe").id


@pytest.mark.django_db
def test_workspace_marks_existing_instance_setup_done_and_clears_cached_get(
    settings, monkeypatch, django_capture_on_commit_callbacks
):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    cache.clear()
    monkeypatch.delenv("PLANE_ALLOW_UPDATES", raising=False)
    monkeypatch.delenv("PLANE_ALLOW_TELEMETRY", raising=False)
    call_command("register_instance", "machine-sig", stdout=io.StringIO())
    existing = Instance.objects.get()
    before = APIClient().get("/api/instances/").json()["instance"]
    assert before["is_setup_done"] is False and before["is_telemetry_enabled"] is True

    with django_capture_on_commit_callbacks(execute=True):
        assert admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")[0] == ""
    after = APIClient().get("/api/instances/").json()["instance"]
    assert after["id"] == str(existing.id)
    assert after["is_setup_done"] is True
    assert after["is_signup_screen_visited"] is True
    assert after["is_telemetry_enabled"] is False
    assert after["is_support_required"] is False
    assert after["instance_name"] == "Bitcafe"

    owner = User.objects.get(email="owner@bitcafe.example")
    ia = InstanceAdmin.objects.get(instance=existing, user=owner)
    assert ia.role == 20 and ia.is_verified is True

    # Soft-deleted or unverified InstanceAdmin rows recover cleanly on rerun without IntegrityError.
    InstanceAdmin.objects.filter(pk=ia.pk).update(is_verified=False)
    InstanceAdmin.objects.filter(pk=ia.pk).delete()
    assert not InstanceAdmin.objects.filter(user=owner).exists()
    with django_capture_on_commit_callbacks(execute=True):
        assert admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")[0] == ""
    ia = InstanceAdmin.objects.get(instance=existing, user=owner)
    assert ia.role == 20 and ia.is_verified is True and Instance.objects.count() == 1


class Broken(io.StringIO):
    def flush(self):
        raise OSError("no space left on device")


@pytest.mark.django_db
def test_a_key_that_cannot_be_written_is_not_kept():
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    with pytest.raises(OSError):
        call_command("bitcafe_admin", "agent", "bitcafe", "a", "--token", stdout=Broken(), stderr=io.StringIO())
    assert not APIToken.objects.exists() and not User.objects.filter(email="a@agents.bitcafe.invalid").exists()


@pytest.mark.django_db
def test_agents_never_sign_in_through_the_gate_and_people_are_never_made_agents(settings, monkeypatch):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    settings.WEB_URL = "https://plane.bitcafe.example"
    monkeypatch.setenv("BITCAFE_GATE_SECRET", "s" * 32)
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    admin("agent", "bitcafe", "a")
    gate = {"HTTP_X_BITCAFE_GATE": "s" * 32, "HTTP_REMOTE_EMAIL": "a@agents.bitcafe.invalid"}
    assert APIClient().get("/api/users/me/", **gate).status_code == 403
    with pytest.raises(CommandError):
        admin("workspace", "other", "Other", "b@agents.bitcafe.invalid")
    # an account with a password (a person, or one the gate made) is never turned into an agent
    person = User.objects.create(email="p@agents.bitcafe.invalid", username="p")
    person.set_password("x" * 20)
    person.save()
    with pytest.raises(CommandError):
        admin("agent", "bitcafe", "p", "--token")
    assert not APIToken.objects.filter(user=person).exists()


@pytest.mark.django_db(transaction=True)
def test_two_key_requests_for_one_agent_never_both_succeed():
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    admin("agent", "bitcafe", "a")
    agent = User.objects.get(email="a@agents.bitcafe.invalid")
    result = []

    def second():
        try:
            admin("agent", "bitcafe", "a", "--token")
            result.append("issued")
        except CommandError:
            result.append("refused")
        finally:
            connection.close()

    with transaction.atomic():  # the first request holds the agent's row while the second one starts
        admin("agent", "bitcafe", "a", "--token")
        t = threading.Thread(target=second)
        t.start()
        t.join(1)
        assert t.is_alive()  # waiting on the lock, not racing past the key check
    t.join(10)
    assert result == ["refused"] and APIToken.objects.filter(user=agent, is_active=True).count() == 1


@pytest.mark.django_db
def test_a_rerun_never_hands_a_workspace_to_someone_else_and_deactivated_agents_get_no_key(settings, monkeypatch):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    settings.WEB_URL = "https://plane.bitcafe.example"
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    with pytest.raises(CommandError):
        admin("workspace", "bitcafe", "Other", "other@bitcafe.example")
    assert not User.objects.filter(email="other@bitcafe.example").exists()
    assert Instance.objects.get().instance_name == "Bitcafe"
    assert InstanceAdmin.objects.count() == 1
    admin("agent", "bitcafe", "a")
    User.objects.filter(email="a@agents.bitcafe.invalid").update(is_active=False)
    with pytest.raises(CommandError):
        admin("agent", "bitcafe", "a", "--token")
    assert not APIToken.objects.exists()
    # a gate visit for an agent address never makes the account, so provisioning it later still works
    monkeypatch.setenv("BITCAFE_GATE_SECRET", "s" * 32)
    gate = {"HTTP_X_BITCAFE_GATE": "s" * 32, "HTTP_REMOTE_EMAIL": "b@agents.bitcafe.invalid"}
    assert APIClient().get("/api/users/me/", **gate).status_code == 403
    assert not User.objects.filter(email="b@agents.bitcafe.invalid").exists()
    assert admin("agent", "bitcafe", "b", "--token")[0].strip()
    assert person("Mixed@AGENTS.bitcafe.invalid") is None
    assert not User.objects.filter(email="mixed@agents.bitcafe.invalid").exists()


@pytest.mark.django_db
def test_refusals():
    with pytest.raises(CommandError):
        admin("project", "nope", "WB", "x")
    admin("workspace", "bitcafe", "Bitcafe", "owner@bitcafe.example")
    for bad in (
        ("workspace", "bad/slug", "x", "owner@bitcafe.example"),
        ("workspace", "god-mode", "x", "owner@bitcafe.example"),
        ("workspace", "other", "x", "bad-email"),
        ("project", "bitcafe", "1X", "x"),
        ("agent", "bitcafe", "Bad Login"),
        ("agent", "bitcafe", "a", "--project", "ZZ"),
    ):
        with pytest.raises(CommandError):
            admin(*bad)
