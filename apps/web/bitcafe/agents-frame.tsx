/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Agents: T3 at app.<our parent domain>/?bare=1, framed inside the workspace layout (apply.mjs mounts this beside
// its <Outlet />, no seam). The frame is made on the first visit to /<slug>/agents and then stays mounted, hidden on
// every other page, so coming back is instant and T3's socket never reconnects. The same origin is the only one we
// post theme messages to and take search messages from.
import { useEffect, useState } from "react";
import { observer } from "mobx-react";
import { useParams, usePathname } from "next/navigation";
import { PageHead } from "@/components/core/page-title";
import { AppSidebarToggleButton } from "@/components/sidebar/sidebar-toggle-button";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { usePowerK } from "@/hooks/store/use-power-k";
import { Problem } from "./common";
import { isAgentsPath, isSearchMessage, modeOf, postTheme, shellOrigin } from "./theme-sync";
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
    <div className="absolute top-1/2 left-0 z-20 -translate-y-1/2 rounded-r-md border border-l-0 border-subtle bg-surface-1 opacity-70 shadow-raised-100 transition-opacity hover:opacity-100">
      <AppSidebarToggleButton />
    </div>
  );
});

const ASIDE = "bitcafe_sidebar_aside";

/**
 * T3 has its own thread list, so on the way into Agents Plane's sidebar steps aside once (it can be reopened
 * there at will), and on the way out it comes back if it is still the one we closed. A session flag carries
 * that across a reload on Agents. Below 768px Plane keeps the sidebar closed itself, so nothing reopens it.
 */
export function useSidebarAsideOnAgents() {
  const theme = useAppTheme();
  useEffect(() => {
    const collapsed = theme.sidebarCollapsed ?? localStorage.getItem("app_sidebar_collapsed") === "true";
    if (!collapsed) {
      theme.toggleSidebar(true);
      sessionStorage.setItem(ASIDE, "1");
    }
    return () => {
      if (sessionStorage.getItem(ASIDE) !== "1") return;
      sessionStorage.removeItem(ASIDE);
      if (theme.sidebarCollapsed && window.innerWidth >= 768) theme.toggleSidebar(false);
    };
  }, [theme]);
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
          description="This page must be served at plane.<your domain>."
        />
      )}
    </>
  );
}

export const BitcafeAgentsFrame = observer(function BitcafeAgentsFrame() {
  const { workspaceSlug } = useParams();
  const pathname = usePathname() ?? "";
  const { togglePowerKModal } = usePowerK();
  const active = isAgentsPath(pathname, workspaceSlug?.toString() ?? "");
  const [opened, setOpened] = useState(active);
  const origin = appOrigin();

  useEffect(() => {
    if (active) setOpened(true);
  }, [active]);

  // ⌘K pressed inside a Bitcafe frame, or the /app shell framing Plane, asks for Plane's search
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const sources = [...document.querySelectorAll<HTMLIFrameElement>(FRAMES)].map((f) => f.contentWindow);
      if (window.parent !== window) sources.push(window.parent);
      if (isSearchMessage(event, origin, sources)) togglePowerKModal(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, togglePowerKModal]);

  if (!origin) {
    return active ? (
      <Problem title="Agents is not available here" description="This page must be served at plane.<your domain>." />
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
