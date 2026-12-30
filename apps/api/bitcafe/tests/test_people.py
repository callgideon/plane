# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""The workspace's list of people (bitcafe/sso.py, BITCAFE_PEOPLE_FILE): who gets in, as what, and what they see."""

import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from django.conf import settings
from django.db import DatabaseError, connection
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from bitcafe import sso
from bitcafe.tests.test_sso import ME, env, gate, me  # noqa: F401  env is a fixture
from plane.db.models import (
    Issue,
    IssueComment,
    Notification,
    Page,
    Profile,
    Project,
    ProjectMember,
    ProjectPage,
    State,
    User,
    WorkspaceMember,
)
from plane.db.models.api import APIToken

OWN = {"email": "own@bitcafe.example", "name": "own", "role": "admin"}
ANA = {"email": "ana@bitcafe.example", "name": "ana", "role": "member"}
VIC = {"email": "vic@bitcafe.example", "name": "vic", "role": "viewer"}


@pytest.fixture
def listed(env, monkeypatch, tmp_path):  # noqa: F811
    """put(...) writes the list; the workspace has an open, a secret and an archived project."""
    path = tmp_path / "people.json"
    monkeypatch.setenv("BITCAFE_PEOPLE_FILE", str(path))
    monkeypatch.setenv("BITCAFE_PEOPLE_WORKSPACE", "ours")

    def put(*people, text=None):
        new = tmp_path / "new"
        new.write_text(json.dumps({"workspace": "ours", "people": people}) if text is None else text)
        new.replace(path)

    put.path, put.workspace = path, env
    monkeypatch.setattr(sso, "_people", dict.fromkeys(sso._people))  # as a new process
    for key, more in (("OPEN", {}), ("SECR", {"network": 0}), ("OLD", {"archived_at": "2026-01-01T00:00Z"})):
        Project.objects.create(workspace=env, name=key, identifier=key, **{"network": 2, **more})
    put(OWN, ANA, VIC)
    return put


def role(email):
    return WorkspaceMember.objects.filter(member__email=email, is_active=True).values_list("role", flat=True).first()


def projects(email):
    rows = ProjectMember.objects.filter(member__email=email, is_active=True)
    return dict(rows.values_list("project__identifier", "role"))


@pytest.mark.django_db
def test_each_role_lands_right_and_nobody_else_gets_in(listed):
    for p, want in ((OWN, 20), (ANA, 15), (VIC, 5)):
        assert me(Client(), **gate(email=p["email"])) == (200, p["email"])
        assert (role(p["email"]), projects(p["email"])) == (want, {"OPEN": want})
    c = Client()
    assert me(c, **gate(email="else@bitcafe.example"))[0] == 403
    assert not User.objects.filter(email="else@bitcafe.example").exists()
    assert me(Client(), **gate(email=" ANA@Bitcafe.Example "))[0] == 200  # as the edge may write it


