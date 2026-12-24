/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The Bitcafe /app shell drives light/dark: on load and on every toggle it posts { type: "bitcafe:theme", mode }
// to this frame, pinned to our origin. We take it only from our own parent window at app.<our parent domain>
// (plane.bitcafe.si -> https://app.bitcafe.si), then set next-themes' stored theme and tell it through a storage
// event, the way it hears another tab. Framed, the shell's mode also wins over the one-time profile theme sync.
// apply.mjs imports this file in app/entry.client.tsx (no upstream seam). First run defaults to dark through
// root.tsx's defaultTheme (also apply.mjs), so the dark shell never flashes white.

export type Mode = "light" | "dark";

const THEME_KEY = "theme"; // next-themes' storageKey (its default; Plane does not change it)
const SHELL_KEY = "bitcafe:shell-theme";

/**
 * The companion Bitcafe gate/T3 origin for this Plane host, over https:
 * - app.<domain> (canonical) -> https://agents.<domain>
 * - plane.<domain> (legacy transition) -> https://app.<domain>
 * - agents.<domain> -> null (never self-frame)
 * - any other <label>.<domain> -> https://agents.<domain>
 */
export function shellOrigin(hostname: string): string | null {
  const labels = hostname.toLowerCase().split(".");
  if (labels.length < 3 || labels.some((l) => !/^[a-z0-9-]+$/.test(l)) || !/[a-z]/.test(labels.at(-1) ?? "")) {
    return null; // an IP address or a name too short to have a sibling host
  }
  if (labels[0] === "agents") return null;
  const companion = labels[0] === "plane" ? "app" : "agents";
  return `https://${companion}.${labels.slice(1).join(".")}`;
}

/** The mode in a message, or null when the message is not for us. */
export function messageMode(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string | null,
  parent: unknown
): Mode | null {
  if (!expectedOrigin || event.origin !== expectedOrigin || event.source !== parent) return null;
  const data = event.data as { type?: unknown; mode?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== "bitcafe:theme") return null;
  return data.mode === "light" || data.mode === "dark" ? data.mode : null;
}

/** Whether a message asks for Plane's search: { type: "bitcafe:search" } from the shell origin and a known window. */
export function isSearchMessage(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string | null,
  sources: unknown[]
): boolean {
  if (!expectedOrigin || event.origin !== expectedOrigin || !event.source || !sources.includes(event.source))
    return false;
  const data = event.data as { type?: unknown } | null;
  return !!data && typeof data === "object" && data.type === "bitcafe:search";
}

/** Whether a mounted Bitcafe frame asks Plane to expand its sidebar too (when everything was collapsed). */
export function isExpandSidebarMessage(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string | null,
  sources: unknown[]
): boolean {
  if (!expectedOrigin || event.origin !== expectedOrigin || !event.source || !sources.includes(event.source))
    return false;
  const data = event.data as { type?: unknown } | null;
  return !!data && typeof data === "object" && data.type === "bitcafe:expand-sidebar";
}

/** Whether a path is the Agents page of the workspace, where the kept-mounted T3 frame shows. */
export function isAgentsPath(pathname: string, slug: string): boolean {
  return !!slug && (pathname === `/${slug}/agents` || pathname.startsWith(`/${slug}/agents/`));
}

export type AppHeaderMode = "none" | "hidden" | "actions" | "full";

/**
 * Plane's per-page AppHeader is redundant on workspace sections because the left sidebar already highlights them.
 * - "none": Settings has its own sidebar, so neither header nor projects-sidebar toggle renders.
 * - "hidden": workspace sections (Home, Your work, Analytics, Views, Drafts, etc.) drop the top bar and keep
 *   only the collapsed-sidebar tab.
 * - "actions": project routes (/projects, /projects/...) keep only the compact action toolbar (Filters, Display,
 *   layout switcher, + Add) and hide the redundant left breadcrumb via CSS.
 * - "full": work-item detail (/browse/...) and non-workspace routes keep the full compact header.
 */
export function appHeaderMode(pathname: string, slug: string): AppHeaderMode {
  if (!slug) return "full";
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const base = `/${slug}`;
  if (clean !== base && !clean.startsWith(`${base}/`)) return "full";
  if (clean === `${base}/settings` || clean.startsWith(`${base}/settings/`)) return "none";
  if (
    clean === `${base}/projects` ||
    clean.startsWith(`${base}/projects/`) ||
    clean === `${base}/workspace-views` ||
    clean.startsWith(`${base}/workspace-views/`)
  ) {
    return "actions";
  }
  if (clean === `${base}/browse` || clean.startsWith(`${base}/browse/`)) return "full";
  return "hidden";
}

