# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Single sign-in through the gate (bitcafe/sso.py), driven through Django's whole middleware chain."""

from importlib import import_module

import pytest
from django.conf import settings as django_settings
from django.test import Client

from plane.db.models import Profile, User, Workspace, WorkspaceMember

SECRET = "test-gate-secret-0123456789"
ME = "/api/users/me/"


def gate(email="person@bitcafe.example", name="Ada Person", secret=SECRET):
    headers = {"HTTP_X_BITCAFE_GATE": secret, "HTTP_REMOTE_NAME": name}
    if email is not None:
        headers["HTTP_REMOTE_EMAIL"] = email
    return headers


@pytest.fixture
def env(db, settings, monkeypatch):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    settings.WEB_URL = "https://plane.bitcafe.example"
    monkeypatch.setenv("BITCAFE_GATE_SECRET", SECRET)
    owner = User.objects.create(email="owner@bitcafe.example", username="owner")
    workspace = Workspace.objects.create(name="Bitcafe", slug="bitcafe", owner=owner)
    monkeypatch.setenv("BITCAFE_WORKSPACE_SLUG", workspace.slug)
    return workspace


def me(client, **headers):
    r = client.get(ME, **headers)
    return r.status_code, (r.json().get("email") if r.status_code == 200 else None)


@pytest.mark.django_db
def test_first_visit_creates_the_person_as_a_workspace_member(env):
    c = Client()
    assert me(c, **gate()) == (200, "person@bitcafe.example")
    user = User.objects.get(email="person@bitcafe.example")
    assert (user.first_name, user.last_name, user.is_password_autoset) == ("Ada", "Person", True)
    assert WorkspaceMember.objects.get(workspace=env, member=user).role == 15
    profile = Profile.objects.get(user=user)
    assert profile.is_onboarded and profile.last_workspace_id == env.id
    # the session cookie now signs them in; a second gate visit neither re-creates nor duplicates
    assert me(c) == (200, "person@bitcafe.example")
    assert me(Client(), **gate(email="  Person@Bitcafe.Example ")) == (200, "person@bitcafe.example")
    assert User.objects.filter(email="person@bitcafe.example").count() == 1


@pytest.mark.django_db
def test_nothing_signs_in_without_the_gate_secret(env, monkeypatch):
    assert me(Client(), **gate(secret="forged"))[0] == 401
    assert me(Client(), **gate(secret=""))[0] == 401
    monkeypatch.delenv("BITCAFE_GATE_SECRET")
    assert me(Client(), **gate(secret=""))[0] == 401
    assert me(Client(), **gate())[0] == 401
    assert not User.objects.filter(email="person@bitcafe.example").exists()


@pytest.mark.django_db
def test_a_session_for_someone_else_is_replaced_on_get_and_ended_on_post(env):
    c = Client()
    assert me(c, **gate(email="a@bitcafe.example"))[1] == "a@bitcafe.example"
    assert me(c, **gate(email="b@bitcafe.example"))[1] == "b@bitcafe.example"
    # a POST never signs in: the B session ends and the request goes on signed out
    r = c.post("/api/users/me/onboard/", {}, content_type="application/json", **gate(email="a@bitcafe.example"))
    assert r.status_code in (401, 403)
    assert me(c)[0] == 401


@pytest.mark.django_db
def test_refused_people(env):
    assert me(Client(), **gate(email=None))[0] == 403
    assert me(Client(), **gate(email="not-an-email"))[0] == 403
    User.objects.create(email="bot@bitcafe.example", username="bot", is_bot=True)
    assert me(Client(), **gate(email="bot@bitcafe.example"))[0] == 403
    c = Client()
    assert me(c, **gate(email="gone@bitcafe.example"))[0] == 200
    key = c.session.session_key
    User.objects.filter(email="gone@bitcafe.example").update(is_active=False)
    assert me(c, **gate(email="gone@bitcafe.example"))[0] == 403
    # the deactivated account's session is gone, not only refused
    assert not import_module(django_settings.SESSION_ENGINE).SessionStore().exists(key)
    assert me(Client(), **gate(email="x" * 250 + "@bitcafe.example"))[0] == 403


@pytest.mark.django_db
def test_an_account_turned_bot_loses_its_session_and_is_refused_on_every_method(env):
    c = Client()
    assert me(c, **gate(email="turned@bitcafe.example"))[0] == 200
    User.objects.filter(email="turned@bitcafe.example").update(is_bot=True)
    assert me(c, **gate(email="turned@bitcafe.example"))[0] == 403
    assert me(c)[0] == 401
    r = c.post("/api/users/me/onboard/", {}, content_type="application/json", **gate(email="turned@bitcafe.example"))
    assert r.status_code == 403


@pytest.mark.django_db
def test_no_workspace_means_plane_onboarding(env, monkeypatch):
    monkeypatch.setenv("BITCAFE_WORKSPACE_SLUG", "")
    assert me(Client(), **gate(email="solo@bitcafe.example"))[0] == 200
    user = User.objects.get(email="solo@bitcafe.example")
    assert not WorkspaceMember.objects.filter(member=user).exists()
    assert not Profile.objects.get(user=user).is_onboarded