@pytest.mark.django_db
def test_a_viewer_reads_the_work_of_others_and_changes_nothing(listed, monkeypatch):
    monkeypatch.setattr("celery.app.task.Task.delay", lambda *a, **kw: None)  # no broker here
    project = Project.objects.get(identifier="OPEN")
    state = State.objects.create(name="Todo", color="#000", project=project, group="unstarted", default=True)
    issue = Issue.objects.create(name="Someone's work", project=project, workspace=listed.workspace, state=state)
    url = f"/api/workspaces/{listed.workspace.slug}/projects/{project.id}/issues/{issue.id}/"
    got = {}
    for p in (ANA, VIC):
        c = Client()
        assert me(c, **gate(email=p["email"]))[0] == 200
        read = c.get(url, **gate(email=p["email"]))
        write = c.patch(url, {"name": f"by {p['name']}"}, content_type="application/json", **gate(email=p["email"]))
        got[p["name"]] = (read.status_code, write.status_code)
    assert got == {"ana": (200, 204), "vic": (200, 403)}, got
    issue.refresh_from_db()
    assert issue.name == "by ana"
    # what Plane lets a guest write, a viewer may not, except their own settings
    base, ws = url.rsplit("issues/", 1)[0], f"/api/workspaces/{listed.workspace.slug}"
    tries = [
        ("post", url + "comments/", {"comment_html": "<p>hi</p>"}),
        ("post", url + "reactions/", {"reaction": "1"}),
        ("post", base + "issues/", {"name": "new"}),
        ("delete", url, {}),
        ("post", f"{ME}workspaces/{listed.workspace.slug}/projects/invitations/", {"project_ids": []}),
        ("post", ws + "/projects/", {"name": "p", "identifier": "P"}),
        ("post", f"{ws}/projects/x/issues/?next=/api/users/me/", {}),
    ]
    vic = gate(email=VIC["email"])
    for method, path, body in tries:
        r = getattr(c, method)(path, body, content_type="application/json", **vic)
        assert r.status_code == 403 and "not change" in r.json()["error"], path
    assert not IssueComment.objects.exists() and Issue.objects.count() == 1
    a = Client()
    assert me(a, **gate(email=ANA["email"]))[0] == 200
    r = a.post(*tries[0][1:], content_type="application/json", **gate(email=ANA["email"]))
    assert r.status_code == 201, "a member comments"
    assert c.patch(ME, {"first_name": "Vic"}, content_type="application/json", **vic).status_code == 200
    note = Notification.objects.create(
        workspace=listed.workspace,
        receiver=User.objects.get(email=VIC["email"]),
        entity_name="x",
        title="t",
        sender="s",
        read_at="2026-01-01T00:00Z",
    )
    assert c.delete(f"{ws}/users/notifications/{note.id}/read/", **vic).status_code == 200
    note.refresh_from_db()
    assert note.read_at is None, "their own to mark unread"
    assert c.delete(ME, **vic).status_code == 403 and User.objects.get(email=VIC["email"]).is_active
    r = c.patch(base + "user-properties/", {"display_filters": {}}, content_type="application/json", **vic)
    assert r.status_code < 300, r.status_code


@pytest.mark.django_db
def test_a_change_works_on_the_next_request_in_an_open_session(listed):
    c = Client()
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    listed(OWN, {**ANA, "role": "viewer"})
    assert c.get("/api/users/me/settings/", **gate(email=ANA["email"])).status_code == 200  # any request, not only ME
    assert (role(ANA["email"]), projects(ANA["email"])) == (5, {"OPEN": 5})
    listed(OWN, {**ANA, "role": "admin"})
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    assert (role(ANA["email"]), projects(ANA["email"])) == (20, {"OPEN": 20})
    listed(OWN)  # taken off: refused at once, and the session is gone
    assert (
        c.post("/api/users/me/onboard/", {}, content_type="application/json", **gate(email=ANA["email"])).status_code
        == 403
    )
    assert me(c)[0] == 401
    listed(OWN, ANA)
    assert me(c, **gate(email=ANA["email"]))[0] == 200 and role(ANA["email"]) == 15


@pytest.mark.django_db
def test_a_secret_project_somebody_was_taken_out_of_stays_shut(listed):
    c, secret = Client(), Project.objects.get(identifier="SECR")
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    row = ProjectMember.objects.create(project=secret, member=User.objects.get(email=ANA["email"]), role=15)
    listed(OWN, {**ANA, "role": "viewer"})
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    assert projects(ANA["email"]) == {"OPEN": 5, "SECR": 5}, "one they are in follows their role"
    ProjectMember.objects.filter(pk=row.pk).update(is_active=False)
    for role_now, want in (("member", 15), ("viewer", 5), ("admin", 20)):
        listed(OWN, {**ANA, "role": role_now})
        assert me(c, **gate(email=ANA["email"]))[0] == 200
        assert projects(ANA["email"]) == {"OPEN": want}