/** Light or dark for a Plane theme name (contrast variants count as their base; anything else is dark). */
type TSidebar = { sidebarCollapsed: boolean | undefined; toggleSidebar: (collapsed?: boolean) => void };
const ASIDE = "bitcafe:sidebar-aside";

/**
 * Agents has T3's own thread list, so on the way in Plane's sidebar steps aside once; the cleanup it returns, run
 * on the way out, brings it back if it is still the one we closed. Reopening it on Agents (seen through `watch`)
 * hands it back to the person, and a later collapse stays theirs. The session flag carries the aside across a
 * reload on Agents. `wide` is false below 768px, where Plane keeps the sidebar closed itself.
 */
export function asideSidebar(
  theme: TSidebar,
  storedCollapsed: boolean,
  session: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  wide: () => boolean,
  watch: (onChange: (collapsed: boolean | undefined) => void) => () => void
): () => void {
  if (!(theme.sidebarCollapsed ?? storedCollapsed)) {
    theme.toggleSidebar(true);
    session.setItem(ASIDE, "1");
  }
  const stop = watch((collapsed) => {
    if (!collapsed) session.removeItem(ASIDE);
  });
  return () => {
    stop();
    if (session.getItem(ASIDE) !== "1") return;
    session.removeItem(ASIDE);
    if (theme.sidebarCollapsed && wide()) theme.toggleSidebar(false);
  };
}

export function modeOf(theme: string | undefined): Mode {
  return (theme ?? "").includes("light") ? "light" : "dark";
}

/** Tells each Bitcafe frame (Agents, Accounts) the mode, pinned to the companion origin so no other page can read it. */
export function postTheme(
  mode: Mode,
  frames: Iterable<{ contentWindow: { postMessage(m: unknown, o: string): void } | null }>,
  origin: string | null
): void {
  if (!origin) return;
  for (const frame of frames) frame.contentWindow?.postMessage({ type: "bitcafe:theme", mode }, origin);
}

/** Asks each Bitcafe frame (Agents) to expand its own sidebar if collapsed, pinned to the companion origin. */
export function postExpandSidebar(
  frames: Iterable<{ contentWindow: { postMessage(m: unknown, o: string): void } | null }>,
  origin: string | null
): void {
  if (!origin) return;
  for (const frame of frames) frame.contentWindow?.postMessage({ type: "bitcafe:expand-sidebar" }, origin);
}

/** Whether the theme on <html> must change to follow the shell; contrast variants and a custom theme stay. */
export function needsChange(current: string | undefined, mode: Mode): boolean {
  if (current === "custom") return false;
  return !(current ?? "").includes(mode);
}

export function startThemeSync(win: Window): void {
  if (win.parent === win) return; // not framed: Plane's own theme setting rules
  const expected = shellOrigin(win.location.hostname);
  if (!expected) return;
  const root = win.document.documentElement;
  let mode: Mode | null = null;
  try {
    const saved = win.localStorage.getItem(SHELL_KEY);
    if (saved === "light" || saved === "dark") mode = saved;
  } catch {
    // storage blocked (third-party frame): the in-memory mode still applies
  }

  // persist: also store it (a shell message, or start-up). A re-assert after something else changed the theme
  // only tells this window's next-themes, through an event dispatched here (other tabs never see it): writing
  // the shared key there would let two tabs whose shells disagree flip each other forever.
  const apply = (persist: boolean) => {
    if (!mode || !needsChange(root.dataset.theme, mode)) return;
    if (persist) {
      try {
        win.localStorage.setItem(THEME_KEY, mode);
      } catch {
        // storage blocked (third-party frame): the in-memory mode still applies
      }
    }
    win.dispatchEvent(new StorageEvent("storage", { key: THEME_KEY, newValue: mode }));
    root.dataset.theme = mode;
    root.style.colorScheme = mode;
  };

  win.addEventListener("message", (event) => {
    const next = messageMode(event, expected, win.parent);
    if (!next) return;
    mode = next;
    try {
      win.localStorage.setItem(SHELL_KEY, next);
    } catch {
      // storage blocked (third-party frame): the in-memory mode still applies
    }
    apply(true);
  });
  // the profile sync (store-wrapper) or a theme picked in settings would otherwise undo the shell's choice
  new MutationObserver(() => apply(false)).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  apply(true);
}

if (typeof window !== "undefined") startThemeSync(window);
