/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Pieces the Agent inbox and Channels pages share, in Plane's own components and tokens.
import type { ReactNode } from "react";
import { Avatar } from "@makeplane/propel/components/avatar";
import { EmptyStateCompact } from "@plane/blocks/empty-state";
import { Breadcrumbs } from "@plane/blocks/breadcrumb";
import { Header } from "@plane/blocks/layout";
import { BreadcrumbLink } from "@/components/common/breadcrumb-link";
import { AppHeader } from "@/components/core/app-header";
import { ContentWrapper } from "@/components/core/content-wrapper";
import { PageHead } from "@/components/core/page-title";
import type { HubError } from "./hub";
import { useHubSpaces } from "./hub";

export function HubPage(props: { title: string; icon: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <>
      <PageHead title={props.title} />
      <AppHeader
        header={
          <Header>
            <Header.LeftItem>
              <Breadcrumbs>
                <Breadcrumbs.Item component={<BreadcrumbLink label={props.title} icon={props.icon} />} />
              </Breadcrumbs>
            </Header.LeftItem>
            {props.right ? <Header.RightItem>{props.right}</Header.RightItem> : null}
          </Header>
        }
      />
      <ContentWrapper>
        <div className="relative flex h-full w-full overflow-hidden">{props.children}</div>
      </ContentWrapper>
    </>
  );
}

/** The person's hub spaces, or the reason there are none (no key set up, hub down). */
export function WithSpaces(props: { workspaceSlug: string; children: (spaces: string[]) => ReactNode }) {
  const { data, error, isLoading } = useHubSpaces(props.workspaceSlug);
  if (isLoading) return null;
  if (error || data === undefined)
    return <Problem title="hub2 could not be reached" description="Try again in a moment." />;
  if (data === null || data.length === 0)
    return (
      <Problem
        title="No hub2 key for you yet"
        description="An admin adds your hub key and spaces to Plane's hub people file (whiteboard systems/plane)."
      />
    );
  return <>{props.children(data)}</>;
}

export function Problem(props: { title: string; description?: string; onRetry?: () => void }) {
  return (
    <EmptyStateCompact
      assetKey="unknown"
      rootClassName="grow"
      title={props.title}
      description={props.description}
      actions={props.onRetry ? [{ label: "Try again", variant: "secondary", onClick: props.onRetry }] : undefined}
    />
  );
}

export const errorText = (e: HubError | undefined) => (e ? `${e.message || e.code} (${e.status || "offline"})` : "");

export function SpaceTabs(props: { spaces: string[]; value: string; onChange: (space: string) => void }) {
  if (props.spaces.length < 2) return null;
  return (
    <div className="flex flex-wrap gap-1 px-3 pt-3">
      {props.spaces.map((s) => (
        <button
          key={s}
          type="button"
          onClick={() => props.onChange(s)}
          className={`rounded-md px-2 py-1 text-body-xs-medium ${
            s === props.value
              ? "bg-layer-transparent-selected text-primary"
              : "text-secondary hover:bg-layer-transparent-hover"
          }`}
        >
          {s}
        </button>
      ))}
    </div>
  );
}

export function Who(props: { id: string; size?: "xs" | "sm" | "md" }) {
  return <Avatar alt={props.id} fallback={props.id.slice(0, 1).toUpperCase()} size={props.size ?? "sm"} />;
}

/** A post's text: line breaks kept, @mentions and links marked; no HTML is ever rendered from it. */
export function Body(props: { text: string }) {
  const parts = props.text.split(/(@[A-Za-z0-9._-]+|https?:\/\/[^\s<>]+)/g);
  return (
    <div className="text-body-sm-regular break-words whitespace-pre-wrap text-primary">
      {parts.map((p, i) =>
        p.startsWith("@") ? (
          // oxlint-disable-next-line react/no-array-index-key
          <span key={i} className="rounded-sm bg-accent-subtle px-0.5 text-accent-primary">
            {p}
          </span>
        ) : /^https?:\/\//.test(p) ? (
          // oxlint-disable-next-line react/no-array-index-key
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="text-accent-primary underline">
            {p}
          </a>
        ) : (
          p
        )
      )}
    </div>
  );
}
