# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Agents' changes in pages and work items: who may ask, what is a person's, and the log. The test plays the door."""

import base64
import io
from datetime import timedelta

import pytest
from django.conf import settings
from django.core.management import CommandError, call_command
from django.test import Client
from django.utils import timezone

from bitcafe.models import Change, Touched
from plane.api.rate_limit import ApiKeyRateThrottle
from plane.bgtasks.issue_activities_task import issue_activity
from plane.db.models import (
    Cycle,
    CycleIssue,
    Issue,
    IssueActivity,
    IssueComment,
    IssueLink,
    Page,
    Project,
    ProjectMember,
    ProjectPage,
    State,
    User,
    Workspace,
    WorkspaceMember,
)
from plane.db.models.api import APIToken
from plane.db.models.session import Session

pytestmark = pytest.mark.django_db
TEXT = "<p>one</p><p>two</p>"


class World:
    def __init__(self, monkeypatch):
        monkeypatch.setattr(settings, "LIVE_SERVER_SECRET_KEY", "secret")
        monkeypatch.setattr(settings, "WEB_URL", "https://plane.example", raising=False)
        monkeypatch.setattr(ApiKeyRateThrottle, "allow_request", lambda *a: True)  # it counts in Redis
        self.told = []  # the tasks that were sent, by name
        send = lambda task, *a, **kw: self.told.append((task.name.split(".")[-1], kw))  # noqa: E731
        monkeypatch.setattr("celery.app.task.Task.delay", send)
        self.pia = User.objects.create(email="pia@bitcafe.example", username="pia")
        self.ws = Workspace.objects.create(name="w", slug="w", owner=self.pia)
        self.project = Project.objects.create(name="One", identifier="ONE", workspace=self.ws, created_by=self.pia)
        self.states = {}
        for name, group in (("Todo", "unstarted"), ("Done", "completed"), ("Cancelled", "cancelled")):
            self.states[name] = State.objects.create(
                name=name, group=group, project=self.project, workspace=self.ws, color="#000", default=name == "Todo"
            )
        self.keys = {}
        for user in (self.pia, self.agent("ann"), self.agent("bob")):
            WorkspaceMember.objects.create(workspace=self.ws, member=user, role=15)
            ProjectMember.objects.create(workspace=self.ws, project=self.project, member=user, role=15)
            key = APIToken.objects.create(user=user, workspace=self.ws, label="k", user_type=0)
            self.keys[user.username] = key.token

    def agent(self, name):
        setattr(self, name, User.objects.create(email=f"{name}@agents.bitcafe.invalid", username=name))
        return getattr(self, name)

    def ask(self, op, who="ann", secret="secret", **body):
        head = {"HTTP_X_API_KEY": self.keys[who], "HTTP_LIVE_SERVER_SECRET_KEY": secret}
        r = Client().post(f"/api/v1/workspaces/w/keep/{op}/", body, content_type="application/json", **head)
        return r.json() if r.status_code == 200 else (r.status_code, r.json().get("error", ""))

    def change(self, thing, who="ann", **body):
        prev = Change.objects.filter(entity=thing.pk).order_by("-id").values_list("id", flat=True).first()
        return self.ask("change", who, **{"id": str(thing.pk), "prev": prev, "why": "w", "field": "text", **body})

    def page(self, owner=None, html=TEXT, **more):
        owner = owner or self.ann
        page = Page.objects.create(name="P", workspace=self.ws, owned_by=owner, description_html=html, **more)
        ProjectPage.objects.create(page=page, project=self.project, workspace=self.ws)
        return page

    def item(self, by=None, state="Todo", html=TEXT):
        more = {"state": self.states[state], "description_html": html}
        issue = Issue.objects.create(name="I", project=self.project, workspace=self.ws, **more)
        Issue.objects.filter(pk=issue.pk).update(created_by=by or self.ann)
        issue.refresh_from_db()
        self.acted(issue, by or self.ann, None)
        return issue

    def acted(self, issue, who, field):
        where = {"issue": issue, "project": self.project, "workspace": self.ws}
        IssueActivity.objects.create(**where, actor=who, field=field, epoch=1)

    def does(self, who, method, path, data=None):
        """What somebody does in Plane itself, by its own addresses."""
        client = Client(raise_request_exception=True)
        client.force_login(who)
        base = f"/api/workspaces/w/projects/{self.project.pk}/"
        r = getattr(client, method)(base + path, data or {}, content_type="application/json")
        assert r.status_code < 300, r.content

    def whose(self, issue):
        return self.ask("look", ref=str(issue.pk))["person"]