@pytest.mark.django_db
def test_the_list_holds_for_the_live_editor_which_comes_without_the_gate(listed, monkeypatch):
    """It asks and saves with the session cookie alone. An agent's API key is no session and goes on."""
    monkeypatch.setattr("celery.app.task.Task.delay", lambda *a, **kw: None)  # no broker here
    c, project = Client(), Project.objects.get(identifier="OPEN")
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    ana = User.objects.get(email=ANA["email"])
    page = Page.objects.create(name="mine", owned_by=ana, workspace=listed.workspace)
    ProjectPage.objects.create(page=page, project=project, workspace=listed.workspace)
    ws = f"/api/workspaces/{listed.workspace.slug}"

    def live(action):
        r = c.get(f"{ws}/pages/{page.id}/live-access/?action={action}")
        return r.status_code, r.json().get("read_only") if r.status_code == 200 else None

    def save(name):
        body = {"name": name}
        r = c.patch(f"{ws}/projects/{project.id}/pages/{page.id}/", body, content_type="application/json")
        page.refresh_from_db()
        return r.status_code, page.name

    assert (live("view"), live("edit")) == ((200, False), (200, None)) and save("by a member") == (200, "by a member")
    listed(OWN, {**ANA, "role": "viewer"})  # no request through the gate in between
    assert (live("view"), live("edit")) == ((200, True), (403, None)) and save("by a viewer") == (403, "by a member")
    assert role(ANA["email"]) == 5
    assert me(c, **gate(email=ANA["email"]))[0] == 200 and live("view") == (200, True)
    assert c.get(f"{ws}/pages/{listed.workspace.id}/live-access/?action=view").status_code == 404, "no such page"
    listed(OWN)
    assert live("view")[0] == 403 and save("by nobody") == (403, "by a member") and me(c)[0] == 403
    assert me(Client())[0] == 401, "nobody signed in: Plane's own answer"
    agent = User.objects.create(email=f"x@{sso.AGENT_DOMAIN}", username="x")
    WorkspaceMember.objects.create(workspace=listed.workspace, member=agent, role=15)
    key = APIToken.objects.create(user=agent, workspace=listed.workspace, label="k", user_type=0)
    assert Client().get("/api/v1/users/me/", HTTP_X_API_KEY=key.token).status_code == 200
    # the session we give an agent for the live editor is no person's either; through the gate it stays shut
    ProjectMember.objects.create(workspace=listed.workspace, project=project, member=agent, role=15)
    c = Client()
    c.cookies[settings.SESSION_COOKIE_NAME] = sso.agent_session(agent)
    assert (live("view"), live("edit")) == ((200, False), (200, None)) and save("by an agent") == (200, "by an agent")
    assert me(c, **gate(email=agent.email))[0] == 403 and live("view")[0] == 401, "and that signs it out"
    c.force_login(agent)
    assert me(c)[0] == 403, "only a session that we gave out"


def test_an_agents_session_is_for_the_live_editor_only_and_ends(listed, monkeypatch):
    agent = User.objects.create(email="bot1@agents.bitcafe.invalid", username="bot1")
    WorkspaceMember.objects.create(workspace=listed.workspace, member=agent, role=15)
    c = Client()

    def fresh():
        c.cookies[settings.SESSION_COOKIE_NAME] = sso.agent_session(agent)

    fresh()
    assert me(c)[0] == 200
    slug = listed.workspace.slug
    page = f"/api/workspaces/{slug}/projects/{uuid.uuid4()}/pages/{uuid.uuid4()}/"

    def shut(method, path):
        return b"for the live editor only" in getattr(c, method)(path).content

    for path in (page, f"{page}description/"):
        assert not shut("get", path) and not shut("patch", path), "there the page's own rules decide"
    for method, path in (
        ("post", "/api/users/api-tokens/"),
        ("get", "/api/users/api-tokens/"),
        ("patch", "/api/users/me/"),
        ("get", f"/api/workspaces/{slug}/members/"),
        ("delete", page),
        ("get", f"{page}versions/"),
        ("post", f"{page}description/"),
        ("patch", f"{page}versions/"),
        ("get", f"/api/workspaces/{slug}/workspace-members/me/"),
        ("get", "/api/users/me/x/api/users/me/"),
    ):
        assert shut(method, path), (method, path)
    assert me(c)[0] == 200, "and it is still there"
    monkeypatch.setattr(settings, "SESSION_SAVE_EVERY_REQUEST", True)
    began = timezone.now()
    for minutes, answer in ((4, 200), (4.9, 200), (5.1, 401)):  # being used does not make it last longer
        monkeypatch.setattr(timezone, "now", lambda m=minutes: began + timedelta(minutes=m))
        assert me(c)[0] == answer, minutes
    monkeypatch.undo()
    fresh()
    User.objects.filter(pk=agent.pk).update(email="now.a.person@bitcafe.example")
    assert me(c)[0] == 403


