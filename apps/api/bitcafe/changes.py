# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Agents keep pages and work items up to date: what Plane's database decides, and the log of every change.

An agent changes only what an agent wrote. A person's words are answered beside them, never changed; things are closed
or archived, never deleted; and every change can be undone.

Only the door (apps/live/bitcafe) calls this, with the agent's own key and the secret that Plane's live server and its
API share. The door knows the editor's blocks and decides whose each one is, from the last row's `after` and `own`.
Here it is decided who may ask, that nothing happened since the door looked, and whether a work item is an agent's to
close or put away. A work item changes here, in one transaction with its row. A page's text is written by the door in
the open page: its row is `unsure` first, and `done` only when the door has seen the change in this database. A row
that stays `unsure` (the door stopped, or Plane did not save) stops every further change of that page until a lead
looked at it and settled it. Nothing is guessed. A page is not archived here: words that a person types at that moment
would be lost, and to be sure that there are none takes more than this has yet.

Reading the log, to tell a person's change from an agent's: take the rows of one page or work item with field `text`
in the order of `id`, without the `failed` ones. Where a row's `before` differs from the `after` of the row before it,
somebody else wrote in between: a person, or an agent past the door. The text now against the last row's `after` says
the same about the time since. Compare block by block without the markup (a browser that only opens a page writes the
same words with other classes). Leave a page alone while its last row is `unsure`: it is being saved, or waits for a
lead.
A page without rows is a person's as a whole; its first row is `new`, or `claim`: somebody checked its text by hand and
said that agents wrote it (`bitcafe_admin claim`).
"""

import base64
import hmac
import json
import re

from django.conf import settings
from django.core.serializers.json import DjangoJSONEncoder
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework.permissions import BasePermission
from rest_framework.response import Response

from bitcafe.models import Change, Touched
from bitcafe.sso import AGENT_DOMAIN, agent_session, is_agent
from bitcafe.views import Base, Pages, memberships
from plane.api.serializers import IssueSerializer
from plane.bgtasks.issue_activities_task import issue_activity
from plane.bgtasks.webhook_task import model_activity
from plane.db.models import Issue, IssueActivity, IssueComment, Page, Project, State, User
from plane.db.models.session import Session
from plane.utils.host import base_host

AGENT = "@" + AGENT_DOMAIN
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ITEM = re.compile(r"(?:^|/)([A-Z0-9_]+)-([0-9]{1,9})/?$")
CLOSED = ("completed", "cancelled")


class Refused(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


class FromTheDoor(BasePermission):
    def has_permission(self, request, view):
        secret, sent = settings.LIVE_SERVER_SECRET_KEY or "", request.headers.get("live-server-secret-key", "")
        return bool(secret) and hmac.compare_digest(sent.encode(), secret.encode()) and is_agent(request.user)


def find(request, slug, ref, lock=False):
    """The page or work item that `ref` names: an id, an address with one in it, or a key such as ABC-12."""
    mine = memberships(request, slug).values("project_id")
    ids, key = UUID.findall(str(ref).lower()), ITEM.search(str(ref).upper())
    if ids:
        found = Page.objects.filter(
            Q(owned_by=request.user) | Q(access=Page.PUBLIC_ACCESS),
            pk=ids[-1],
            workspace__slug=slug,
            project_pages__project_id__in=mine,
            project_pages__deleted_at__isnull=True,
        )
        project = found.values_list("project_pages__project_id", flat=True).first()
        if project:
            return Change.PAGE, (Page.objects.select_for_update() if lock else Page.objects).get(pk=ids[-1]), project
    here = Issue.objects.filter(workspace__slug=slug, project_id__in=mine, is_draft=False)
    if ids:
        here = here.filter(pk=ids[-1])
    elif key:
        here = here.filter(project__identifier=key[1], sequence_id=int(key[2]))
    issue = here.first() if ids or key else None
    if issue is None:
        raise Refused(f"no page or work item {ref} that you may change", 404)
    return Change.ITEM, Issue.objects.select_for_update().get(pk=issue.pk) if lock else issue, issue.project_id


def by_agent(user):
    return user is not None and user.email.endswith(AGENT)


def by_person(user):
    return user is not None and not by_agent(user)


def persons(issue):
    """What of a work item is a person's: that it exists, its text, anything at all. In doubt it is."""
    acts = IssueActivity.objects.filter(issue=issue).exclude(actor__email__endswith=AGENT)
    itself = not by_agent(issue.created_by) or by_person(issue.updated_by)
    seen = Touched.objects.filter(pk=issue.pk)
    return {
        "text": itself or seen.filter(text=True).exists() or acts.filter(field="description").exists(),
        "any": itself or seen.exists() or acts.exists() or hung_on(issue, email__endswith=AGENT),
    }


