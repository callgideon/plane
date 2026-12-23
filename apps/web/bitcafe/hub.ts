/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// hub2 for the Agent inbox and Channels pages, through bitcafe's proxy (apps/api/bitcafe/hub.py): the person's own
// hub key stays on the server, every call names one of their spaces, and writes carry an idem per intent.
import useSWR from "swr";
import { API_BASE_URL } from "@plane/constants";
import { APIService } from "@/services/api.service";

export type THubThread = {
  id: number;
  key: string;
  scope: "channel" | "reply" | "space";
  space: string;
  name: string | null;
  title: string | null;
  root_post: number | null;
};
export type THubChannel = THubThread & { unread: number; read_n: number; last_at: string | null };
export type THubPost = {
  id: number;
  key: string;
  n: number;
  from: string;
  kind: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  mentions: string[];
  reply_thread: number | null;
  replies: number;
  replies_unread: number;
  last_reply_at: string | null;
};
export type THubPage = {
  thread: THubThread | null;
  posts: THubPost[];
  more: boolean;
  next: string | null;
  read_n: number;
};
export type THubAsk = {
  id: number;
  key: string;
  from: string;
  body: string;
  options: string[] | null;
  default_option: string | null;
  deadline: string;
  overdue: boolean;
  thread: number | null;
  space: string;
  channel: string | null;
  channel_thread: number | null;
  mention_of: number | null;
};
export type THubWait = {
  id: number;
  waiter: string;
  waited_on: string;
  topic: string;
  task_id: number | null;
  space: string;
  deadline: string;
  overdue: boolean;
};
export type THubAgent = { id: string; role: string; space: string | null; status: string; last_at: string | null };
export type THubHit = {
  id: number;
  key: string;
  thread: number;
  scope: string;
  channel: string | null;
  from: string;
  body: string;
  created_at: string;
};

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

class HubService extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  async spaces(workspaceSlug: string): Promise<string[] | null> {
    const res = await this.get(`/api/v1/workspaces/${workspaceSlug}/bitcafe-hub/`);
    return res?.data?.spaces ?? null;
  }

  async call<T>(workspaceSlug: string, op: string, args: Record<string, unknown>): Promise<T> {
    try {
      const res = await this.post(`/api/v1/workspaces/${workspaceSlug}/bitcafe-hub/${op}/`, args);
      return res.data as T;
    } catch (error) {
      const r = (error as { response?: { status: number; data?: { error?: string; message?: string } } }).response;
      throw new HubError(r?.status ?? 0, r?.data?.error ?? "network", r?.data?.message || "hub2 could not be reached");
    }
  }
}

export const hub = new HubService();

/** One key per intent: a retry of the same send reuses it, so the hub writes it once. */
export const newIdem = () => `plane-${crypto.randomUUID()}`;

export function useHubSpaces(workspaceSlug: string) {
  return useSWR(`BITCAFE_HUB_SPACES_${workspaceSlug}`, () => hub.spaces(workspaceSlug), { revalidateOnFocus: false });
}

/** A hub read, refreshed every `refreshMs` while the page is visible; a null key reads nothing. */
export function useHub<T>(workspaceSlug: string, op: string, args: Record<string, unknown> | null, refreshMs = 10_000) {
  return useSWR<T, HubError>(
    args ? ["BITCAFE_HUB", workspaceSlug, op, JSON.stringify(args)] : null,
    () => hub.call<T>(workspaceSlug, op, args ?? {}),
    { refreshInterval: refreshMs, refreshWhenHidden: false, keepPreviousData: true }
  );
}

export const timeAgo = (iso: string | null) => {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  const ahead = s < 0;
  const a = Math.abs(s);
  const text =
    a < 60
      ? `${a}s`
      : a < 3600
        ? `${Math.round(a / 60)}m`
        : a < 86400
          ? `${Math.round(a / 3600)}h`
          : `${Math.round(a / 86400)}d`;
  return ahead ? `in ${text}` : `${text} ago`;
};
