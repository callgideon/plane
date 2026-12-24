/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Agents: T3 at agents.<our parent domain>/?bare=1 (or legacy app.<parent> when served on plane.<parent>), framed
// inside the workspace layout (apply.mjs mounts this beside its <Outlet />, no seam). The frame is made on the first
// visit to /<slug>/agents and then stays mounted, hidden on every other page, so coming back is instant and T3's
// socket never reconnects. The same origin is the only one we post theme/sidebar messages to and take messages from.
import { useEffect, useState } from "react";
import { reaction } from "mobx";
import { observer } from "mobx-react";
import { useParams, usePathname } from "next/navigation";
import { PageHead } from "@/components/core/page-title";
import { AppSidebarToggleButton } from "@/components/sidebar/sidebar-toggle-button";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { usePowerK } from "@/hooks/store/use-power-k";
import { Problem } from "./common";
import {
  asideSidebar,
  isAgentsPath,
  isExpandSidebarMessage,
  isSearchMessage,
  modeOf,
  postExpandSidebar,
  postTheme,
  shellOrigin,
} from "./theme-sync";
import type { Mode } from "./theme-sync";

/** The Bitcafe app origin for this page, or null when Plane is not served at <label>.<parent domain>. */
export function appOrigin(): string | null {
  return typeof window === "undefined" ? null : shellOrigin(window.location.hostname);
}

export const FRAMES = "iframe[data-bitcafe-frame]";

/** Tells every mounted Bitcafe frame the mode. */
export function postShellTheme(mode: Mode): void {
  postTheme(mode, document.querySelectorAll<HTMLIFrameElement>(FRAMES), appOrigin());
}

/** A framed Bitcafe page, told the theme each time it loads. */
export function BitcafeFrame(props: { src: string; title: string; className?: string }) {
  return (
    <iframe
      data-bitcafe-frame=""
      src={props.src}
      title={props.title}
      className={props.className ?? "min-h-0 w-full flex-1 border-0"}
      allow="clipboard-read; clipboard-write; fullscreen"
      onLoad={(e) => postTheme(modeOf(document.documentElement.dataset.theme), [e.currentTarget], appOrigin())}
    />
  );
}

/**
 * The pages with no header (Agents, Accounts, Alerts, Agent inbox, Channels) bring a collapsed sidebar back with
 * this tab on the left edge, centred: clear of a framed page's own top-left and bottom-left controls.
 */
export const CollapsedSidebarToggle = observer(function CollapsedSidebarToggle() {
  const { sidebarCollapsed } = useAppTheme();
  if (!sidebarCollapsed) return null;
  return (
    <div
      className="absolute top-1/2 left-0 z-20 -translate-y-1/2 rounded-r-md border border-l-0 border-subtle bg-surface-1 opacity-70 shadow-raised-100 transition-opacity hover:opacity-100"
      onClickCapture={() => postExpandSidebar(document.querySelectorAll<HTMLIFrameElement>(FRAMES), appOrigin())}
    >
      <AppSidebarToggleButton />
    </div>
  );
});

/** On Agents, Plane's sidebar steps aside for T3's own thread list (asideSidebar has the rules). */
export function useSidebarAsideOnAgents() {
  const theme = useAppTheme();
  useEffect(
    () =>
      asideSidebar(
        theme,
        localStorage.getItem("app_sidebar_collapsed") === "true",
        sessionStorage,
        () => window.innerWidth >= 768,
        (onChange) => reaction(() => theme.sidebarCollapsed, onChange)
      ),
    [theme]
  );
}

/** A page that is one framed Bitcafe app path (Accounts, Alerts), full-bleed. */
export function FramedAppPage(props: { title: string; path: string }) {
  const origin = appOrigin();
  return (
    <>
      <PageHead title={props.title} />
      <CollapsedSidebarToggle />
      {origin ? (
        <BitcafeFrame src={`${origin}${props.path}`} title={props.title} />
      ) : (
        <Problem
          title={`${props.title} is not available here`}
          description="This page must be served at app.<your domain>."
        />
      )}
    </>
  );
}

export const BitcafeAgentsFrame = observer(function BitcafeAgentsFrame() {
  const { workspaceSlug } = useParams();
  const pathname = usePathname() ?? "";
  const { togglePowerKModal } = usePowerK();
  const theme = useAppTheme();
  const active = isAgentsPath(pathname, workspaceSlug?.toString() ?? "");
  const [opened, setOpened] = useState(active);
  const origin = appOrigin();

  useEffect(() => {
    if (active) setOpened(true);
  }, [active]);

  // ⌘K pressed inside a Bitcafe frame (or parent shell) opens Plane's search; expanding T3's collapsed sidebar
  // expands Plane's collapsed sidebar too so one top-left toggle restores both together.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameSources = [...document.querySelectorAll<HTMLIFrameElement>(FRAMES)].map((f) => f.contentWindow);
      const searchSources = window.parent !== window ? [...frameSources, window.parent] : frameSources;
      if (isSearchMessage(event, origin, searchSources)) {
        togglePowerKModal(true);
        return;
      }
      if (isExpandSidebarMessage(event, origin, frameSources) && theme.sidebarCollapsed) {
        theme.toggleSidebar(false);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, togglePowerKModal, theme]);

  if (!origin) {
    return active ? (
      <Problem title="Agents is not available here" description="This page must be served at app.<your domain>." />
    ) : null;
  }
  if (!opened) return null;
  return (
    <BitcafeFrame
      src={`${origin}/?bare=1`}
      title="Agents"
      className={active ? "min-h-0 w-full flex-1 border-0" : "hidden"}
    />
  );
});