def test_an_old_session_does_not_get_past_the_list_when_its_account_becomes_a_bot(listed):
    c = Client()
    assert me(c, **gate(email=ANA["email"]))[0] == 200 and me(c)[0] == 200
    listed(OWN)
    User.objects.filter(email=ANA["email"]).update(is_bot=True)
    assert me(c)[0] == 403
    with pytest.raises(ValueError):
        sso.agent_session(User.objects.get(email=ANA["email"]))


def key_of(user, workspace):
    return APIToken.objects.create(user=user, workspace=workspace, label="k", user_type=0)


@pytest.mark.django_db
def test_a_new_list_is_applied_whole_also_to_people_who_do_not_come_by(listed, monkeypatch):
    people, keys = {}, {}
    for p in (OWN, ANA, VIC):
        assert me(Client(), **gate(email=p["email"]))[0] == 200
    for name in ("own", "ana", "vic"):
        people[name] = User.objects.get(email=f"{name}@bitcafe.example")
        keys[name] = key_of(people[name], listed.workspace)
    agent = User.objects.create(email=f"x@{sso.AGENT_DOMAIN}", username="x")
    bot = User.objects.create(email="bot@bitcafe.example", username="bot", is_bot=True)
    for u in (agent, bot):
        WorkspaceMember.objects.create(workspace=listed.workspace, member=u, role=15)
        keys[u.username] = key_of(u, listed.workspace)

    def ask(name):
        return Client().get("/api/v1/users/me/", HTTP_X_API_KEY=keys[name].token).status_code

    assert [ask(n) for n in ("own", "ana", "x")] == [200] * 3
    secret = ProjectMember.objects.create(project=Project.objects.get(identifier="SECR"), member=people["own"], role=20)
    # the owner leaves, ana reads, vic writes; nobody of them comes by: the first request is an agent's
    boss = {"email": "boss@bitcafe.example", "name": "boss", "role": "admin"}
    listed(boss, {**ANA, "role": "viewer"}, {**VIC, "role": "member"})
    assert ask("x") == 200
    assert [role(p["email"]) for p in (OWN, ANA, VIC)] == [None, 5, 15]
    assert [projects(p["email"]) for p in (OWN, ANA, VIC)] == [{}, {"OPEN": 5}, {"OPEN": 15}]
    # a key does what its owner may: nothing, read, write; an agent's as before
    issue = f"/api/v1/workspaces/{listed.workspace.slug}/projects/{Project.objects.get(identifier='OPEN').id}/issues/"
    monkeypatch.setattr("celery.app.task.Task.delay", lambda *a, **kw: None)  # no broker here

    def write(name):
        body = {"name": f"by {name}"}
        return Client().post(issue, body, content_type="application/json", HTTP_X_API_KEY=keys[name].token).status_code

    assert [ask(n) for n in ("own", "ana", "vic", "x")] == [403, 200, 200, 200]
    assert [write(n) for n in ("own", "ana", "vic")] == [403, 403, 201]
    assert WorkspaceMember.objects.filter(member__in=(agent, bot), role=15, is_active=True).count() == 2
    # a list that cannot be read does not let the one who left back in, with or without a key; agents go on
    listed.path.unlink()
    assert me(Client(), **gate(email=OWN["email"]))[0] == 403 and [ask("own"), ask("x")] == [403, 200]
    # and back on the list they are there again; a secret project stays shut
    listed(boss, OWN)
    assert me(Client(), **gate(email=OWN["email"]))[0] == 200 and projects(OWN["email"]) == {"OPEN": 20}
    secret.refresh_from_db()
    assert not secret.is_active


