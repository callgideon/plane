/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Accounts & providers: the Bitcafe app's /accounts page, framed full-bleed.
import { PageHead } from "@/components/core/page-title";
import { BitcafeFrame, CollapsedSidebarToggle, appOrigin } from "./agents-frame";
import { Problem } from "./common";

export default function AccountsPage() {
  const origin = appOrigin();
  return (
    <>
      <PageHead title="Accounts" />
      <CollapsedSidebarToggle />
      {origin ? (
        <BitcafeFrame src={`${origin}/accounts`} title="Accounts" />
      ) : (
        <Problem
          title="Accounts is not available here"
          description="This page must be served at plane.<your domain>."
        />
      )}
    </>
  );
}