@pytest.fixture
def w(monkeypatch):
    return World(monkeypatch)


@pytest.fixture
def handed_over(w, monkeypatch):
    """Plane's tasks are handed over for good and never carried out."""
    queue = issue_activity.app.connection_for_write("memory://")
    send = lambda task, *a, **kw: task.apply_async(a, kw, connection=queue)  # noqa: E731
    monkeypatch.setattr("celery.app.task.Task.delay", send)


def test_only_an_agent_through_the_door(w):
    page = w.page()
    assert w.ask("look", ref=str(page.pk))["name"] == "P"
    assert w.ask("look", secret="", ref=str(page.pk))[0] == 403
    assert w.ask("look", secret="Secret", ref=str(page.pk))[0] == 403
    assert w.ask("look", who="pia", ref=str(page.pk))[0] == 403, "a person changes things in Plane itself"
    settings.LIVE_SERVER_SECRET_KEY = ""
    assert w.ask("look", secret="", ref=str(page.pk))[0] == 403, "no secret set: nobody"
    assert Client().post("/api/v1/workspaces/w/keep/look/", {}, content_type="application/json").status_code == 401


def test_things_are_found_by_address_id_or_key_and_only_where_the_agent_may_write(w):
    page, item = w.page(), w.item()
    for ref in (str(page.pk), f"https://p.example/w/projects/{w.project.pk}/pages/{page.pk}/"):
        assert w.ask("look", ref=ref)["id"] == str(page.pk)
    key = f"ONE-{item.sequence_id}"
    for ref in (str(item.pk), key, key.lower(), f"https://p.example/w/browse/{key}/"):
        assert w.ask("look", ref=ref)["key"] == key
    hidden = w.page(owner=w.bob, access=1)
    assert w.ask("look", ref=str(hidden.pk))[0] == 404 and w.ask("look", who="bob", ref=str(hidden.pk))["id"]
    for ref in ("", "ONE-999", "TWO-1", None):
        assert w.ask("look", ref=ref)[0] == 404
    ProjectMember.objects.filter(member=w.ann).update(role=5)
    assert w.ask("look", ref=str(page.pk))[0] == 404 and w.ask("look", ref=str(item.pk))[0] == 404


def test_a_look_at_a_page_brings_a_short_session_and_clears_the_old_ones(w):
    page = w.page()
    w.ask("look", ref=str(page.pk))
    Session.objects.update(expire_date=timezone.now() - timedelta(minutes=1))
    session = w.ask("look", ref=str(page.pk))["session"]
    assert Session.objects.count() == 1
    name, key = session["cookie"].split("=")
    c = Client()
    c.cookies[name] = key
    assert c.get("/api/users/me/").json()["id"] == session["id"] == str(w.ann.id)
    assert "session" not in w.ask("look", ref=str(w.item().pk))


