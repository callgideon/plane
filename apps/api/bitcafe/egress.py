# Copyright (c) 2026-present Cambria Research and contributors
# SPDX-License-Identifier: AGPL-3.0-only
"""Every call Plane makes on its own to a server outside our network goes through allowed(): it is off
unless PLANE_ALLOW_<NAME>=1. The deploy also gives the containers no route out; this is the second wall,
so an upstream change or an open network still cannot phone home quietly.

Names: telemetry (OTLP metrics to telemetry.plane.so), updates (GitHub's latest-release API),
link_preview (fetching titles and favicons of links pasted into work items)."""

import os

NAMES = ("telemetry", "updates", "link_preview")


def allowed(name: str) -> bool:
    if name not in NAMES:
        raise ValueError(f"unknown egress {name!r}")
    return os.environ.get(f"PLANE_ALLOW_{name.upper()}", "0").strip() == "1"
