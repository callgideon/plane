/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// /<slug>/agents names the page; T3 itself is BitcafeAgentsFrame, which the brand pass keeps mounted in the
// workspace layout (and sets KEPT_MOUNTED). A build without the brand pass frames T3 here, remade on each visit.
import { PageHead } from "@/components/core/page-title";
import { BitcafeFrame, CollapsedSidebarToggle, appOrigin } from "./agents-frame";
import { Problem } from "./common";

const KEPT_MOUNTED = false;

export default function AgentsPage() {
  const origin = appOrigin();
  return (
    <>
      <PageHead title="Agents" />
      <CollapsedSidebarToggle />
      {KEPT_MOUNTED ? null : origin ? (
        <BitcafeFrame src={`${origin}/?bare=1`} title="Agents" />
      ) : (
        <Problem title="Agents is not available here" description="This page must be served at plane.<your domain>." />
      )}
    </>
  );
}
