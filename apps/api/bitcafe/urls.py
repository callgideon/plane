# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Mounted under /api/v1/ (one seam line in plane/urls.py), next to Plane's own v1 API."""

from django.urls import path

from bitcafe import changes, views

P = "workspaces/<str:slug>/projects/<uuid:project_id>"
urlpatterns = [
    path(f"{P}/work-items/<uuid:issue_id>/hub-links/", views.IssueHubLinks.as_view()),
    path(f"{P}/work-items/<uuid:issue_id>/hub-links/<uuid:pk>/", views.IssueHubLinkDetail.as_view()),
    path("workspaces/<str:slug>/hub-links/", views.HubLinkLookup.as_view()),
    path(f"{P}/pages/", views.Pages.as_view()),
    path(f"{P}/pages/<uuid:page_id>/", views.PageDetail.as_view()),
    path("workspaces/<str:slug>/keep/<str:op>/", changes.Keep.as_view()),
    path("workspaces/<str:slug>/bitcafe-hub/", views.HubSpaces.as_view()),
    path("workspaces/<str:slug>/bitcafe-hub/<str:op>/", views.HubOp.as_view()),
]
