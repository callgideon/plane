# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""No phone-home by default: each seam does nothing outside unless its PLANE_ALLOW_* is 1. Any network
call in these tests fails the test (requests and the OTLP exporter are replaced by tripwires)."""

import pytest

from bitcafe import egress


@pytest.fixture
def no_network(monkeypatch):
    # Upstream code catches exceptions around its calls, so a raise alone could pass; every call is recorded
    # and the test fails at teardown if there was one.
    calls = []

    def trip(*a, **k):
        calls.append(a)
        raise AssertionError("a network call was made")

    import requests

    monkeypatch.setattr(requests, "get", trip)
    monkeypatch.setattr(requests, "post", trip)
    from plane.license.bgtasks import telemetry_metrics

    monkeypatch.setattr(telemetry_metrics, "_create_otlp_metric_exporter", trip)
    for name in egress.NAMES:
        monkeypatch.delenv(f"PLANE_ALLOW_{name.upper()}", raising=False)
    yield calls
    assert calls == [], f"network calls made: {calls}"


@pytest.mark.unit
def test_allowed_is_off_unless_exactly_1(monkeypatch):
    for value, want in (("", False), ("0", False), ("true", False), ("1", True), (" 1 ", True)):
        monkeypatch.setenv("PLANE_ALLOW_TELEMETRY", value)
        assert egress.allowed("telemetry") is want
    with pytest.raises(ValueError):
        egress.allowed("posthog")


@pytest.mark.unit
def test_telemetry_push_does_nothing(no_network):
    from plane.license.bgtasks.telemetry_metrics import _collect_and_push_metrics

    _collect_and_push_metrics()  # returns before the instance query and the exporter


@pytest.mark.unit
def test_update_check_keeps_the_running_version(no_network):
    from plane.license.management.commands.register_instance import Command

    assert Command().check_for_latest_version("1.5.3") == "1.5.3"


@pytest.mark.unit
def test_registration_queues_no_telemetry(no_network, monkeypatch):
    from plane.license.management.commands import register_instance

    queued = []
    monkeypatch.setattr(register_instance.push_instance_metrics, "delay", lambda: queued.append(1))

    class Row:
        def save(self):
            pass

    monkeypatch.setattr(register_instance.Instance.objects, "first", lambda: Row())
    register_instance.Command().handle(machine_signature="x")
    assert queued == []
    monkeypatch.setenv("PLANE_ALLOW_TELEMETRY", "1")
    register_instance.Command().handle(machine_signature="x")
    assert queued == [1]


@pytest.mark.unit
def test_link_preview_fetches_nothing(no_network, monkeypatch):
    from plane.bgtasks import work_item_link_task

    monkeypatch.setattr(
        work_item_link_task,
        "crawl_work_item_link_title_and_favicon",
        lambda url: no_network.append(url) or {},
    )
    work_item_link_task.crawl_work_item_link_title("00000000-0000-0000-0000-000000000000", "https://example.com/")
