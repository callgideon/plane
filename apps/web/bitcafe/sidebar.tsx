/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Agent inbox and Channels in the workspace sidebar, under Home (one seam line in sidebar-menu-items.tsx), shown
// only to a person with a hub2 key set up here.
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { ListItem, ListItemLabel } from "@makeplane/propel/components/list";
import { ListItemLink } from "@makeplane/propel/elements/list";
import { HashOutline, InboxOutline } from "@makeplane/propel/icons";
import { useHubSpaces } from "./hub";

const ITEMS = [
  { path: "agent-inbox", label: "Agent inbox", Icon: InboxOutline },
  { path: "channels", label: "Channels", Icon: HashOutline },
];

export function BitcafeSidebarItems() {
  const { workspaceSlug } = useParams();
  const pathname = usePathname();
  const slug = workspaceSlug?.toString() ?? "";
  const { data } = useHubSpaces(slug);
  if (!slug || !data?.length) return null;
  return (
    <>
      {ITEMS.map(({ path, label, Icon }) => {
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
