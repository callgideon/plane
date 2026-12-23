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
"""

import hmac
import os
import uuid

from django.contrib.auth import logout
from django.core.exceptions import ValidationError
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.http import HttpResponseForbidden

from plane.authentication.utils.login import user_login
from plane.db.models import Profile, User, Workspace, WorkspaceMember

GATE_HEADER = "HTTP_X_BITCAFE_GATE"
EMAIL_HEADER = "HTTP_REMOTE_EMAIL"
NAME_HEADER = "HTTP_REMOTE_NAME"
MEMBER = 15
EMAIL_MAX = User._meta.get_field("email").max_length
AGENT_DOMAIN = "agents.bitcafe.invalid"  # bitcafe_admin's agents sign in with their API key only, never here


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


def may_sign_in(user):
    return user.is_active and not user.is_bot and not user.email.endswith("@" + AGENT_DOMAIN)


def _new_user(email, name):
    first, _, last = name.strip().partition(" ")
    user = User(email=email, username=uuid.uuid4().hex, first_name=first[:255], last_name=last[:255])
    user.set_password(uuid.uuid4().hex)  # never shown: there is no password sign-in behind the gate
    user.is_password_autoset = True
    user.is_email_verified = True
    user.save()
    profile = Profile(user=user)
    slug = os.environ.get("BITCAFE_WORKSPACE_SLUG", "")
    workspace = Workspace.objects.filter(slug=slug).first() if slug else None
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


class GateSignIn:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        email = gate_email(request)
        # "instances" paths carry god-mode's own session (plane SessionMiddleware); the gate never signs in there
        if email is None or "instances" in request.path:
            return self.get_response(request)
        signed_in = request.user.is_authenticated
        if signed_in and request.user.email == email and may_sign_in(request.user):
            return self.get_response(request)
        if signed_in:
            logout(request)
        elif request.session.get("_auth_user_id"):  # a session whose account Django no longer accepts (deactivated)
            request.session.flush()
        if not email:
            return HttpResponseForbidden("bitcafe sign-in: no person on this request")
        page = request.method in ("GET", "HEAD")  # only a page load signs in
        user = person(email, request.META.get(NAME_HEADER, "")) if page else User.objects.filter(email=email).first()
        if not page and user is None:
            return self.get_response(request)  # goes on signed out; their first page load creates them
        if user is None or not may_sign_in(user):
            return HttpResponseForbidden("bitcafe sign-in: this account may not sign in")
        if page:
            user_login(request, user, is_app=True)
        return self.get_response(request)