def test_a_pages_text_is_unsure_until_it_is_settled_and_rows_keep_their_order(w):
    page = w.page()
    row = w.change(page, verb="set", before=TEXT, after="<p>1</p><p>two</p>", own=[0, 1])
    assert row["state"] == "unsure"
    look = w.ask("look", ref=str(page.pk))
    assert (look["unsure"], look["text"]) == (row["id"], None), "nothing counts on it"
    put = dict(field="archived", verb="archive", before="", after="archived", html=TEXT)
    for change in (dict(verb="set", before=TEXT, after="x"), put):
        assert f"change {row['id']} is saved" in w.change(page, who="bob", **change)[1], "it waits for a lead"
    w.ask("settle", change=row["id"], state="done")
    look = w.ask("look", ref=str(page.pk))
    assert (look["prev"], look["unsure"], look["text"]["own"]) == (row["id"], None, [0, 1])
    assert w.change(page, prev=None, verb="set", before=TEXT, after="x")[0] == 409, "somebody was faster"
    second = w.change(page, verb="set", before="b", after="a")
    assert w.ask("settle", change=second["id"], state="maybe")[0] == 400
    settled = w.ask("settle", who="bob", change=second["id"], state="failed", why="it is not there")
    assert settled["state"] == "failed" and settled["why"] == "w [settled as failed by bob: it is not there]"
    assert "not unsure" in w.ask("settle", change=second["id"], state="done")[1], "once"
    look = w.ask("look", ref=str(page.pk))
    assert (look["prev"], look["text"]["id"]) == (second["id"], row["id"])
    page.refresh_from_db()
    assert page.description_html == TEXT, "the door writes the page, not this"


def test_what_the_database_holds_of_a_page(w):
    page = w.page(description_binary=b"\x01\x02")
    there = w.ask("saved", id=str(page.pk))
    assert base64.b64decode(there["binary"]) == b"\x01\x02"
    assert w.ask("saved", id=str(w.page().pk))["binary"] == ""
    assert w.ask("saved", id=str(w.page(owner=w.bob, access=1).pk))[0] == 404


def test_a_locked_or_archived_page_stays_as_it_is(w):
    page = w.page(is_locked=True)
    assert "locked" in w.change(page, verb="set", before=TEXT, after="x")[1]
    Page.objects.filter(pk=page.pk).update(is_locked=False, archived_at=timezone.now())
    assert "archived" in w.change(page, verb="set", before=TEXT, after="x")[1]
    assert not Change.objects.exists()


def test_of_a_page_only_the_text_changes_here(w):
    page = w.page()
    for put in (dict(field="archived", verb="archive", after="archived"), dict(field="state", verb="close", after="")):
        assert w.change(page, before="", **put)[0] == 400
    page.refresh_from_db()
    assert page.archived_at is None and not Change.objects.exists()


def test_what_of_a_work_item_is_a_persons(w):
    def whose(issue):
        return w.ask("look", ref=str(issue.pk))["person"]

    nothing, everything = {"text": False, "any": False}, {"text": True, "any": True}
    assert whose(w.item()) == nothing
    assert whose(w.item(by=w.pia)) == everything
    item = w.item()
    w.acted(item, w.bob, "description")
    assert whose(item) == nothing
    w.acted(item, w.pia, "priority")
    assert whose(item) == {"text": False, "any": True}
    w.acted(item, w.pia, "description")
    assert whose(item) == everything
    item = w.item()
    w.acted(item, None, "state")
    assert whose(item)["any"], "in doubt a person"
    item = w.item()
    Issue.objects.filter(pk=item.pk).update(updated_by=w.pia)
    assert whose(item) == everything, "saved, and the task that writes it down never came"