def hung_on(issue, **ours):
    """Does anything hang on it that is not `ours`: a comment or a reaction to one, a link, a file, a vote, a place in a
    cycle, a work item under it? Asked of every table that points to work items or comments, also of what was deleted.
    (Rows without an author are written by Plane's own tasks; what a person did there is in `touched`.)"""
    tables = [(r.related_model, r.field.name) for r in Issue._meta.related_objects]
    tables += [(r.related_model, f"{r.field.name}__issue") for r in IssueComment._meta.related_objects]
    for table, way in tables:
        # deleted in bulk nothing says by whom, and an agent deletes no work item
        theirs = Q(deleted_at__isnull=False) if table is Issue else Q()
        for name in {"created_by", "updated_by", "owned_by", "actor"} & {f.name for f in table._meta.fields}:
            theirs |= Q(**{f"{name}__isnull": False}) & ~Q(**{f"{name}__{k}": v for k, v in ours.items()})
        if theirs and table._base_manager.filter(theirs, **{way: issue}).exists():
            return True
    return False


def touched(sender=None, body=None, **_):
    """Plane writes down who did what to a work item in a task, some time later, and not every change leaves a trace in
    its tables before that. So it is noted here that a person did something, at the moment when Plane hands it over."""
    if sender != issue_activity.name:
        return
    told, data = body[1], str(body[1].get("requested_data"))
    with transaction.atomic():  # should it fail, the person's own change goes on
        if by_agent(User.objects.filter(pk=told.get("actor_id")).first()):
            return
        named = str(told.get("issue_id"))
        # of a cycle, a relation ..., or with another parent: it names several
        if not told["type"].startswith("issue.activity.") or '"parent' in data:
            named += f" {data} {told.get('current_instance')}"
        text = {"text": True} if "description" in data else {}
        for issue in Issue.objects.filter(pk__in=UUID.findall(named.lower())).values_list("pk", flat=True):
            Touched.objects.update_or_create(issue=issue, defaults=text)


def rows_of(thing):
    return Change.objects.filter(entity=thing.pk).order_by("-id")


def row_json(row, text=True):
    out = {k: getattr(row, k) for k in ("id", "run", "why", "kind", "field", "verb", "state")}
    out |= {"at": row.at.isoformat(), "entity": str(row.entity), "undoes": row.undoes_id}
    out["actor"] = row.actor.email.split("@")[0] if row.actor else None
    return out | {"before": row.before, "after": row.after, "own": row.own} if text else out


def look(request, slug, data):
    """All the door needs to know about one page or work item; for a page also a short session for the live server."""
    undo = None
    if data.get("undo"):
        undo = Change.objects.filter(pk=data["undo"]).select_related("actor").first()
        if undo is None:
            raise Refused(f"no change {data['undo']}", 404)
    kind, thing, project = find(request, slug, undo.entity if undo else data.get("ref"))
    rows = rows_of(thing)
    last, text = rows.first(), rows.filter(field=Change.TEXT, state=Change.DONE).first()
    out = {
        "kind": kind,
        "id": str(thing.pk),
        "name": thing.name,
        "html": thing.description_html,
        "archived": thing.archived_at is not None,
        "prev": last.id if last else None,
        "text": row_json(text) if text else None,
        "unsure": last.id if last and last.state == Change.UNSURE else None,
    }
    if undo:
        later = rows.filter(id__gt=undo.id).exclude(state=Change.FAILED).select_related("actor").order_by("id")
        out |= {"undo": row_json(undo), "later": [row_json(r) for r in later]}
    if kind == Change.PAGE:
        Session.objects.filter(user_id=str(request.user.pk), expire_date__lt=timezone.now()).delete()
        cookie = f"{settings.SESSION_COOKIE_NAME}={agent_session(request.user)}"
        return out | {
            "locked": thing.is_locked,
            "session": {"id": str(request.user.pk), "cookie": cookie},
        }
    return out | {
        "key": f"{thing.project.identifier}-{thing.sequence_id}",
        "status": thing.state.name if thing.state else "",
        "closed": thing.state is not None and thing.state.group in CLOSED,
        "person": persons(thing),
    }


