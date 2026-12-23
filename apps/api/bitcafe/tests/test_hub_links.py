# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe's v1 endpoints: work item links to hub2 and Pages, with an agent's API key."""

import pytest
from rest_framework.test import APIClient

from plane.db.models import Issue, Page, Project, ProjectMember, User, Workspace, WorkspaceMember
from plane.db.models.api import APIToken


def person(email, workspace=None, project=None, role=None):
    user = User.objects.create(email=email, username=email.split("@")[0])
    if project is not None:
        WorkspaceMember.objects.create(workspace=workspace, member=user, role=15)
        ProjectMember.objects.create(workspace=workspace, project=project, member=user, role=role)
    client = APIClient()
    client.credentials(HTTP_X_API_KEY=APIToken.objects.create(user=user, label="t").token)
    return user, client


@pytest.fixture
def board(db, settings, mock_celery):
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    owner = User.objects.create(email="owner@bitcafe.example", username="owner")
    ws = Workspace.objects.create(name="Bitcafe", slug="bitcafe", owner=owner)
    project = Project.objects.create(name="Whiteboard", identifier="WB", workspace=ws)
    other = Project.objects.create(name="Other", identifier="OT", workspace=ws)
    _, agent = person("agent@bitcafe.example", ws, project, 15)
    _, guest = person("guest@bitcafe.example", ws, project, 5)
    _, outsider = person("outsider@bitcafe.example", ws, other, 20)
    issue = Issue.objects.create(name="Ship it", project=project, workspace=ws)
    base = f"/api/v1/workspaces/{ws.slug}/projects/{project.id}"
    return {"agent": agent, "guest": guest, "outsider": outsider, "issue": issue, "base": base, "project": project}


@pytest.fixture
def mock_celery():
    from unittest.mock import patch

    with patch("celery.app.task.Task.delay") as delay:
        yield delay


@pytest.mark.django_db
def test_links_set_read_lookup_and_delete(board):
    agent, url = board["agent"], f"{board['base']}/work-items/{board['issue'].id}/hub-links/"
    r = agent.post(url, {"kind": "task", "ref": "wb-142"}, format="json")
    assert r.status_code == 201, r.content
    assert agent.post(url, {"kind": "task", "ref": "wb-142"}, format="json").status_code == 200  # idempotent
    assert agent.post(url, {"kind": "agent", "ref": "wb-bitcafe"}, format="json").status_code == 201
    assert [(x["kind"], x["ref"]) for x in agent.get(url).json()] == [("agent", "wb-bitcafe"), ("task", "wb-142")]

    found = agent.get("/api/v1/workspaces/bitcafe/hub-links/", {"kind": "task", "ref": "wb-142"}).json()
    assert [f["work_item"]["key"] for f in found] == [f"WB-{board['issue'].sequence_id}"]

    assert agent.delete(f"{url}{r.json()['id']}/").status_code == 204
    assert [x["ref"] for x in agent.get(url).json()] == ["wb-bitcafe"]


@pytest.mark.django_db
def test_links_refuse_bad_input_and_people_outside_the_project(board):
    url = f"{board['base']}/work-items/{board['issue'].id}/hub-links/"
    agent = board["agent"]
    for body in (
        {"kind": "pr", "ref": "x"},
        {"kind": "task", "ref": ""},
        {"kind": "task", "ref": "a b"},
        {"kind": "task"},
    ):
        assert agent.post(url, body, format="json").status_code == 400, body
    for where in (url, f"{board['base']}/pages/"):
        assert agent.post(where, [{"kind": "task", "ref": "wb-1"}], format="json").status_code == 400, where
    agent.post(url, {"kind": "task", "ref": "wb-1"}, format="json")
    for who in ("guest", "outsider"):
        assert board[who].get(url).status_code == 403, who
        assert board[who].post(url, {"kind": "task", "ref": "wb-2"}, format="json").status_code == 403, who
    # the lookup shows nothing from projects the caller may not write
    assert board["outsider"].get("/api/v1/workspaces/bitcafe/hub-links/", {"kind": "task", "ref": "wb-1"}).json() == []
    assert APIClient().get(url).status_code in (401, 403)
    # an issue from another project is not reachable through this project's URL
    other = Issue.objects.create(
        name="x", project=Project.objects.get(identifier="OT"), workspace=board["issue"].workspace
    )
    assert agent.get(f"{board['base']}/work-items/{other.id}/hub-links/").status_code == 404


@pytest.mark.django_db
def test_pages_create_list_and_read(board):
    agent, url = board["agent"], f"{board['base']}/pages/"
    r = agent.post(url, {"name": "Runbook", "description_html": "<p>hello</p><script>x()</script>"}, format="json")
    assert r.status_code == 201, r.content
    page = r.json()
    assert "<script>" not in page["description_html"] and "hello" in page["description_html"]
    assert Page.objects.get(pk=page["id"]).description_binary is None
    assert [p["name"] for p in agent.get(url).json()] == ["Runbook"]
    assert agent.get(f"{url}{page['id']}/").json()["description_html"] == page["description_html"]
    # a private page of someone else stays hidden
    private = agent.post(url, {"name": "Mine", "access": 1}, format="json").json()
    owner_page = Page.objects.get(pk=private["id"])
    owner_page.owned_by = User.objects.get(email="owner@bitcafe.example")
    owner_page.save()
    assert agent.get(f"{url}{private['id']}/").status_code == 404
    assert board["guest"].get(url).status_code == 403


@pytest.mark.django_db
def test_a_deleted_project_or_work_item_grants_nothing(board):
    agent, url = board["agent"], f"{board['base']}/work-items/{board['issue'].id}/hub-links/"
    link = agent.post(url, {"kind": "task", "ref": "wb-9"}, format="json").json()
    board["issue"].delete()  # soft delete
    assert agent.delete(f"{url}{link['id']}/").status_code == 404
    board["project"].delete()  # soft delete; the member rows go later, in a background task (mocked here)
    assert agent.get(url).status_code == 403
    assert agent.get(f"{board['base']}/pages/").status_code == 403
    assert agent.post(f"{board['base']}/pages/", {"name": "x"}, format="json").status_code == 403
    assert agent.get("/api/v1/workspaces/bitcafe/hub-links/", {"kind": "task", "ref": "wb-9"}).json() == []
