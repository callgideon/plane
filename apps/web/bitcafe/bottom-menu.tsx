/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// The sidebar's bottom-left menu, in place of Plane's top bar (apply.mjs mounts it in the sidebar footer and drops
// the top bar, no seam): search, notifications, workspace switcher, accounts & providers, alerts, dark | light, and the
// user menu. Plane's own workspace and user menus sit inside it, so switching and sign-out stay Plane's.
// The panel stays mounted while closed: an item in one of those nested menus is clicked after our outside-click
// has already closed the panel, and unmounting would drop that click.
import { useEffect, useRef, useState } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useTheme } from "next-themes";
import { Avatar } from "@makeplane/propel/components/avatar";
import {
  AlertCircleOutline,
  ChevronUpOutline,
  CodeOutline,
  InboxOutline,
  KeyOutline,
  SearchOutline,
} from "@makeplane/propel/icons";
import { useOutsideClickDetector } from "@plane/hooks";
import { cn, getFileURL } from "@plane/utils";
import { UserMenuRoot } from "@/components/workspace/sidebar/user-menu-root";
import { WorkspaceMenuRoot } from "@/components/workspace/sidebar/workspace-menu-root";
import { useAppTheme } from "@/hooks/store/use-app-theme";
import { usePowerK } from "@/hooks/store/use-power-k";
import { useWorkspace } from "@/hooks/store/use-workspace";
import { useUser, useUserProfile } from "@/hooks/store/user";
import { postShellTheme } from "./agents-frame";
import { modeOf } from "./theme-sync";
import type { Mode } from "./theme-sync";

const ROW =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-xs-medium text-secondary hover:bg-layer-transparent-hover";

export const BitcafeBottomMenu = observer(function BitcafeBottomMenu() {
  const { workspaceSlug } = useParams();
  const slug = workspaceSlug?.toString() ?? "";
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { toggleAnySidebarDropdown } = useAppTheme();
  const { togglePowerKModal } = usePowerK();
  const { data: user } = useUser();
  const { updateUserTheme } = useUserProfile();
  const { currentWorkspace } = useWorkspace();
  const { resolvedTheme, setTheme } = useTheme();
  const mode = modeOf(resolvedTheme);

  useOutsideClickDetector(ref, () => setOpen(false));
  useEffect(() => {
    if (open) toggleAnySidebarDropdown(true); // keeps a peeked sidebar out while the menu is open
    return () => toggleAnySidebarDropdown(false);
  }, [open, toggleAnySidebarDropdown]);

  const pickMode = (next: Mode) => {
    setTheme(next);
    postShellTheme(next);
    updateUserTheme({ theme: next }).catch(() => undefined); // the profile theme, so the next load agrees
  };
  const close = () => setOpen(false);
  const name = user?.display_name ?? "";

  return (
    <div ref={ref} className="relative w-full">
      <div
        role="menu"
        aria-label="Workspace and account"
        className={cn(
          "absolute bottom-full left-0 z-30 mb-2 flex w-full min-w-56 flex-col gap-0.5 rounded-lg border border-(--neutral-500) bg-surface-1 p-1.5 shadow-raised-200",
          { hidden: !open }
        )}
      >
        <button
          type="button"
          className={ROW}
          onClick={() => {
            close();
            togglePowerKModal(true);
          }}
        >
          <SearchOutline className="size-4 flex-shrink-0" />
          <span className="flex-grow">Search</span>
          <kbd className="text-caption-sm-medium text-placeholder">⌘K</kbd>
        </button>
        <Link href={`/${slug}/notifications/`} className={ROW} onClick={close}>
          <InboxOutline className="size-4 flex-shrink-0" />
          <span>Notifications</span>
        </Link>
        <Link href={`/${slug}/accounts`} className={ROW} onClick={close}>
          <KeyOutline className="size-4 flex-shrink-0" />
          <span>Accounts &amp; providers</span>
        </Link>
        <Link href={`/${slug}/alerts`} className={ROW} onClick={close}>
          <AlertCircleOutline className="size-4 flex-shrink-0" />
          <span>Alerts</span>
        </Link>
        <a href="/source-code" target="_blank" rel="noreferrer" className={ROW} onClick={close}>
          <CodeOutline className="size-4 flex-shrink-0" />
          <span>Source code</span>
        </a>
        <div className="my-1 border-t border-(--neutral-500)" />
        <div className="flex items-center px-1">
          <WorkspaceMenuRoot variant="top-navigation" />
        </div>
        <div className="flex items-center justify-between gap-2 px-2 py-1">
          <span className="text-body-xs-medium text-secondary">Theme</span>
          <div className="flex rounded-md border border-(--neutral-500) p-0.5" role="group" aria-label="Theme">
            {(["dark", "light"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => pickMode(m)}
                className={cn("rounded-sm px-2 py-0.5 text-caption-md-medium text-secondary capitalize", {
                  "bg-layer-transparent-selected text-primary": mode === m,
                })}
              >
                {m}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2 px-1">
          <UserMenuRoot />
          <span className="truncate text-body-xs-medium text-secondary">{name}</span>
        </div>
      </div>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Open workspace and account menu"
        onClick={() => setOpen((o) => !o)}
        className={cn("flex w-full items-center gap-2 rounded-md p-1 hover:bg-layer-transparent-hover", {
          "bg-layer-transparent-selected": open,
        })}
      >
        <Avatar alt={name} fallback={name[0]?.toUpperCase()} src={getFileURL(user?.avatar_url ?? "")} size="sm" />
        <span className="min-w-0 flex-grow truncate text-left text-body-sm-medium text-primary">
          {currentWorkspace?.name ?? ""}
        </span>
        <ChevronUpOutline className="size-4 flex-shrink-0 text-placeholder" />
      </button>
    </div>
  );
});