@pytest.mark.django_db(transaction=True)
def test_a_list_and_first_visits_at_the_same_time_do_not_block_each_other(listed):
    """Everybody gets in and ends up right. It did not bring back the rare deadlock settle's lock is there for."""
    for i in range(12):
        Project.objects.create(workspace=listed.workspace, name=f"P{i}", identifier=f"P{i}", network=2)
    crowd = [{"email": f"p{i}@bitcafe.example", "name": f"p{i}"} for i in range(24)]

    def visit(p):
        try:
            sso._people.update(applied=None)  # as another process would: the whole list again
            return me(Client(), **gate(email=p["email"]))[0]
        finally:
            connection.close()

    for turn in range(3):  # the first time everybody is new; then every role changes
        roles = {p["email"]: ("viewer", "member", "admin")[(i + turn) % 3] for i, p in enumerate(crowd)}
        Project.objects.update(guest_view_all_features=False)
        listed(OWN, *({**p, "role": roles[p["email"]]} for p in crowd))
        with ThreadPoolExecutor(24) as pool:
            assert set(pool.map(visit, crowd)) == {200}
        assert {p["email"]: role(p["email"]) for p in crowd} == {e: sso.ROLES[r] for e, r in roles.items()}


@pytest.mark.django_db
def test_a_list_that_could_not_be_applied_is_tried_again(listed, monkeypatch):
    assert me(Client(), **gate(email=ANA["email"]))[0] == 200
    listed(OWN)

    def broken():
        raise DatabaseError("gone")

    key = key_of(User.objects.get(email=ANA["email"]), listed.workspace).token
    with monkeypatch.context() as m:
        m.setattr(sso.transaction, "atomic", broken)
        assert me(Client(), **gate(email=ANA["email"]))[0] == 403 and role(ANA["email"]) == 15
        assert Client().get("/api/v1/users/me/", HTTP_X_API_KEY=key).status_code == 403, "it does not depend on it"
    assert me(Client())[0] == 401 and role(ANA["email"]) is None


@pytest.mark.django_db
def test_somebody_who_is_only_in_a_project_leaves_it_too(listed):
    user = User.objects.create(email="only@bitcafe.example", username="only")
    row = ProjectMember.objects.create(project=Project.objects.get(identifier="SECR"), member=user, role=15)
    assert me(Client())[0] == 401
    row.refresh_from_db()
    assert not row.is_active


@pytest.mark.django_db
def test_every_membership_that_ends_is_logged_with_its_role(listed, monkeypatch):
    assert me(Client(), **gate(email=ANA["email"]))[0] == 200
    ana, secret = User.objects.get(email=ANA["email"]), Project.objects.get(identifier="SECR")
    ProjectMember.objects.create(project=secret, member=ana, role=20)
    said = []
    monkeypatch.setattr(sso.log, "warning", lambda text, *a: said.append(text % a))
    listed(OWN)
    sso.apply_list()
    sso.apply_list()
    opened = Project.objects.get(identifier="OPEN")
    want = [
        f"user {ana.id}, workspace_id {listed.workspace.id}, role 15",
        f"user {ana.id}, project_id {opened.id}, role 15",
        f"user {ana.id}, project_id {secret.id}, role 20",
    ]
    assert sorted(line.split("ended: ")[1] for line in said) == sorted(want)


@pytest.mark.django_db
def test_a_list_that_became_old_while_it_waited_is_not_applied(listed, monkeypatch):
    c = Client()
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    real = sso.transaction.atomic

    def atomic(*a, **kw):  # a newer list is there by the time the lock is had
        monkeypatch.setattr(sso.transaction, "atomic", real)
        listed(OWN, ANA)
        return real(*a, **kw)

    for act in (sso.apply_list, lambda: sso.settle(User.objects.get(email=ANA["email"]), 5, True)):
        listed(OWN, {**ANA, "role": "viewer"})
        monkeypatch.setattr(sso.transaction, "atomic", atomic)
        act()
        assert (role(ANA["email"]), projects(ANA["email"])) == (15, {"OPEN": 15})


