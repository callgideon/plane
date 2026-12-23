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

/** Agents and Accounts have no page header, so with the sidebar collapsed (and always below 768px) this is the way back. */
export const CollapsedSidebarToggle = observer(function CollapsedSidebarToggle() {
  const { sidebarCollapsed } = useAppTheme();
  if (!sidebarCollapsed) return null;
  return (
    <div className="absolute top-1.5 left-1.5 z-20 rounded-md border border-subtle bg-surface-1 shadow-raised-100">
      <AppSidebarToggleButton />
    </div>
  );
});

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
