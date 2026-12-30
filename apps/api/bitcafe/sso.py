# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Single sign-in: the person Pangolin (auth.bitcafe.si) signed in is the person signed in to Plane.

Only bitcafe/proxy/Caddyfile's gate listener sets X-Bitcafe-Gate (the secret from BITCAFE_GATE_SECRET),
and only Pangolin's Newt connector can reach that listener (systemd/plane's nft fence in whiteboard).
Badger drops client-sent Remote-* headers and sets Remote-Email only for a signed-in session, so a
request that carries the gate secret names its person in Remote-Email. Every other listener deletes
both headers. Without BITCAFE_GATE_SECRET this middleware does nothing.

A GET or HEAD from the gate signs the person in (creating the Plane user on first visit, as a member of
BITCAFE_WORKSPACE_SLUG's workspace). A session that names someone else is signed out on any method.
Bots, agents, deactivated accounts and requests with no person are refused.

With BITCAFE_PEOPLE_FILE the workspace's own list says who gets in and as what: admin, member or viewer, Plane's
guest. It is {"workspace": W, "people": [{"email", "name", "role"}]}, taken whole or not at all (read_people).
It is looked at on every request, and it wins over a role set by hand in Plane. People join every open project; a
viewer reads all of it and changes nothing but their own settings (Plane itself lets a guest comment). When the
list cannot be used, only those who are workspace admins in Plane already get in. The list also holds for a
person's session that comes without the gate: Plane's live editor asks and saves with the session cookie alone.
It holds for a person's API key as for their session. A new list is also applied whole, once: whoever is not on it
leaves the workspace.
"""

import hmac
import json
import logging
import os
import re
import uuid
from datetime import timedelta

from django.conf import settings
from django.contrib.auth import BACKEND_SESSION_KEY, HASH_SESSION_KEY, SESSION_KEY, logout
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import DatabaseError, IntegrityError, transaction
from django.db.models import Q
from django.http import HttpResponseForbidden, JsonResponse
from django.utils import timezone

from plane.authentication.utils.login import user_login
from plane.db.models import Profile, Project, ProjectMember, User, Workspace, WorkspaceMember
from plane.db.models.api import APIToken
from plane.db.models.session import SessionStore

log = logging.getLogger("plane.api")

GATE_HEADER = "HTTP_X_BITCAFE_GATE"
EMAIL_HEADER = "HTTP_REMOTE_EMAIL"
NAME_HEADER = "HTTP_REMOTE_NAME"
ADMIN, MEMBER, GUEST = 20, 15, 5
ROLES = {"admin": ADMIN, "member": MEMBER, "viewer": GUEST}
OPEN = 2  # a project everyone in the workspace may see (ProjectNetwork.PUBLIC)
ME = "/api/users/me/"  # the web app asks for it on every load
# what a viewer may change: their own profile, how they look at things, what they have read, and signing out
OWN = re.compile(
    r"/auth/|/api/users/me/(?!workspaces/)|/api/workspaces/(.+/user-properties/$|[^/]+/users/notifications/)"
)
EMAIL = re.compile(r"[a-z0-9_%+-]+(\.[a-z0-9_%+-]+)*@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?")
NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
EMAIL_MAX = User._meta.get_field("email").max_length
AGENT_DOMAIN = "agents.bitcafe.invalid"  # bitcafe_admin's agents sign in with their API key only, never here
AGENT_SESSION = "bitcafe_agent"  # the mark on a session that agent_session gave out
# what Plane's live server asks with a session to open and save a page (apps/live/src/services), and so all that this
# one is for; exporting a page as PDF asks for more, and is not for agents
_PAGE = r"/api/workspaces/[^/]+/projects/[^/]+/pages/[^/]+/"
_ACCESS = r"/api/workspaces/[^/]+/pages/[^/]+/live-access/"
LIVE_ASKS = {
    "GET": re.compile(rf"/api/users/me/|{_ACCESS}|{_PAGE}|{_PAGE}description/|{_PAGE}mentions/"),
    "PATCH": re.compile(rf"{_PAGE}|{_PAGE}description/"),
}


def gate_email(request):
    """The email the gate vouches for, None if the request did not come through the gate, or "" if it
    came through the gate without a usable email (a Pangolin share link or access token)."""
    secret = os.environ.get("BITCAFE_GATE_SECRET", "")
    sent = request.META.get(GATE_HEADER, "")
    if not secret or not hmac.compare_digest(sent.encode(), secret.encode()):
        return None
    email = request.META.get(EMAIL_HEADER, "").strip().lower()
    try:
        validate_email(email)
    except ValidationError:
        return ""
    return email if len(email) <= EMAIL_MAX else ""


def _no_constant(word):
    raise ValueError(f"{word} is not JSON")


def read_people(text, workspace):
    """{email: role} of a list; ValueError when any part of it is not right."""
    data = json.loads(text, parse_constant=_no_constant)
    if not isinstance(data, dict) or data.get("workspace") != workspace or not workspace:
        raise ValueError(f"it is not the list of {workspace or 'any workspace: BITCAFE_PEOPLE_WORKSPACE is not set'}")
    if not isinstance(data.get("people"), list):
        raise ValueError("people is not a list")
    roles, names = {}, set()
    for p in data["people"]:
        email, name, role = (p.get(k) if isinstance(p, dict) else None for k in ("email", "name", "role"))
        if not isinstance(email, str) or len(email) > 254 or not EMAIL.fullmatch(email) or email in roles:
            raise ValueError("an email is missing, wrong or there twice")
        if not isinstance(name, str) or not NAME.fullmatch(name) or name in names:
            raise ValueError("a name is missing, wrong or there twice")
        if not isinstance(role, str) or role not in ROLES:
            raise ValueError("a role is not admin, member or viewer")
        names.add(name)
        roles[email] = ROLES[role]
    if ADMIN not in roles.values():
        raise ValueError("nobody is admin")
    return roles


_people = {"key": None, "roles": None, "error": None, "applied": None}  # the list as last read, by this process


def people(path):
    """{email: role} of the list now, or None when it cannot be used."""
    workspace = os.environ.get("BITCAFE_PEOPLE_WORKSPACE", "")
    try:
        s = os.stat(path)
        key = (path, workspace, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
        if key != _people["key"]:
            with open(path, "rb") as f:
                _people.update(roles=_read(f.read(), workspace), key=key, error=None)
        return _people["roles"]
    except OSError as e:  # tried again on the next request; said once
        if _people["error"] != e.errno:
            log.error("bitcafe sign-in: people list not read (%s), only Plane's workspace admins get in", e.strerror)
        _people.update(key=None, error=e.errno)
        return None


def _read(data, workspace):
    try:
        return read_people(data.decode(), workspace)
    except (ValueError, RecursionError) as e:
        odd = (json.JSONDecodeError, UnicodeDecodeError, RecursionError)
        why = "not JSON in UTF-8" if isinstance(e, odd) else e
        log.error("bitcafe sign-in: people list not used (%s), only Plane's workspace admins get in", why)
        return None


def the_workspace():
    slug = os.environ.get("BITCAFE_WORKSPACE_SLUG", "")
    return Workspace.objects.filter(slug=slug).first() if slug else None


def humans():
    return User.objects.filter(is_bot=False).exclude(email__endswith="@" + AGENT_DOMAIN)


def apply_list():
    """Once per new list and process: Plane's memberships follow it whole, also for people who never come by.
    Whoever is not on it leaves, and a changed role is changed."""
    path = os.environ.get("BITCAFE_PEOPLE_FILE", "")
    if not path or people(path) is None or _people["applied"] == _people["key"]:
        return
    workspace = the_workspace()
    if workspace is None:
        return
    try:
        with transaction.atomic():
            Workspace.objects.select_for_update().get(pk=workspace.pk)
            # read again now that nobody else writes: whoever comes last has the newest list
            roles, key = people(path), _people["key"]
            if roles is None:
                return
            here = WorkspaceMember.objects.filter(workspace=workspace)
            joined = ProjectMember.objects.filter(workspace=workspace)
            among = Q(id__in=here.values("member_id")) | Q(id__in=joined.values("member_id"))
            listed = [
                (pk, roles.get((email or "").lower()))
                for pk, email in humans().filter(among).values_list("id", "email")
            ]
            gone = [pk for pk, role in listed if role is None]
            ends = []
            for rows, where in ((here, "workspace_id"), (joined, "project_id")):
                rows = rows.filter(member__in=gone, is_active=True)
                ends += [(where, *row) for row in rows.values_list("member_id", where, "role")]
                rows.update(is_active=False)
            for new in ROLES.values():
                changed = here.filter(member__in=[pk for pk, role in listed if role == new]).exclude(role=new)
                changed = list(changed.values_list("member_id", flat=True))
                for rows in (here, joined):
                    rows.filter(member__in=changed).update(role=new)
            if GUEST in roles.values():
                open_projects(workspace).filter(guest_view_all_features=False).update(guest_view_all_features=True)
    except DatabaseError as e:  # the next request tries again; who gets in does not depend on it
        log.error("bitcafe sign-in: people list not applied to Plane's members: %s", type(e).__name__)
        return
    _people["applied"] = key
    for where, user, pk, role in ends:  # enough to put a list right that was short by mistake
        log.warning(
            "bitcafe sign-in: not on the people list, membership ended: user %s, %s %s, role %s", user, where, pk, role
        )


def key_owner(request):
    """The email of the person whose API key this request carries; "" for no key, an agent's or a bot's."""
    key = request.headers.get("X-Api-Key", "")
    if not key or not os.environ.get("BITCAFE_PEOPLE_FILE", ""):
        return ""
    keys = APIToken.objects.filter(token=key, user__in=humans())
    return (keys.values_list("user__email", flat=True).first() or "").lower()


def open_projects(workspace):
    return Project.objects.filter(workspace=workspace, network=OPEN, archived_at__isnull=True)


def listed_role(email):
    """(may this person in, their role by the list; None: the list says nothing about roles)."""
    path = os.environ.get("BITCAFE_PEOPLE_FILE", "")
    if not path:
        return True, None
    roles = people(path)
    if roles is not None:
        return email in roles, roles.get(email)
    admins = WorkspaceMember.objects.filter(workspace=the_workspace(), role=ADMIN, is_active=True)
    return admins.filter(member__email=email).exists(), None


def settle(user, role, every_project):
    """Give the person the list's role in the workspace; on a change, or when asked, in its open projects too."""
    workspace = the_workspace()
    if workspace is None:
        return
    where = {"workspace": workspace, "member": user}
    changed = not WorkspaceMember.objects.filter(**where, role=role, is_active=True).exists()
    if not changed and not every_project:
        return
    joined = ProjectMember.objects.filter(**where)
    projects = open_projects(workspace)

    def todo():
        missing = ~Q(id__in=joined.values("project_id"))
        if role == GUEST:  # without this a guest sees only the work items they made
            missing |= Q(guest_view_all_features=False)
        return projects.filter(missing)

    if not changed and not todo().exists():
        return
    with transaction.atomic():
        Workspace.objects.select_for_update().get(pk=workspace.pk)  # the same lock first as apply_list
        role = listed_role(user.email.lower())[1]  # the list may be a newer one by now
        if role is None:
            return
        row, made = WorkspaceMember.objects.get_or_create(**where, defaults={"role": role})
        if made or row.role != role or not row.is_active:
            WorkspaceMember.objects.filter(**where).update(role=role, is_active=True)
            joined.update(role=role)  # a secret project they were taken out of stays shut
            joined.filter(project__in=projects).update(is_active=True)
        for project in todo().select_for_update():
            ProjectMember.objects.get_or_create(project=project, member=user, defaults={"role": role})
        if role == GUEST:
            projects.filter(guest_view_all_features=False).update(guest_view_all_features=True)


def finish(user):
    """An account from before the list: Plane's welcome pages would ask it to make or join a workspace."""
    profile = Profile.objects.filter(user=user, is_onboarded=False).first()
    workspace = the_workspace() if profile else None
    if workspace:
        onboard(profile, workspace)
        profile.save()


def may_sign_in(user):
    return user.is_active and not user.is_bot and not user.email.endswith("@" + AGENT_DOMAIN)


def is_agent(user):
    return user.is_authenticated and user.email.endswith("@" + AGENT_DOMAIN)


def agent_session(user):
    """The key of a session for an agent, for Plane's live server, which takes no API key. It ends after five minutes,
    used or not, and opens only what the live server asks. The list is about people, so a session with this mark goes
    on without the gate; no sign-in ever sets the mark."""
    if not is_agent(user):
        raise ValueError("only an agent gets one")
    session = SessionStore()
    session[SESSION_KEY] = str(user.pk)
    session[BACKEND_SESSION_KEY] = settings.AUTHENTICATION_BACKENDS[0]
    session[HASH_SESSION_KEY] = user.get_session_auth_hash()
    session[AGENT_SESSION] = True
    session.set_expiry(timezone.now() + timedelta(minutes=5))  # a moment, not a length: using it does not renew it
    session.save()
    return session.session_key


def _new_user(email, name):
    first, _, last = name.strip().partition(" ")
    user = User(email=email, username=uuid.uuid4().hex, first_name=first[:255], last_name=last[:255])
    user.set_password(uuid.uuid4().hex)  # never shown: there is no password sign-in behind the gate
    user.is_password_autoset = True
    user.is_email_verified = True
    user.save()
    profile = Profile(user=user)
    workspace = the_workspace()
    if workspace:
        WorkspaceMember.objects.create(workspace=workspace, member=user, role=MEMBER)
        onboard(profile, workspace)
    profile.save()
    return user


def onboard(profile, workspace):
    """Skip Plane's onboarding: the person lands in the workspace (the caller saves the profile)."""
    profile.is_onboarded = True
    profile.last_workspace_id = workspace.id
    profile.onboarding_step = dict.fromkeys(profile.onboarding_step, True)


def person(email, name=""):
    """The Plane user for this email, created on first visit. None if the account may not sign in."""
    email = email.strip().lower()
    if email.endswith("@" + AGENT_DOMAIN):
        return None  # never created here: bitcafe_admin makes agents, with no password
    user = User.objects.filter(email=email).first()
    if user is None:
        try:
            with transaction.atomic():
                user = _new_user(email, name)
        except IntegrityError:  # the same person's first two requests raced; the other one created it
            user = User.objects.filter(email=email).first()
    if user is None or not may_sign_in(user):
        return None
    return user


def is_live(request):
    """The live editor asks here whether its person may read a page, and whether they may write to it."""
    return request.path.endswith("/live-access/")


def not_for(request, allowed, role):
    """The answer to somebody the list keeps out, or keeps from writing; None: go on."""
    if not allowed:
        return HttpResponseForbidden("bitcafe sign-in: this account has no access here. Ask an admin for it.")
    writes = request.method not in ("GET", "HEAD", "OPTIONS")
    mine = OWN.match(request.path) and (request.method != "DELETE" or "/users/notifications/" in request.path)
    if role == GUEST and (writes and not mine or is_live(request) and request.GET.get("action") == "edit"):
        return JsonResponse({"error": "You can read here, not change anything. Ask an admin for more."}, status=403)
    return None


class GateSignIn:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        apply_list()
        if (owner := key_owner(request)) and (no := not_for(request, *listed_role(owner))):
            return no
        email = gate_email(request)
        # "instances" paths carry god-mode's own session (plane SessionMiddleware); the gate never signs in there
        if "instances" in request.path:
            return self.get_response(request)
        if email is None:
            if not request.user.is_authenticated:
                return self.get_response(request)
            if request.session.get(AGENT_SESSION):
                asks = LIVE_ASKS.get(request.method)
                if is_agent(request.user) and asks and asks.fullmatch(request.path):
                    return self.get_response(request)
                return HttpResponseForbidden("bitcafe sign-in: this session is for the live editor only")
            return self.let_in(request, *listed_role(request.user.email))
        allowed, role = listed_role(email) if email else (True, None)
        signed_in = request.user.is_authenticated
        if allowed and signed_in and request.user.email == email and may_sign_in(request.user):
            return self.let_in(request, allowed, role)
        if signed_in:
            logout(request)
        elif request.session.get("_auth_user_id"):  # a session whose account Django no longer accepts (deactivated)
            request.session.flush()
        if not email:
            return HttpResponseForbidden("bitcafe sign-in: no person on this request")
        if no := not_for(request, allowed, role):
            return no
        page = request.method in ("GET", "HEAD")  # only a page load signs in
        user = person(email, request.META.get(NAME_HEADER, "")) if page else User.objects.filter(email=email).first()
        if not page and user is None:
            return self.get_response(request)  # goes on signed out; their first page load creates them
        if user is None or not may_sign_in(user):
            return HttpResponseForbidden("bitcafe sign-in: this account may not sign in")
        if role is not None:
            settle(user, role, True)
            finish(user)
        if page:
            user_login(request, user, is_app=True)
        return self.get_response(request)

    def let_in(self, request, allowed, role):
        """Somebody with a session: as the list has it now."""
        if no := not_for(request, allowed, role):
            return no
        if role is not None:
            settle(request.user, role, request.path == ME)
            if request.path == ME:
                finish(request.user)
        response = self.get_response(request)
        if role == GUEST and is_live(request) and response.status_code == 200:
            # Plane lets a guest write to a page they own
            return JsonResponse({**json.loads(response.content), "read_only": True})
        return response