def test_what_a_person_did_counts_before_plane_has_written_it_down(w, handed_over):
    put = dict(field="archived", verb="archive", before="", after="archived")
    does, whose = w.does, w.whose
    item, other = w.item(state="Done"), w.item(state="Done")
    does(w.pia, "post", f"issues/{item.pk}/issue-links/", {"url": "https://example.com"})
    assert not IssueActivity.objects.filter(issue=item, actor=w.pia).exists(), "nothing is written down yet"
    assert "a person" in w.change(item, **put)[1] and not whose(item)["text"]
    IssueLink.all_objects.filter(issue=item).update(created_by=w.ann)
    assert "a person" in w.change(item, **put)[1], "noted when Plane handed it over, whatever its tables say"
    assert Touched.objects.get().issue == item.pk
    Touched.objects.all().delete()
    assert whose(item) == {"text": False, "any": False}
    IssueLink.all_objects.filter(issue=item).update(updated_by=w.pia, deleted_at=timezone.now())
    assert whose(item)["any"], "and what hangs on it counts by itself, also when it was deleted"

    does(w.pia, "patch", f"issues/{other.pk}/", {"description_html": "<p>mine</p>"})
    Issue.objects.filter(pk=other.pk).update(updated_by=w.ann)
    assert whose(other) == {"text": True, "any": True}, "an agent's save does not cover it up"

    three = [w.item(state="Done") for _ in range(3)]
    cycle = Cycle.objects.create(name="C", project=w.project, workspace=w.ws, owned_by=w.pia)
    CycleIssue.objects.create(issue=three[0], cycle=cycle, project=w.project, workspace=w.ws)
    to = Cycle.objects.create(name="D", project=w.project, workspace=w.ws, owned_by=w.pia)
    does(w.pia, "post", f"cycles/{to.pk}/cycle-issues/", {"issues": [str(three[0].pk)]})
    assert [whose(i)["any"] for i in three] == [True, False, False], "moved to another cycle: no trace but this one"
    does(w.ann, "post", f"issues/{three[1].pk}/issue-links/", {"url": "https://example.com"})
    comment = IssueComment.objects.create(issue=three[1], project=w.project, workspace=w.ws, actor=w.ann)
    assert w.change(three[1], **put)["state"] == "done", "an agent's own do not count"
    does(w.pia, "post", f"comments/{comment.pk}/reactions/", {"reaction": "128077"})
    assert whose(three[1])["any"], "a reaction to an agent's comment"
    child = w.item(by=w.pia)
    Issue.objects.filter(pk=child.pk).update(parent=three[2])
    assert whose(three[2])["any"], "a person's work item under it"


def test_what_a_person_did_to_one_work_item_counts_for_the_other_one_too(w, handed_over):
    ProjectMember.objects.filter(member=w.pia).update(role=20)

    def pair(**more):
        one, other = w.item(state="Done"), w.item(state="Done")
        Issue.objects.filter(pk=other.pk).update(**{k: one if v else None for k, v in more.items()})
        assert not w.whose(one)["any"] and not w.whose(other)["any"]
        return one, other

    def seen(*issues):
        Issue.objects.filter(pk__in=[i.pk for i in issues]).update(updated_by=w.ann)  # an agent saves them after that
        for issue in issues:
            assert w.whose(issue)["any"]
            put = dict(field="archived", verb="archive", before="", after="archived")
            assert "a person" in w.change(issue, **put)[1]

    one, other = pair()
    w.does(w.pia, "post", f"issues/{one.pk}/sub-issues/", {"sub_issue_ids": [str(other.pk)]})
    seen(one, other)
    one, other = pair()
    w.does(w.pia, "patch", f"issues/{other.pk}/", {"parent_id": str(one.pk)})
    seen(one, other)
    one, other = pair(parent=True)
    w.does(w.pia, "patch", f"issues/{other.pk}/", {"parent_id": None})
    seen(one, other)
    one, other = pair(parent=True)
    path = f"/api/v1/workspaces/w/projects/{w.project.pk}/issues/{other.pk}/"
    r = Client().patch(path, {"parent": None}, content_type="application/json", HTTP_X_API_KEY=w.keys["pia"])
    assert r.status_code == 200
    seen(one, other)
    for path in ("issues/{}/", "bulk-delete-issues/"):
        one, other = pair(parent=True)
        w.does(w.pia, "delete", path.format(other.pk), {"issue_ids": [str(other.pk)]})
        assert w.whose(one)["any"], f"a work item under it is deleted: {path}"
    for who in (w.pia, w.ann):
        one, other = pair()
        w.does(who, "post", f"issues/{one.pk}/issue-relation/", {"relation_type": "blocking", "issues": [other.pk]})
        if who == w.ann:
            assert not w.whose(one)["any"] and not w.whose(other)["any"]
            w.does(w.pia, "post", f"issues/{other.pk}/remove-relation/", {"related_issue": str(one.pk)})
        seen(one, other)
    one, other = pair()
    cycle = Cycle.objects.create(name="C", project=w.project, workspace=w.ws, owned_by=w.ann)
    for issue in (one, other):
        CycleIssue.objects.create(issue=issue, cycle=cycle, project=w.project, workspace=w.ws)
    w.does(w.pia, "delete", f"cycles/{cycle.pk}/")
    seen(one, other)