def change(request, slug, data):
    with transaction.atomic():
        kind, thing, project = find(request, slug, data["id"], lock=True)
        last = rows_of(thing).first()
        if last and last.state == Change.UNSURE:
            raise Refused(
                f"it is not sure that change {last.id} is saved: read it, then settle {last.id} as done or failed"
            )
        if (last.id if last else None) != data["prev"]:
            raise Refused("another agent changed it just now: read it again")
        field, undoes = data["field"], data.get("undoes")
        if thing.archived_at and field != Change.ARCHIVED:
            raise Refused("it is archived")
        if kind == Change.PAGE and thing.is_locked:
            raise Refused("the page is locked: only its owner or an admin opens it again")
        row = Change(
            actor=request.user,
            run=Change.run_of(request.user, data),
            why=str(data["why"]),
            kind=kind,
            entity=thing.pk,
            project=project,
            field=field,
            verb=data["verb"],
            before=data["before"],
            after=data["after"],
            own=data.get("own"),
            undoes_id=undoes,
        )
        if kind == Change.PAGE and field == Change.TEXT:
            row.state = Change.UNSURE  # the door writes it into the open page next, and looks whether Plane saved it
        elif kind == Change.PAGE:
            raise Refused("of a page only the text changes here", 400)
        else:
            {Change.TEXT: text, Change.STATE: state, Change.ARCHIVED: archive_item}[field](request, slug, thing, row)
        row.save()
    return row_json(row, text=False)


def save_issue(request, slug, issue, data):
    """As Plane's own API does it: checked by its serializer, with its activity, notices and webhooks."""
    was = json.dumps(IssueSerializer(issue).data, cls=DjangoJSONEncoder)
    context = {"project_id": issue.project_id, "workspace_id": issue.workspace_id}
    serializer = IssueSerializer(issue, data=data, context=context, partial=True)
    serializer.is_valid(raise_exception=True)
    serializer.save()
    tell(request, slug, issue, "issue.activity.updated", data, was)


def tell(request, slug, issue, what, data, was):
    common = {"current_instance": was, "origin": base_host(request=request, is_app=True)}

    def send():
        issue_activity.delay(
            type=what,
            requested_data=json.dumps(data, cls=DjangoJSONEncoder),
            actor_id=str(request.user.id),
            issue_id=str(issue.id),
            project_id=str(issue.project_id),
            epoch=int(timezone.now().timestamp()),
            notification=True,
            **common,
        )
        model_activity.delay(
            model_name="issue",
            model_id=str(issue.id),
            requested_data=data,
            actor_id=request.user.id,
            slug=slug,
            **common,
        )

    transaction.on_commit(send, robust=True)


def text(request, slug, issue, row):
    if issue.description_html != row.before:
        raise Refused("its text was changed just now: read it again")
    save_issue(request, slug, issue, {"description_html": row.after})
    row.after = issue.description_html  # as Plane cleaned it


def must_be_agents(issue):
    whose = persons(issue)
    if whose["any"]:
        raise Refused(
            "a person made it, changed it or wrote on it: say in a comment what you found, and leave it to them"
        )


def state(request, slug, issue, row):
    must_be_agents(issue)
    now = issue.state.name if issue.state else ""
    if now != row.before:
        raise Refused(f"its state is {now} by now")
    states = State.objects.filter(project_id=issue.project_id).order_by("sequence")
    if row.verb == "close":
        if issue.state and issue.state.group in CLOSED:
            raise Refused(f"it is closed already: {now}")
        states = states.filter(group__in=CLOSED if row.after else CLOSED[:1])
    to = states.filter(name__iexact=row.after).first() if row.after else states.first()
    if to is None:
        raise Refused(f"no such state: {row.after}", 400)
    save_issue(request, slug, issue, {"state": str(to.id)})
    row.after = to.name


def archive_item(request, slug, issue, row):
    if (issue.archived_at is not None) == bool(row.after):
        raise Refused("it is archived already" if row.after else "it is not archived any more")
    must_be_agents(issue)
    if row.after and row.undoes_id:  # it takes back that the work item was made
        others = rows_of(issue).exclude(actor=request.user).exclude(state=Change.FAILED).exists()
        if others or issue.updated_by not in (None, request.user) or hung_on(issue, pk=request.user.pk):
            raise Refused("another agent worked on it since: when it is over, close it and then archive it")
    elif row.after and (issue.state is None or issue.state.group not in CLOSED):
        raise Refused("close it first: Plane archives only what is closed")
    was = json.dumps(IssueSerializer(issue).data, cls=DjangoJSONEncoder)
    issue.archived_at = timezone.now().date() if row.after else None
    issue.save()
    data = {"archived_at": str(issue.archived_at), "automation": False} if row.after else {"archived_at": None}
    tell(request, slug, issue, "issue.activity.updated", data, was)


def saved(request, slug, data):
    """What this database holds of a page, for the door to see whether a change has come here."""
    kind, page, _ = find(request, slug, data["id"])
    binary = page.description_binary if kind == Change.PAGE else None
    return {"binary": base64.b64encode(binary or b"").decode()}


