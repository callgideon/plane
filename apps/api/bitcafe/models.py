# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""A Plane work item's links to hub2 (the hub2 tasks it tracks and the agents working on it, by hub2 id), and the log
of what agents change in pages and work items."""

import uuid
from datetime import timedelta

from django.conf import settings
from django.db import models
from django.utils import timezone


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


class Change(models.Model):
    """One change that an agent made, with the whole text before and after. Rows are only added, in the order of the
    changes; later only `state` is set. bitcafe/changes.py says how to read them."""

    PAGE, ITEM = "page", "item"
    TEXT, STATE, ARCHIVED = "text", "state", "archived"
    UNSURE, DONE, FAILED = "unsure", "done", "failed"

    id = models.BigAutoField(primary_key=True)
    at = models.DateTimeField(auto_now_add=True)
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL, related_name="+")
    run = models.CharField(max_length=160)  # what one agent did in one go; undone together
    why = models.TextField()
    kind = models.CharField(max_length=4, choices=((PAGE, "page"), (ITEM, "work item")))
    entity = models.UUIDField()  # the page's or work item's id; no foreign key: the log outlives both
    project = models.UUIDField()
    field = models.CharField(max_length=8, choices=((TEXT, "text"), (STATE, "state"), (ARCHIVED, "archived")))
    verb = models.CharField(max_length=8)  # claim, new, set, after, before, append, close, archive, undo
    before = models.TextField(blank=True)  # text: as in description_html; state: its name; archived: "" or "archived"
    after = models.TextField(blank=True)
    own = models.JSONField(null=True)  # text: which blocks of `after` are agents', by position; null: all of them
    undoes = models.ForeignKey("self", null=True, on_delete=models.PROTECT, related_name="undone_by")
    state = models.CharField(
        max_length=6, choices=((UNSURE, "unsure"), (DONE, "done"), (FAILED, "failed")), default=DONE
    )

    class Meta:
        db_table = "bitcafe_change"
        indexes = [
            models.Index(fields=["entity", "id"], name="bitcafe_change_entity"),
            models.Index(fields=["run"], name="bitcafe_change_run"),
        ]

    @staticmethod
    def run_of(user, data):
        """The run a change belongs to: the one it names, or the last one of the same chat if that is under 30 minutes
        old, or a new one."""
        login, name, chat = user.email.split("@")[0], str(data.get("run") or ""), str(data.get("chat") or "")[:40]
        if name:
            return name if name.startswith(f"{login}/") else f"{login}/{name}"[:160]
        last = Change.objects.filter(actor=user, run__startswith=f"{login}/{chat}-").order_by("-id").first()
        now = timezone.now()
        return last.run if last and last.at > now - timedelta(minutes=30) else f"{login}/{chat}-{now:%y%m%d%H%M%S}"


class Touched(models.Model):
    """A work item that a person did something to, noted before Plane's own task writes down what (changes.touched)."""

    issue = models.UUIDField(primary_key=True)
    text = models.BooleanField(default=False)  # its text too, as far as can be seen

    class Meta:
        db_table = "bitcafe_touched"
