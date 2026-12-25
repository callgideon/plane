/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Dashboards: the Bitcafe app's bitdash tab (/x/bitdash/dashboards), framed full-bleed with the theme synced.
// Plane's own query string (pack, dash, view, range, ...) is passed through, so a shared Plane link opens the same view.
import { useSearchParams } from "next/navigation";
import { FramedAppPage } from "./agents-frame";

export const DASHBOARDS_PATH = "/x/bitdash/dashboards";

/** The framed path for Plane's query: bare=1 first, then every key but bare itself. */
export function dashboardsFramePath(search: URLSearchParams | null): string {
  const q = new URLSearchParams({ bare: "1" });
  for (const [k, v] of search ?? []) if (k !== "bare") q.append(k, v);
  return `${DASHBOARDS_PATH}?${q.toString()}`;
}

export default function DashboardsPage() {
  const search = useSearchParams();
  return <FramedAppPage title="Dashboards" path={dashboardsFramePath(search)} />;
}