def test_a_work_items_text_changes_with_its_row_and_with_planes_own_notices(w, django_capture_on_commit_callbacks):
    item = w.item()
    with django_capture_on_commit_callbacks(execute=True):
        row = w.change(item, verb="set", before=TEXT, after="<p>1</p><script>x</script><p>two</p>", own=[0, 1])
    item.refresh_from_db()
    saved = Change.objects.get(pk=row["id"])
    assert "script" not in item.description_html and saved.after == item.description_html and saved.state == "done"
    assert item.updated_by == w.ann
    told = [(t, kw["actor_id"]) for t, kw in w.told if t in ("issue_activity", "model_activity")]
    assert told == [("issue_activity", str(w.ann.id)), ("model_activity", w.ann.id)]
    assert "just now" in w.change(item, verb="set", before=TEXT, after="x")[1]
    assert Change.objects.count() == 1


def test_a_work_item_is_closed_only_when_it_is_an_agents(w):
    def close(issue, after="", **more):
        was = issue.state.name
        w.acted(issue, w.ann, "state")
        return w.change(issue, **{"field": "state", "verb": "close", "before": was, "after": after, **more})

    item = w.item()
    row = close(item)
    item.refresh_from_db()
    assert (item.state.name, Change.objects.get(pk=row["id"]).after) == ("Done", "Done") and item.completed_at
    assert "closed already" in close(item)[1]
    assert "by now" in close(item, before="Todo", verb="undo", after="Todo")[1]
    close(item, verb="undo", undoes=row["id"], after="Todo")
    item.refresh_from_db()
    assert item.state.name == "Todo"
    assert close(item, "Todo")[0] == 400, "to close is not to give it any state"
    close(item, "cancelled")
    item.refresh_from_db()
    assert item.state.name == "Cancelled"
    assert "a person made it" in close(w.item(by=w.pia))[1]
    theirs = w.item()
    w.acted(theirs, w.pia, "labels")
    assert "a person made it, changed it or wrote on it" in close(theirs)[1]


def test_a_work_item_is_archived_only_when_closed_and_an_agents(w):
    put = dict(field="archived", verb="archive", before="", after="archived")
    assert "close it first" in w.change(w.item(), **put)[1]
    assert "a person" in w.change(w.item(by=w.pia, state="Done"), **put)[1]
    item = w.item(state="Done")
    where = {"issue": item, "project": w.project, "workspace": w.ws}
    comment = IssueComment.objects.create(**where, actor=w.pia, comment_html="<p>?</p>")
    assert "wrote on it" in w.change(item, **put)[1], "a person's comment stays where people see it"
    IssueComment.objects.filter(pk=comment.pk).update(actor=w.bob)
    w.acted(item, w.bob, "comment")
    row = w.change(item, **put)
    item.refresh_from_db()
    assert item.archived_at
    assert "archived" in w.change(item, verb="set", before=TEXT, after="x")[1]
    w.change(item, field="archived", verb="undo", undoes=row["id"], before="archived", after="")
    item.refresh_from_db()
    assert item.archived_at is None
    row = w.change(item, **put)
    for method in ("delete", "post"):
        w.does(w.pia, method, f"issues/{item.pk}/archive/")
    assert "a person" in w.change(item, field="archived", verb="undo", undoes=row["id"], before="archived", after="")[1]
    item.refresh_from_db()
    assert item.archived_at, "a person put it back and away again: that is not the agent's to undo"


