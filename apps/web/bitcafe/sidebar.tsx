/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The top of the workspace sidebar, above Home (one seam line in sidebar-menu-items.tsx): Agents and Dashboards for
// every member, then Agent inbox and Channels only for a person with a hub2 key set up here. The brand pass also puts
// BitcafeSidebarBrand in place of the sidebar's "Projects" title and drops Stickies, Drafts and the Workspace group.
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { ListItem, ListItemLabel } from "@makeplane/propel/components/list";
import { ListItemLink } from "@makeplane/propel/elements/list";
import { AiStar1Outline, DashboardsOutline, HashOutline, InboxOutline } from "@makeplane/propel/icons";
import { PlaneLogo } from "@plane/blocks/icons";
import { useHubSpaces } from "./hub";

const AGENTS = { path: "agents", label: "Agents", Icon: AiStar1Outline };
const DASHBOARDS = { path: "dashboards", label: "Dashboards", Icon: DashboardsOutline };
const HUB_ITEMS = [
  { path: "agent-inbox", label: "Agent inbox", Icon: InboxOutline },
  { path: "channels", label: "Channels", Icon: HashOutline },
];

export function BitcafeSidebarItems() {
  const { workspaceSlug } = useParams();
  const pathname = usePathname();
  const slug = workspaceSlug?.toString() ?? "";
  const { data } = useHubSpaces(slug);
  if (!slug) return null;
  const items = data?.length ? [AGENTS, DASHBOARDS, ...HUB_ITEMS] : [AGENTS, DASHBOARDS];
  return (
    <>
      {items.map(({ path, label, Icon }) => {
        const href = `/${slug}/${path}`;
        return (
          <ListItem key={path} density="comfortable">
            <ListItemLink
              href={href}
              render={<Link href={href} />}
              aria-current={pathname.startsWith(href) ? "page" : undefined}
            >
              <Icon className="size-4 flex-shrink-0" />
              <ListItemLabel>{label}</ListItemLabel>
            </ListItemLink>
          </ListItem>
        );
      })}
    </>
  );
}

/** The sidebar's title: the Bitcafe mark (the brand pass makes PlaneLogo ours) and wordmark. */
export function BitcafeSidebarBrand() {
  return (
    <span className="flex items-center gap-2">
      <PlaneLogo width={20} height={20} />
      <span className="text-body-md-semibold tracking-tight text-primary">bitcafe</span>
    </span>
  );
}