def settle(request, slug, data):
    """An unsure change is done or failed: the door says so when it has seen it, or a lead who looked, with a reason."""
    row = Change.objects.filter(pk=data["change"]).first()
    if row is None or data["state"] not in (Change.DONE, Change.FAILED):
        raise Refused("settle CHANGE as done or failed", 400)
    find(request, slug, row.entity)
    why = row.why
    if data.get("why"):
        why += f" [settled as {data['state']} by {request.user.email.split('@')[0]}: {data['why']}]"
    if not Change.objects.filter(pk=row.id, state=Change.UNSURE).update(state=data["state"], why=why):
        raise Refused(f"change {row.id} is not unsure: it is {row.state}")
    row.refresh_from_db()
    return row_json(row, text=False)


def new(request, slug, data):
    where = Project.objects.filter(pk__in=memberships(request, slug).values("project_id"))
    named = (
        Q(pk=data["project"]) if UUID.fullmatch(str(data["project"])) else Q(identifier=str(data["project"]).upper())
    )
    project = where.filter(named).first()
    if project is None:
        raise Refused(f"no project {data['project']} that you may change", 404)
    if data["kind"] == Change.PAGE:
        page = Pages.make(request, project.id)
        return row_json(rows_of(page).first(), text=False)
    fields = {"name": data["name"], "description_html": data["description_html"]}
    context = {"project_id": project.id, "workspace_id": project.workspace_id}
    serializer = IssueSerializer(data=fields, context=context | {"default_assignee_id": project.default_assignee_id})
    serializer.is_valid(raise_exception=True)
    with transaction.atomic():
        issue = serializer.save()
        row = Change.objects.create(
            actor=request.user,
            run=Change.run_of(request.user, data),
            why=str(data["why"]),
            kind=Change.ITEM,
            entity=issue.id,
            project=project.id,
            field=Change.TEXT,
            verb="new",
            after=issue.description_html,
        )
        tell(request, slug, issue, "issue.activity.created", fields, None)
    return row_json(row, text=False) | {"key": f"{project.identifier}-{issue.sequence_id}"}


def log(request, slug, data):
    """The newest changes first: of one page or work item, of one run, by one agent, or one change with its text.
    Only of what the agent may read today; what is gone from Plane is gone from here too."""
    mine = memberships(request, slug).values("project_id")
    pages = Page.objects.filter(Q(owned_by=request.user) | Q(access=Page.PUBLIC_ACCESS), workspace__slug=slug)
    pages = pages.filter(project_pages__project_id__in=mine, project_pages__deleted_at__isnull=True)
    items = Issue.objects.filter(workspace__slug=slug, project_id__in=mine)
    rows = Change.objects.filter(Q(entity__in=pages.values("id")) | Q(entity__in=items.values("id")))
    rows = rows.select_related("actor").prefetch_related("undone_by").order_by("-id")
    if data.get("ref"):
        rows = rows.filter(entity=find(request, slug, data["ref"])[1].pk)
    if data.get("by"):
        rows = rows.filter(actor__email=f"{data['by']}{AGENT}")
    if data.get("change"):
        rows = rows.filter(pk=data["change"])
    if data.get("run"):
        rows = rows.filter(run=data["run"])  # whole: it is undone whole
    else:
        rows = rows[: min(abs(int(data.get("limit") or 20)), 500)]
    rows = list(rows.defer(*([] if data.get("change") else ["before", "after", "own"])))
    names = dict(pages.filter(pk__in=[r.entity for r in rows]).values_list("id", "name"))
    for i in items.filter(pk__in=[r.entity for r in rows]).select_related("project"):
        names[i.id] = f"{i.project.identifier}-{i.sequence_id} {i.name}"
    undone = {r.id: next((u.id for u in r.undone_by.all() if u.state == Change.DONE), None) for r in rows}
    return {
        "changes": [
            row_json(r, text=bool(data.get("change"))) | {"name": names.get(r.entity), "undone_by": undone[r.id]}
            for r in rows
        ]
    }


class Keep(Base):
    permission_classes = [FromTheDoor]
    ops = {"look": look, "change": change, "saved": saved, "settle": settle, "new": new, "log": log}

    def get_throttles(self):
        return []  # one command is several calls; the door is on our side

    def post(self, request, slug, op):
        if op not in self.ops:
            return Response({"error": "no such call"}, status=404)
        try:
            if len(str(request.data.get("run") or "")) > 100:
                raise Refused("the name of a run has at most 100 characters", 400)
            return Response(self.ops[op](request, slug, request.data))
        except Refused as e:
            return Response({"error": str(e)}, status=e.status)