def test_a_new_thing_has_its_first_row_and_goes_away_again_unless_a_person_answered(w):
    new = dict(project="one", name="N", description_html="<p>n</p>", why="because", run="r1")
    page, item = (w.ask("new", kind=kind, **new) for kind in ("page", "item"))
    assert (page["verb"], page["run"], item["key"]) == ("new", "ann/r1", "ONE-1")
    assert Page.objects.get(pk=page["entity"]).owned_by == w.ann
    made = Issue.objects.get(pk=item["entity"])
    assert made.created_by == w.ann and made.state.name == "Todo"
    assert w.ask("new", kind="item", **{**new, "project": "TWO"})[0] == 404
    away = dict(field="archived", verb="undo", undoes=item["id"], before="", after="archived")
    where = {"issue": made, "project": w.project, "workspace": w.ws}
    comment = IssueComment.objects.create(**where, actor=w.pia, comment_html="<p>?</p>")
    assert "wrote on it" in w.change(made, **away)[1]
    IssueComment.objects.filter(pk=comment.pk).update(actor=w.bob)
    assert "another agent" in w.change(made, **away)[1], "what bob wrote on it would go away with it"
    IssueComment.objects.filter(pk=comment.pk).update(actor=w.ann)
    w.acted(made, w.ann, None)
    Issue.objects.filter(pk=made.pk).update(updated_by=w.bob)
    assert "another agent" in w.change(made, **away)[1], "bob wrote in it past the door"
    Issue.objects.filter(pk=made.pk).update(updated_by=w.ann)
    row = w.change(made, who="bob", verb="append", before="<p>n</p>", after="<p>n</p><p>b</p>", own=[0, 1])
    Issue.objects.filter(pk=made.pk).update(updated_by=w.ann)
    assert "another agent" in w.change(made, **away)[1], "bob wrote in it, and the log says so"
    Change.objects.filter(pk=row["id"]).update(actor=w.ann)
    assert w.change(made, **away)["undoes"] == item["id"]


def test_the_older_way_to_make_a_page_is_in_the_log_too_for_agents(w):
    def post(who):
        path = f"/api/v1/workspaces/w/projects/{w.project.pk}/pages/"
        data = {"name": "Old", "description_html": "<p>x</p>"}
        return Client().post(path, data, content_type="application/json", HTTP_X_API_KEY=w.keys[who]).json()["id"]

    row = Change.objects.get(entity=post("ann"))
    assert (row.verb, row.after, row.own, row.state, row.actor) == ("new", "<p>x</p>", None, "done", w.ann)
    assert not Change.objects.filter(entity=post("pia")).exists()


def test_one_chat_without_a_long_pause_is_one_run(w):
    page = w.page()

    def run(who="ann", **more):
        row = w.change(page, who=who, verb="set", before="a", after="b", **more)
        w.ask("settle", change=row["id"], state="done")
        return row["run"]

    first = run(chat="c1")
    assert first.startswith("ann/c1-") and run(chat="c1") == first
    assert run(chat="c2") != first and run("bob", chat="c1").startswith("bob/c1-")
    assert run(run="mine") == run(run="ann/mine") == "ann/mine"
    assert run("bob", run="ann/mine") == "bob/ann/mine", "nobody writes into another one's run"
    for name in ("r" * 101, "ann/" + "r" * 200):
        assert w.change(page, verb="set", before="a", after="b", run=name) == (
            400,
            "the name of a run has at most 100 characters",
        )
    Change.objects.update(at=timezone.now() - timedelta(minutes=31))
    Change.objects.filter(run=first).update(run="ann/c1-0")
    assert run(chat="c1") != "ann/c1-0"