@pytest.mark.django_db
def test_a_new_viewer_still_sees_the_work_before_their_next_page_load(listed):
    assert me(Client(), **gate(email=ANA["email"]))[0] == 200
    Project.objects.update(guest_view_all_features=False)
    listed(OWN, {**ANA, "role": "viewer"})
    sso.apply_list()
    assert Project.objects.get(identifier="OPEN").guest_view_all_features
    assert not Project.objects.get(identifier="SECR").guest_view_all_features


@pytest.mark.django_db
def test_an_older_account_with_an_open_session_is_finished_on_its_next_page_load(listed):
    c = Client()
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    Profile.objects.filter(user__email=VIC["email"]).update(is_onboarded=False)
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    assert Profile.objects.get(user__email=VIC["email"]).is_onboarded


@pytest.mark.django_db
def test_a_project_that_becomes_secret_while_people_join_stays_shut(listed, monkeypatch):
    real = sso.transaction.atomic

    def atomic(*a, **kw):
        Project.objects.filter(identifier="OPEN").update(network=0)
        return real(*a, **kw)

    user = User.objects.create(email=VIC["email"], username="vic")
    monkeypatch.setattr(sso.transaction, "atomic", atomic)
    sso.settle(user, 5, True)
    assert role(VIC["email"]) == 5 and projects(VIC["email"]) == {}


@pytest.mark.django_db
@pytest.mark.parametrize("member_before", [False, True])
def test_an_older_account_does_not_get_stuck_in_the_welcome_pages(listed, member_before):
    user = User.objects.create(email=VIC["email"], username="vic")
    Profile.objects.create(user=user)
    if member_before:
        WorkspaceMember.objects.create(workspace=listed.workspace, member=user, role=5)
    assert me(Client(), **gate(email=VIC["email"]))[0] == 200
    profile = Profile.objects.get(user=user)
    assert profile.is_onboarded and profile.last_workspace_id == listed.workspace.id


@pytest.mark.django_db
def test_a_read_that_fails_once_is_tried_again(listed, monkeypatch):
    c = Client()
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    listed(OWN, VIC)  # a new file, so that it is read

    def broken(*a, **kw):
        raise OSError(5, "Input/output error")

    with monkeypatch.context() as m:
        m.setattr(sso, "open", broken, raising=False)
        assert me(Client(), **gate(email=VIC["email"]))[0] == 403
    assert me(Client(), **gate(email=VIC["email"]))[0] == 200


@pytest.mark.django_db
def test_the_list_wins_over_a_role_set_in_plane_and_brings_back_a_removed_member(listed):
    c = Client()
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    WorkspaceMember.objects.filter(member__email=ANA["email"]).update(role=20)
    assert me(c, **gate(email=ANA["email"]))[0] == 200 and role(ANA["email"]) == 15
    WorkspaceMember.objects.filter(member__email=ANA["email"]).update(is_active=False)
    ProjectMember.objects.filter(member__email=ANA["email"]).update(is_active=False)
    assert me(c, **gate(email=ANA["email"]))[0] == 200
    assert (role(ANA["email"]), projects(ANA["email"])) == (15, {"OPEN": 15})


@pytest.mark.django_db
def test_a_new_project_opens_on_the_next_load_and_choices_in_projects_stay(listed):
    c = Client()
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    new = Project.objects.create(workspace=listed.workspace, name="NEW", identifier="NEW", network=2)
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    assert projects(VIC["email"]) == {"OPEN": 5, "NEW": 5}
    new.refresh_from_db()
    assert new.guest_view_all_features
    Project.objects.filter(pk=new.pk).update(guest_view_all_features=False)  # switched off by hand: on again
    assert me(c, **gate(email=VIC["email"]))[0] == 200
    new.refresh_from_db()
    assert new.guest_view_all_features
    assert not Project.objects.filter(identifier__in=["SECR", "OLD"], guest_view_all_features=True).exists()
    a = Client()
    assert me(a, **gate(email=ANA["email"]))[0] == 200
    # a project they lead stays theirs, one they left stays left
    ProjectMember.objects.filter(member__email=ANA["email"], project=new).update(role=20)
    ProjectMember.objects.filter(member__email=ANA["email"], project__identifier="OPEN").update(is_active=False)
    assert me(a, **gate(email=ANA["email"]))[0] == 200
    assert projects(ANA["email"]) == {"NEW": 20}


