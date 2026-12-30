# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe's setup of Plane, for whiteboard systems/plane's runbook. Each subcommand is safe to run again.

workspace <slug> <name> <owner-email>   the one workspace and Plane Instance setup; the owner (created as
                                        bitcafe/sso.py would) is workspace and instance admin
project <slug> <KEY> <name>             a project per hub2 space, keyed by the space's team key; the owner is admin
agent <slug> <login> [--project KEY]... an agent's Plane user (<login>@agents.bitcafe.invalid, no password, not a
                                        bot so it can be an assignee) as a member of the workspace and the projects.
                                        With --token, a new API key is the only line on stdout (everything else goes
                                        to stderr): pipe it into the agent's 600 key file, never to a terminal.
                                        An agent with a key already is refused unless --rotate, which adds the new
                                        key beside the old one; once the new key is in place, --retire-old ends
                                        every older key. A key whose stdout write fails is never committed.
claim <slug> [<page>:<hash>]...         for pages from before agents' changes were logged (bitcafe/changes.py): without
                                        pages, lists every page with the hash of its text, who made it and who saved
                                        it last; with them, says that agents wrote all of a page's text, which
                                        somebody has read, at that hash. Another hash: nothing is written at all.
"""

import hashlib
import io
import os
import re
import secrets
import uuid

from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError
from django.core.validators import validate_email
from django.db import connection, transaction
from django.utils import timezone

from bitcafe.models import Change
from bitcafe.sso import AGENT_DOMAIN, onboard, person
from plane.db.models import (
    Page,
    Profile,
    Project,
    ProjectIdentifier,
    ProjectMember,
    ProjectPage,
    State,
    User,
    Workspace,
    WorkspaceMember,
)
from plane.db.models.api import APIToken
from plane.db.models.state import DEFAULT_STATES
from plane.license.models import Instance, InstanceAdmin
from plane.utils.constants import RESTRICTED_WORKSPACE_SLUGS

ADMIN, MEMBER = 20, 15
LOGIN = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
KEY = re.compile(r"[A-Z][A-Z0-9]{0,11}")
SLUG = re.compile(r"[a-zA-Z0-9_-]{1,48}")  # as Plane's own WorkSpaceSerializer allows
TOKEN_LABEL = "bitcafe"  # only names new keys: every active key of an agent counts, whatever its label


def membership(model, role, **where):
    row, created = model.objects.get_or_create(**where, defaults={"role": role})
    if not created and (not row.is_active or row.role < role):
        row.is_active, row.role = True, max(row.role, role)
        row.save(update_fields=["is_active", "role"])
    return row


def _clear_instance_cache():
    try:
        if hasattr(cache, "delete_pattern"):
            cache.delete_pattern("*/api/instances/*")
        else:
            cache.delete_many(["/api/instances/", "/api/instances/admins/"])
    except Exception:
        pass


def setup_instance(name, owner):
    if connection.vendor == "postgresql":
        with connection.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext('bitcafe_admin.instance'))")
    app_version = os.environ.get("APP_VERSION", "").strip()
    version = app_version[1:] if app_version[:1] == "v" and app_version[1:2].isdigit() else app_version
    inst = Instance.objects.select_for_update().first()
    if inst is None:
        inst = Instance.objects.create(
            instance_name=name,
            instance_id=secrets.token_hex(12),
            current_version=version,
            latest_version=version,
            last_checked_at=timezone.now(),
            is_test=os.environ.get("IS_TEST", "0") == "1",
            is_setup_done=True,
            is_signup_screen_visited=True,
            is_telemetry_enabled=False,
            is_support_required=False,
        )
    else:
        inst.instance_name = name
        inst.is_setup_done = True
        inst.is_signup_screen_visited = True
        inst.is_telemetry_enabled = False
        inst.is_support_required = False
        inst.save(
            update_fields=[
                "instance_name",
                "is_setup_done",
                "is_signup_screen_visited",
                "is_telemetry_enabled",
                "is_support_required",
                "updated_at",
            ]
        )
    ia, created = InstanceAdmin.all_objects.select_for_update().get_or_create(
        instance=inst,
        user=owner,
        defaults={"role": ADMIN, "is_verified": True},
    )
    if not created and (ia.deleted_at is not None or ia.role < ADMIN or not ia.is_verified):
        ia.deleted_at = None
        ia.role = max(ia.role, ADMIN)
        ia.is_verified = True
        ia.save(update_fields=["deleted_at", "role", "is_verified", "updated_at"])
    _clear_instance_cache()
    transaction.on_commit(_clear_instance_cache)


def deliver(stream, text):
    """Write all of text or raise: a short write to a file or pipe is retried, and a stalled one is an error."""
    stream.flush()
    try:
        fd = stream.fileno()
    except (AttributeError, OSError, io.UnsupportedOperation):  # an in-memory stream (tests) takes it whole
        stream.write(text)
        stream.flush()
        return
    data = text.encode()
    while data:
        n = os.write(fd, data)
        if n <= 0:
            raise OSError("stdout took no bytes")
        data = data[n:]


def text_hash(page):
    return hashlib.sha256(page.description_html.encode()).hexdigest()[:12]


class Command(BaseCommand):
    help = __doc__

    def add_arguments(self, parser):
        sub = parser.add_subparsers(dest="cmd", required=True)
        w = sub.add_parser("workspace")
        w.add_argument("slug")
        w.add_argument("name")
        w.add_argument("owner_email")
        p = sub.add_parser("project")
        p.add_argument("slug")
        p.add_argument("key")
        p.add_argument("name")
        a = sub.add_parser("agent")
        a.add_argument("slug")
        a.add_argument("login")
        a.add_argument("--project", action="append", default=[])
        a.add_argument("--token", action="store_true")
        a.add_argument("--rotate", action="store_true")
        a.add_argument("--retire-old", action="store_true")
        c = sub.add_parser("claim")
        c.add_argument("slug")
        c.add_argument("pages", nargs="*", metavar="page:hash")

    def handle(self, *args, cmd, **o):
        with transaction.atomic():
            getattr(self, cmd)(**{k: v for k, v in o.items() if k in self.ARGS[cmd]})

    ARGS = {
        "workspace": ("slug", "name", "owner_email"),
        "project": ("slug", "key", "name"),
        "agent": ("slug", "login", "project", "token", "rotate", "retire_old"),
        "claim": ("slug", "pages"),
    }

    def workspace(self, slug, name, owner_email):
        if not SLUG.fullmatch(slug) or slug in RESTRICTED_WORKSPACE_SLUGS:
            raise CommandError("slug is letters, digits, - and _, and not one Plane reserves")
        try:
            validate_email(owner_email.strip())
        except ValidationError:
            raise CommandError(f"{owner_email!r} is not an email address") from None
        owner = person(owner_email.strip().lower())
        if owner is None:
            raise CommandError(f"{owner_email} may not own a workspace (a bot, an agent or deactivated)")
        ws, made = Workspace.objects.select_for_update().get_or_create(
            slug=slug, defaults={"name": name, "owner": owner}
        )
        if ws.owner_id != owner.id:
            raise CommandError(f"workspace {slug} is owned by someone else: nothing changed")
        profile = Profile.objects.filter(user=owner).first()
        if made and profile and not profile.is_onboarded:  # person() ran before the workspace existed
            onboard(profile, ws)
            profile.save()
        membership(WorkspaceMember, ADMIN, workspace=ws, member=owner)
        setup_instance(name, owner)
        self.stderr.write(f"workspace {ws.slug}: owner {owner.email}")

    def project(self, slug, key, name):
        if not KEY.fullmatch(key.upper()):
            raise CommandError("KEY is a team key: a letter, then letters or digits, at most 12")
        ws = self.ws(slug)
        project = Project.objects.filter(workspace=ws, identifier=key.upper()).first()
        if project is None:
            project = Project.objects.create(workspace=ws, name=name, identifier=key.upper())
            ProjectIdentifier.objects.create(name=project.identifier, project=project, workspace=ws)
            State.objects.bulk_create(
                State(
                    name=s["name"],
                    color=s["color"],
                    project=project,
                    sequence=s["sequence"],
                    workspace=ws,
                    group=s["group"],
                    default=s.get("default", False),
                )
                for s in DEFAULT_STATES
            )
        membership(ProjectMember, ADMIN, workspace=ws, project=project, member=ws.owner)
        self.stderr.write(f"project {project.identifier} in {ws.slug}")

    def agent(self, slug, login, project, token, rotate, retire_old):
        if not LOGIN.fullmatch(login):
            raise CommandError("login is lowercase letters, digits, . _ -")
        ws = self.ws(slug)
        email = f"{login}@{AGENT_DOMAIN}"
        user = User.objects.select_for_update().filter(email=email).first()  # one key change at a time per agent
        if retire_old:  # only ends keys: never makes the account, nor makes or reactivates a membership
            if user is None or token:
                raise CommandError("--retire-old is on its own, for an agent that exists")
            tokens = APIToken.objects.filter(user=user, is_active=True)
            newest = tokens.order_by("-created_at").first()
            n = tokens.exclude(pk=newest.pk).update(is_active=False) if newest else 0
            self.stderr.write(f"agent {login}: {n} older key(s) ended")
            return
        if user is None:
            user = User(email=email, username=uuid.uuid4().hex, display_name=login, first_name=login)
            user.set_unusable_password()
            user.save()
            Profile.objects.create(user=user, is_onboarded=True, last_workspace_id=ws.id)
        elif not user.is_active:
            raise CommandError(f"{email} is deactivated: reactivate it in Plane first")
        elif user.has_usable_password() or Workspace.objects.filter(owner=user).exists():
            raise CommandError(f"{email} has a password or owns a workspace: not an agent account, left alone")
        membership(WorkspaceMember, MEMBER, workspace=ws, member=user)
        for key in project:
            p = Project.objects.filter(workspace=ws, identifier=key.upper()).first()
            if p is None:
                raise CommandError(f"no project {key.upper()} in {slug}")
            membership(ProjectMember, MEMBER, workspace=ws, project=p, member=user)
        self.stderr.write(f"agent {login}: {email} in {ws.slug} {' '.join(k.upper() for k in project)}".rstrip())
        if token:
            if APIToken.objects.filter(user=user, is_active=True).exists() and not rotate:
                raise CommandError(f"{login} has a key already: pass --rotate to add a new one")
            key = APIToken.objects.create(user=user, workspace=ws, label=TOKEN_LABEL, user_type=0)
            deliver(getattr(self.stdout, "_out", self.stdout), key.token + "\n")  # raises: the key rolls back
            if rotate:
                self.stderr.write(f"once the new key is in place: agent {slug} {login} --retire-old")

    def claim(self, slug, pages):
        here = Page.objects.filter(workspace=self.ws(slug))
        for page in () if pages else here.select_related("owned_by", "updated_by").order_by("name"):
            who = [u.email if u else "-" for u in (page.owned_by, page.updated_by)]
            logged = "in the log" if Change.objects.filter(entity=page.id).exists() else ""
            self.stdout.write("  ".join([f"{page.id}:{text_hash(page)}", *who, page.name, logged]).rstrip())
        for name in pages:
            pk, _, seen = name.partition(":")
            try:
                page = here.select_for_update().get(pk=pk)
            except (Page.DoesNotExist, ValidationError):
                raise CommandError(f"no page {pk}: nothing written") from None
            place = ProjectPage.objects.filter(page=page).order_by("created_at").first()
            if text_hash(page) != seen or place is None or Change.objects.filter(entity=page.id).exists():
                raise CommandError(f"{pk} ({page.name}) has another text by now, or is in the log: nothing written")
            text = page.description_html
            what = {"kind": Change.PAGE, "field": Change.TEXT, "verb": "claim", "before": text, "after": text}
            why = "written by agents before the log began; read and claimed by hand"
            Change.objects.create(run="claim", why=why, entity=page.id, project=place.project_id, **what)
            self.stderr.write(f"agents': {page.name}")

    def ws(self, slug):
        ws = Workspace.objects.filter(slug=slug).first()
        if ws is None:
            raise CommandError(f"no workspace {slug}: run `workspace` first")
        return ws
