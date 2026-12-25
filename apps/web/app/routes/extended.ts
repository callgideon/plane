/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { layout, route } from "@react-router/dev/routes";
import type { RouteConfigEntry } from "@react-router/dev/routes";

export const extendedRoutes: RouteConfigEntry[] = [
  layout("./(all)/layout.tsx", [
    layout("./(all)/[workspaceSlug]/layout.tsx", [
      layout("./(all)/[workspaceSlug]/(projects)/layout.tsx", [
        route(":workspaceSlug/agent-inbox", "../bitcafe/inbox.tsx"), // bitcafe seam: hub2 inbox and channels, Agents, Accounts, Alerts
        route(":workspaceSlug/channels", "../bitcafe/channels.tsx"),
        route(":workspaceSlug/agents", "../bitcafe/agents.tsx"),
        route(":workspaceSlug/accounts", "../bitcafe/accounts.tsx"),
        route(":workspaceSlug/alerts", "../bitcafe/alerts.tsx"),
        route(":workspaceSlug/dashboards", "../bitcafe/dashboards.tsx"),
      ]),
    ]),
  ]),
];
