/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The hub2 tasks and agents linked to a work item (bitcafe's hub-links API), as chips under the sidebar.
// Agents set the links with their API key; this only shows them. Read-only, so nothing here can write.
import useSWR from "swr";
import { UserOutline, ParentOutline } from "@makeplane/propel/icons";
import { API_BASE_URL } from "@plane/constants";
import { SidebarPropertyListItem } from "@/components/common/layout/sidebar/property-list-item";
import { APIService } from "@/services/api.service";

type THubLink = { id: string; kind: "task" | "agent"; ref: string };

class HubLinkService extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  async list(workspaceSlug: string, projectId: string, issueId: string): Promise<THubLink[]> {
    const res = await this.get(
      `/api/v1/workspaces/${workspaceSlug}/projects/${projectId}/work-items/${issueId}/hub-links/`
    );
    return res?.data ?? [];
  }
}

const service = new HubLinkService();

type Props = { workspaceSlug: string; projectId: string; issueId: string };

export function HubLinks({ workspaceSlug, projectId, issueId }: Props) {
  const { data } = useSWR(`BITCAFE_HUB_LINKS_${issueId}`, () => service.list(workspaceSlug, projectId, issueId));
  if (!data?.length) return null;
  const groups = [
    { kind: "task", label: "hub2 tasks", icon: ParentOutline },
    { kind: "agent", label: "hub2 agents", icon: UserOutline },
  ] as const;
  return (
    <div className="mt-4 flex flex-col gap-1">
      {groups.map(({ kind, label, icon }) => {
        const refs = data.filter((link) => link.kind === kind);
        if (!refs.length) return null;
        return (
          <SidebarPropertyListItem key={kind} icon={icon} label={label}>
            {refs.map((link) => (
              <span key={link.id} className="rounded-sm border border-subtle px-1.5 py-0.5 text-caption-sm-regular">
                {link.ref}
              </span>
            ))}
          </SidebarPropertyListItem>
        );
      })}
    </div>
  );
}
