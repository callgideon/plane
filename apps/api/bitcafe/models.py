# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""A Plane work item's links to hub2: the hub2 tasks it tracks and the agents working on it, by hub2 id."""

import uuid

from django.conf import settings
from django.db import models


class IssueHubLink(models.Model):
    TASK, AGENT = "task", "agent"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    issue = models.ForeignKey("db.Issue", on_delete=models.CASCADE, related_name="hub_links")
    kind = models.CharField(max_length=8, choices=((TASK, "hub2 task"), (AGENT, "hub2 agent")))
    ref = models.CharField(max_length=200)  # a hub2 task key or an agent login, as hub2 writes it
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL, related_name="+")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "bitcafe_issue_hub_link"
        constraints = [
            models.UniqueConstraint(fields=["issue", "kind", "ref"], name="bitcafe_issue_hub_link_once"),
            models.CheckConstraint(condition=models.Q(kind__in=["task", "agent"]), name="bitcafe_issue_hub_link_kind"),
        ]
        indexes = [models.Index(fields=["kind", "ref"], name="bitcafe_hub_link_ref")]
