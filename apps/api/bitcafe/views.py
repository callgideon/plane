# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""bitcafe's API: work item links to hub2, and Pages, for agents (X-Api-Key) and the web app (session).

Only active project admins and members reach these endpoints: guests do not, because what a guest may see of a
project depends on settings these views do not repeat.
"""

import re

from django.db import transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework.authentication import SessionAuthentication
from rest_framework.exceptions import ParseError
from rest_framework.permissions import BasePermission
from rest_framework.response import Response
from rest_framework.views import APIView

from bitcafe import hub
from bitcafe.models import Change, IssueHubLink
from bitcafe.sso import is_agent
from plane.authentication.session import BaseSessionAuthentication
from plane.api.middleware.api_authentication import APIKeyAuthentication
from plane.api.rate_limit import ApiKeyRateThrottle
from plane.app.serializers import PageSerializer
from plane.bgtasks.page_transaction_task import page_transaction
from plane.db.models import Issue, Page, ProjectMember, WorkspaceMember
from plane.db.models.project import ROLE
from plane.utils.exception_logger import log_exception

WRITERS = (ROLE.ADMIN.value, ROLE.MEMBER.value)
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}")


def memberships(request, slug):
    # a deleted project or workspace keeps its member rows until a background task removes them: they grant nothing
    return ProjectMember.objects.filter(
        member=request.user,
        workspace__slug=slug,
        is_active=True,
        role__in=WRITERS,
        project__deleted_at__isnull=True,
        workspace__deleted_at__isnull=True,
    )


class ProjectWriter(BasePermission):
    def has_permission(self, request, view):
        if not request.user.is_authenticated:
            return False
        project_id = view.kwargs.get("project_id")
        return project_id is None or memberships(request, view.kwargs["slug"]).filter(project_id=project_id).exists()


class Base(APIView):
    authentication_classes = [APIKeyAuthentication, SessionAuthentication]
    permission_classes = [ProjectWriter]

    def get_throttles(self):
        return [ApiKeyRateThrottle()] if isinstance(self.request.successful_authenticator, APIKeyAuthentication) else []

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        if not isinstance(request.data, dict):  # a JSON array or scalar; form bodies are QueryDicts
            raise ParseError("the body must be a JSON object")


def link_json(link):
    return {"id": str(link.id), "kind": link.kind, "ref": link.ref, "created_at": link.created_at.isoformat()}


class IssueHubLinks(Base):
    def issue(self, slug, project_id, issue_id):
        return get_object_or_404(Issue.objects, pk=issue_id, project_id=project_id, workspace__slug=slug)

    def get(self, request, slug, project_id, issue_id):
        issue = self.issue(slug, project_id, issue_id)
        return Response([link_json(link) for link in issue.hub_links.order_by("kind", "ref")])

    def post(self, request, slug, project_id, issue_id):
        issue = self.issue(slug, project_id, issue_id)
        kind, ref = request.data.get("kind"), request.data.get("ref")
        if kind not in (IssueHubLink.TASK, IssueHubLink.AGENT):
            return Response({"error": "kind must be task or agent"}, status=400)
        if not isinstance(ref, str) or not REF.fullmatch(ref):
            return Response({"error": "ref must be a hub2 task key or agent login"}, status=400)
        link, created = IssueHubLink.objects.get_or_create(
            issue=issue, kind=kind, ref=ref, defaults={"created_by": request.user}
        )
        return Response(link_json(link), status=201 if created else 200)


class IssueHubLinkDetail(Base):
    def delete(self, request, slug, project_id, issue_id, pk):
        link = get_object_or_404(
            IssueHubLink,
            pk=pk,
            issue_id=issue_id,
            issue__deleted_at__isnull=True,
            issue__project_id=project_id,
            issue__workspace__slug=slug,
        )
        link.delete()
        return Response(status=204)


class HubLinkLookup(Base):
    """The work items linked to one hub2 task or agent, in the projects this person may write."""

    def get(self, request, slug):
        kind, ref = request.query_params.get("kind"), request.query_params.get("ref")
        if kind not in (IssueHubLink.TASK, IssueHubLink.AGENT) or not ref:
            return Response({"error": "kind (task or agent) and ref are required"}, status=400)
        links = (
            IssueHubLink.objects.filter(kind=kind, ref=ref, issue__deleted_at__isnull=True, issue__workspace__slug=slug)
            .filter(issue__project_id__in=memberships(request, slug).values("project_id"))
            .select_related("issue__project")
            .order_by("issue__project__identifier", "issue__sequence_id")
        )
        return Response(
            [
                {
                    **link_json(link),
                    "work_item": {
                        "id": str(link.issue.id),
                        "project_id": str(link.issue.project_id),
                        "key": f"{link.issue.project.identifier}-{link.issue.sequence_id}",
                        "name": link.issue.name,
                    },
                }
                for link in links
            ]
        )


def pages(request, slug, project_id):
    return Page.objects.filter(
        Q(owned_by=request.user) | Q(access=0),
        workspace__slug=slug,
        projects__id=project_id,
        project_pages__deleted_at__isnull=True,
        archived_at__isnull=True,
    ).distinct()


def page_json(page, body=False):
    out = {
        "id": str(page.id),
        "name": page.name,
        "access": page.access,
        "owned_by": str(page.owned_by_id),
        "created_at": page.created_at.isoformat(),
        "updated_at": page.updated_at.isoformat(),
    }
    if body:
        out["description_html"] = page.description_html
    return out


class Pages(Base):
    def get(self, request, slug, project_id):
        return Response([page_json(p) for p in pages(request, slug, project_id).order_by("-updated_at")])

    def post(self, request, slug, project_id):
        return Response(page_json(self.make(request, project_id), body=True), status=201)

    @staticmethod
    def make(request, project_id):
        html = request.data.get("description_html", "<p></p>")
        serializer = PageSerializer(
            data={"name": request.data.get("name", ""), "access": request.data.get("access", 0)},
            context={
                "project_id": project_id,
                "owned_by_id": request.user.id,
                "description_json": {},
                "description_binary": None,  # Plane's live server builds the document from the HTML on first open
                "description_html": html,
            },
        )
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():  # the page, its project row and the log's, or none of them
            page = serializer.save()
            if is_agent(request.user):
                Change.objects.create(
                    actor=request.user,
                    run=Change.run_of(request.user, request.data),
                    why=str(request.data.get("why") or ""),
                    kind=Change.PAGE,
                    entity=page.id,
                    project=project_id,
                    field=Change.TEXT,
                    verb="new",
                    after=page.description_html,
                )
        try:  # mentions and versions; losing them beats a 500 that invites a retry and a duplicate page
            page_transaction.delay(
                new_description_html=page.description_html, old_description_html=None, page_id=str(page.id)
            )
        except Exception as e:  # noqa: BLE001
            log_exception(e)
        return page


class PageDetail(Base):
    def get(self, request, slug, project_id, page_id):
        return Response(page_json(get_object_or_404(pages(request, slug, project_id), pk=page_id), body=True))


class WorkspaceMemberOnly(BasePermission):
    """A signed-in person (session) who is an active admin or member of the workspace; guests and keys are not."""

    def has_permission(self, request, view):
        return (
            request.user.is_authenticated
            and WorkspaceMember.objects.filter(
                member=request.user,
                workspace__slug=view.kwargs["slug"],
                workspace__deleted_at__isnull=True,
                is_active=True,
                role__gte=15,
            ).exists()
        )


class HubBase(APIView):
    # People only, through Plane's own origin-checked session: agents call hub2 with their own keys, not through here.
    authentication_classes = [BaseSessionAuthentication]
    permission_classes = [WorkspaceMemberOnly]


class HubSpaces(HubBase):
    def get(self, request, slug):
        try:
            return Response({"spaces": hub.spaces(request.user.email)})
        except OSError:
            log_exception(RuntimeError("bitcafe hub: the people file could not be read"))
            return Response({"error": "hub_key", "message": "the hub's people file could not be read"}, status=503)


class HubOp(HubBase):
    def post(self, request, slug, op):
        if not isinstance(request.data, dict):
            return Response({"error": "body", "message": "the body must be a JSON object"}, status=400)
        try:
            return Response(hub.call(request.user.email, op, request.data))
        except hub.HubError as e:
            return Response({"error": e.error, "message": e.message}, status=e.status)
        except OSError:  # the people file or a key file could not be read
            log_exception(RuntimeError("bitcafe hub: the people file or a key file could not be read"))
            return Response({"error": "hub_key", "message": "your hub key could not be read"}, status=503)