@pytest.mark.django_db
def test_a_list_that_cannot_be_used_lets_only_planes_admins_in(listed, monkeypatch):
    for p in (OWN, ANA, VIC):
        assert me(Client(), **gate(email=p["email"]))[0] == 200
    good = json.dumps({"workspace": "ours", "people": [OWN, VIC]})
    bad = [
        "",
        "{",
        "[]",
        "{}",
        '{"workspace": "ours"}',
        '{"workspace": "ours", "people": {}}',
        good[:-1] + ', "x": NaN}',
    ]
    bad.append("[" * 200000)
    bad.append(json.dumps({"people": [OWN, VIC]}))
    bad.append(json.dumps({"workspace": "other", "people": [OWN, VIC]}))
    wrong = [ANA, VIC], [OWN, VIC, None], [OWN, VIC, "ana"], [OWN, VIC, ANA, {**ANA, "name": "ana2"}], []
    changes = [{"role": r} for r in ("owner", None, ["admin"], "Admin")]
    changes += [{"name": n} for n in ("a b", "", None, "ana\n", "vic")]
    changes += [
        {"email": e}
        for e in ("Ana@b.c", "ana", "ana@b", "ana@.", "a..b@c.d", "a@-b.c", "a@b.c\n", None, "a@" + "b" * 260 + ".c")
    ]
    bad += [
        json.dumps({"workspace": "ours", "people": people})
        for people in (*wrong, *([OWN, VIC, {**ANA, **c}] for c in changes))
    ]
    for text in [*bad, None]:
        if text is None:
            listed.path.unlink()
        else:
            listed(text=text)
        got = [me(Client(), **gate(email=e))[0] for e in (OWN["email"], VIC["email"], "else@bitcafe.example")]
        assert got == [200, 403, 403], text
    listed(OWN, VIC)
    assert me(Client(), **gate(email=VIC["email"]))[0] == 200
    monkeypatch.delenv("BITCAFE_PEOPLE_WORKSPACE")  # a reader that does not know its own workspace takes no list
    assert me(Client(), **gate(email=VIC["email"]))[0] == 403


@pytest.mark.django_db
def test_agents_and_bots_stay_out_even_when_listed(listed):
    User.objects.create(email="bot@bitcafe.example", username="bot", is_bot=True)
    agent, made = f"a@{sso.AGENT_DOMAIN}", f"b@{sso.AGENT_DOMAIN}"
    row = WorkspaceMember.objects.create(
        workspace=listed.workspace, member=User.objects.create(email=made, username="b"), role=15
    )
    listed(OWN, {**ANA, "email": "bot@bitcafe.example"}, {**VIC, "email": agent}, {**VIC, "email": made, "name": "b"})
    assert [me(Client(), **gate(email=e))[0] for e in ("bot@bitcafe.example", agent, made)] == [403] * 3
    assert not User.objects.filter(email=agent).exists()
    row.refresh_from_db()
    assert (row.role, row.is_active) == (15, True), "an agent keeps its place"


@pytest.mark.django_db
def test_somebody_unchanged_costs_two_queries_more_and_a_page_load_four(listed, monkeypatch):
    def queries(client, path):
        with CaptureQueriesContext(connection) as seen:
            assert client.get(path, **gate(email=VIC["email"])).status_code == 200
        return len(seen)

    c, settings = Client(), "/api/users/me/settings/"
    for path in (ME, settings, ME, settings):  # warm
        queries(c, path)
    with_list = queries(c, ME), queries(c, settings)
    monkeypatch.delenv("BITCAFE_PEOPLE_FILE")
    assert with_list == (queries(c, ME) + 4, queries(c, settings) + 2)
