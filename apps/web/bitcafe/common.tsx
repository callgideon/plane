/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Pieces the Agent inbox and Channels pages share, in Plane's own components and tokens.
import type { ReactNode } from "react";
import { Avatar } from "@makeplane/propel/components/avatar";
import { EmptyStateCompact } from "@plane/blocks/empty-state";
import { ContentWrapper } from "@/components/core/content-wrapper";
import { PageHead } from "@/components/core/page-title";
import { CollapsedSidebarToggle } from "./agents-frame";
import type { HubError } from "./hub";
import { useHubSpaces } from "./hub";

/** A hub page with no header bar: the highlighted sidebar item already names it. */
export function HubPage(props: { title: string; children: ReactNode }) {
  return (
    <>
      <PageHead title={props.title} />
      <ContentWrapper>
        <div className="relative flex h-full w-full overflow-hidden">
          <CollapsedSidebarToggle />
          {props.children}
        </div>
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
    <div role="tablist" aria-label="Spaces" className="flex gap-1 overflow-x-auto border-b border-subtle px-3 py-2">
      {props.spaces.map((s) => (
        <button
          key={s}
          type="button"
          role="tab"
          aria-selected={s === props.value}
          onClick={() => props.onChange(s)}
          className={`flex-shrink-0 rounded-full px-2.5 py-0.5 text-caption-md-medium transition-colors ${
            s === props.value
              ? "bg-layer-transparent-selected text-primary"
              : "text-tertiary hover:bg-layer-transparent-hover hover:text-secondary"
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