def test_the_log_shows_what_the_agent_may_see(w):
    page, hidden, item = w.page(), w.page(owner=w.bob, access=1), w.item()
    for who, thing in (("ann", page), ("bob", hidden), ("bob", item)):
        w.change(thing, who=who, verb="set", before=TEXT, after="<p>x</p>", chat="c")
    other = Project.objects.create(name="Two", identifier="TWO", workspace=w.ws)
    more = {"kind": "page", "field": "text", "verb": "set"}
    Change.objects.create(actor=w.bob, run="r", entity=other.pk, project=other.pk, **more)
    log = w.ask("log")["changes"]
    assert [c["name"] for c in log] == [f"ONE-{item.sequence_id} I", "P"] and "after" not in log[0]
    assert len(w.ask("log", who="bob")["changes"]) == 3
    assert [c["actor"] for c in w.ask("log", by="bob")["changes"]] == ["bob"]
    assert [c["entity"] for c in w.ask("log", ref=str(page.pk))["changes"]] == [str(page.pk)]
    assert len(w.ask("log", run=log[1]["run"])["changes"]) == 1
    assert w.ask("log", change=log[1]["id"])["changes"][0]["after"] == "<p>x</p>"
    look = w.ask("look", undo=log[1]["id"])
    assert (look["id"], look["undo"]["id"], look["later"]) == (str(page.pk), log[1]["id"], [])
    assert w.ask("look", undo=Change.objects.get(entity=hidden.pk).id)[0] == 404
    # what is gone, or not theirs any more, is gone from the log too
    Page.objects.filter(pk=hidden.pk).update(deleted_at=timezone.now())
    assert len(w.ask("log")["changes"]) == 2, "a deleted private page is still private"
    assert len(w.ask("log", who="bob")["changes"]) == 2
    Page.objects.filter(pk=page.pk).update(access=1, owned_by=w.bob)
    Issue.objects.filter(pk=item.pk).update(deleted_at=timezone.now())
    assert w.ask("log")["changes"] == [] and w.ask("log", change=log[1]["id"])["changes"] == []


def test_a_run_is_shown_whole(w):
    page = w.page()
    what = {"entity": page.pk, "project": w.project.pk, "kind": "page", "field": "text", "verb": "set"}
    Change.objects.bulk_create(Change(actor=w.ann, run="ann/long", **what) for _ in range(502))
    assert len(w.ask("log", run="ann/long")["changes"]) == 502 and len(w.ask("log", limit=999)["changes"]) == 500


def test_pages_from_before_the_log_are_claimed_by_hand_at_the_text_that_was_read(w):
    page, other = w.page(), w.page(html="<p>b</p>")
    assert not Change.objects.exists(), "nothing is an agent's by guess"

    def claim(*pages):
        out = io.StringIO()
        call_command("bitcafe_admin", "claim", "w", *pages, stdout=out, stderr=io.StringIO())
        return out.getvalue()

    names = {line.split(":")[0]: line.split()[0] for line in claim().splitlines()}
    assert set(names) == {str(page.pk), str(other.pk)}
    Page.objects.filter(pk=other.pk).update(description_html="<p>c</p>")
    for wrong in (names[str(other.pk)], str(other.pk), "x:y"):
        with pytest.raises(CommandError):
            claim(names[str(page.pk)], wrong)
    assert not Change.objects.exists(), "all or nothing"
    claim(names[str(page.pk)])
    row = Change.objects.get()
    assert (row.entity, row.verb, row.before, row.after, row.own, row.state) == (
        page.pk,
        "claim",
        TEXT,
        TEXT,
        None,
        "done",
    )
    assert w.ask("look", ref=str(page.pk))["text"]["id"] == row.id
    with pytest.raises(CommandError):
        claim(names[str(page.pk)])
