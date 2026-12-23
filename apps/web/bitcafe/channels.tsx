/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Channels: hub2's channels and their topic threads (reply threads under a post), with mentions, edits, read marks
// and search, read and written with your own hub key through bitcafe's proxy. An @mention of an agent is the one
// thing that wakes it (an ask, due in 4 h): the composer completes members' ids.
import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { Input } from "@makeplane/propel/components/input";
import { TextArea } from "@makeplane/propel/components/text-area";
import { ChatOutline, HashOutline, SearchOutline } from "@makeplane/propel/icons";
import { setToast } from "@plane/blocks/toast";
import { Body, HubPage, Problem, SpaceTabs, Who, WithSpaces, errorText } from "./common";
import type { HubError, THubChannel, THubHit, THubPage, THubPost } from "./hub";
import { hub, newIdem, timeAgo, useHub } from "./hub";

export default function ChannelsPage() {
  const { workspaceSlug = "" } = useParams();
  return (
    <HubPage title="Channels">
      <WithSpaces workspaceSlug={workspaceSlug}>
        {(spaces) => <Channels workspaceSlug={workspaceSlug} spaces={spaces} />}
      </WithSpaces>
    </HubPage>
  );
}

function Channels({ workspaceSlug, spaces }: { workspaceSlug: string; spaces: string[] }) {
  const [params, setParams] = useSearchParams();
  const space = spaces.includes(params.get("space") ?? "") ? params.get("space")! : spaces[0];
  const thread = Number(params.get("thread")) || null;
  const post = Number(params.get("post")) || null;
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState(""); // searched on Enter, not on every key
  const set = (next: Record<string, string | null>) =>
    setParams((p) => {
      const out = new URLSearchParams(p);
      for (const [k, v] of Object.entries(next)) {
        if (v) out.set(k, v);
        else out.delete(k);
      }
      return out;
    });

  const me = useHub<{ id: string }>(workspaceSlug, "whoami", { space }, 0);
  const [picked, setPicked] = useState<THubPost>();
  // what this page learnt about posts by writing (a reply thread made, an edit): it outlives the reply panel
  const [patches, setPatches] = useState<Record<number, TPatch>>({});
  const patch = (id: number, x: TPatch) =>
    setPatches((all) => {
      const was = all[id];
      // an edit answer that arrives after a newer one keeps the newer text
      const stale = was?.edited_at && x.edited_at && Date.parse(x.edited_at) < Date.parse(was.edited_at);
      return { ...all, [id]: stale ? { ...was, reply_thread: was.reply_thread ?? x.reply_thread } : { ...was, ...x } };
    });
  const list = useHub<{ channels: THubChannel[] }>(workspaceSlug, "channel_list", { space });
  const channels = list.data?.channels ?? [];
  const open = thread ?? channels[0]?.id ?? null;

  return (
    <>
      <aside className="flex w-64 flex-shrink-0 flex-col overflow-hidden border-r border-subtle bg-surface-1">
        <SpaceTabs spaces={spaces} value={space} onChange={(s) => set({ space: s, thread: null, post: null })} />
        <div className="flex px-3 pt-3">
          <Input
            size="md"
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              if (!e.target.value.trim()) setQuery("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") setQuery(typed);
              if (e.key === "Escape") {
                setTyped("");
                setQuery("");
              }
            }}
            placeholder="Search messages…"
            title="Enter searches, Escape clears"
            aria-label="Search messages"
          />
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          <div className="px-2 pb-1 text-caption-sm-medium text-tertiary">Channels</div>
          {list.error ? (
            <div className="px-2 text-body-xs-regular text-danger-primary">{errorText(list.error)}</div>
          ) : null}
          {channels.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setTyped("");
                setQuery("");
                set({ thread: String(c.id), post: null });
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${
                c.id === open ? "bg-layer-transparent-selected" : "hover:bg-layer-transparent-hover"
              }`}
            >
              <HashOutline className="h-3.5 w-3.5 flex-shrink-0 text-tertiary" />
              <span
                className={`min-w-0 flex-1 truncate text-body-sm-${c.unread ? "semibold text-primary" : "regular text-secondary"}`}
              >
                {c.name}
              </span>
              {c.unread ? (
                <Badge size="sm" variant="neutral" label={c.unread >= 100 ? "99+" : String(c.unread)} />
              ) : null}
            </button>
          ))}
          {list.data && channels.length === 0 ? (
            <div className="px-2 text-body-xs-regular text-tertiary">No channels in {space} yet.</div>
          ) : null}
          <NewChannel
            workspaceSlug={workspaceSlug}
            space={space}
            onMade={(id) => {
              void list.mutate();
              set({ thread: String(id), post: null });
            }}
          />
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        {query.trim() ? (
          <Search
            workspaceSlug={workspaceSlug}
            space={space}
            q={query.trim()}
            onOpen={(t, p) => {
              setTyped("");
              setQuery("");
              set({ thread: String(t), post: p ? String(p) : null });
            }}
          />
        ) : open ? (
          <Thread
            key={`${space}:${open}`}
            workspaceSlug={workspaceSlug}
            space={space}
            thread={open}
            me={me.data?.id}
            patches={patches}
            patch={patch}
            openReplies={(p) => {
              setPicked(p);
              set({ thread: String(open), post: String(p.id) });
            }}
            selected={post}
            onRead={() => void list.mutate()}
          />
        ) : list.data ? (
          <Problem title="No channel open" description="Pick a channel, or open one." />
        ) : null}
      </main>
      {post && open && !query.trim() ? (
        <Replies
          key={post}
          workspaceSlug={workspaceSlug}
          space={space}
          thread={open}
          post={post}
          known={picked?.id === post ? picked : undefined}
          patches={patches}
          patch={patch}
          me={me.data?.id}
          onClose={() => set({ post: null })}
        />
      ) : null}
    </>
  );
}

function NewChannel({
  workspaceSlug,
  space,
  onMade,
}: {
  workspaceSlug: string;
  space: string;
  onMade: (id: number) => void;
}) {
  const [name, setName] = useState<string | null>(null);
  if (name === null)
    return (
      <button
        type="button"
        onClick={() => setName("")}
        className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-body-xs-medium text-tertiary hover:bg-layer-transparent-hover"
      >
        + New channel
      </button>
    );
  const make = async () => {
    try {
      const t = await hub.call<{ id: number }>(workspaceSlug, "channel_create", { space, name });
      setName(null);
      onMade(t.id);
    } catch (e) {
      setToast({ type: "error", title: "The channel was not opened", message: errorText(e as HubError) });
    }
  };
  return (
    <form
      className="mt-1 flex gap-1 px-1"
      onSubmit={(e) => {
        e.preventDefault();
        void make();
      }}
    >
      <Input
        size="md"
        value={name}
        onChange={(e) => setName(e.target.value.toLowerCase())}
        placeholder="name (a-z 0-9 -)"
        aria-label="New channel name"
      />
      <Button
        stretch="auto"
        size="sm"
        variant="primary"
        type="submit"
        label="Open"
        disabled={!/^[a-z0-9-]{1,40}$/.test(name)}
      />
    </form>
  );
}

/** A thread's newest page (reading it moves your read mark), older pages on demand, and its composer. */
function Thread(props: {
  workspaceSlug: string;
  space: string;
  thread: number;
  me?: string;
  selected: number | null;
  patches: Record<number, TPatch>;
  patch: (id: number, x: TPatch) => void;
  openReplies: (post: THubPost) => void;
  onRead: () => void;
}) {
  const { workspaceSlug, space, thread } = props;
  const page = useHub<THubPage>(workspaceSlug, "channel_read", { space, thread, limit: 50 }, 8_000);
  const [olderNext, setOlderNext] = useState<string | null | undefined>(undefined);
  const held = useHeld(page.data?.posts, () => setOlderNext(undefined));
  const end = useRef<HTMLDivElement>(null);
  const newest = page.data?.posts.at(-1)?.n;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
    if (newest) props.onRead();
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [newest]);

  const more = olderNext === undefined ? page.data?.more : olderNext !== null;
  const loadOlder = async () => {
    const first = held.posts[0]?.n ?? page.data?.posts[0]?.n;
    if (!first) return;
    const era = held.era.current;
    try {
      const p = await hub.call<THubPage>(workspaceSlug, "thread_posts", { space, thread, before: first, limit: 50 });
      if (era !== held.era.current) return; // history restarted meanwhile: this page would leave a gap
      held.setPosts((o) => merge(p.posts, o));
      setOlderNext(p.more ? (p.next ?? "") : null);
    } catch (e) {
      setToast({ type: "error", title: "Older messages could not be read", message: errorText(e as HubError) });
    }
  };

  if (page.error && !page.data)
    return (
      <Problem
        title="This channel could not be read"
        description={errorText(page.error)}
        onRetry={() => void page.mutate()}
      />
    );
  if (!page.data) return null;
  const t = page.data.thread;
  const posts = merge(held.posts, page.data.posts).map((p) => patched(p, props.patches[p.id]));
  return (
    <>
      <div className="flex items-center gap-2 border-b border-subtle px-5 py-3">
        {t?.scope === "channel" ? (
          <HashOutline className="h-4 w-4 text-tertiary" />
        ) : (
          <ChatOutline className="h-4 w-4 text-tertiary" />
        )}
        <span className="text-body-md-semibold text-primary">{t?.name ?? t?.title ?? t?.key}</span>
        {t?.title && t.name ? <span className="truncate text-body-xs-regular text-tertiary">{t.title}</span> : null}
      </div>
      <div className="flex-1 overflow-y-auto px-5 py-3">
        {more ? (
          <div className="pb-3 text-center">
            <Button stretch="auto" size="sm" variant="ghost" label="Older messages" onClick={() => void loadOlder()} />
          </div>
        ) : null}
        {posts.length === 0 ? (
          <div className="py-8 text-center text-body-sm-regular text-tertiary">No messages yet. Say hello.</div>
        ) : null}
        {posts.map((p, i) => (
          <PostRow
            key={p.id}
            workspaceSlug={workspaceSlug}
            space={space}
            post={p}
            mine={p.from === props.me}
            grouped={
              i > 0 &&
              posts[i - 1].from === p.from &&
              p.kind === "chat" &&
              minutes(posts[i - 1].created_at, p.created_at) < 5
            }
            selected={p.id === props.selected}
            onReplies={t?.scope !== "reply" ? () => props.openReplies(p) : undefined}
            draft={held.draft(p.id)}
            onChanged={(edit) => {
              props.patch(p.id, edit);
              void page.mutate();
            }}
          />
        ))}
        <div ref={end} />
      </div>
      <Composer
        workspaceSlug={workspaceSlug}
        space={space}
        thread={thread}
        placeholder={t?.scope === "channel" ? `Message #${t.name}` : "Reply"}
        send={(text, idem) =>
          hub.call(workspaceSlug, t?.scope === "channel" ? "channel_post" : "thread_reply", {
            space,
            thread,
            text,
            idem,
          })
        }
        onSent={() => void page.mutate()}
      />
    </>
  );
}

type TPatch = { reply_thread?: number; body?: string; edited_at?: string };

/** Of two hub copies of a post, the one with the later edit (the first if neither is newer). */
function newer(a?: THubPost, b?: THubPost) {
  if (!a || !b) return a ?? b;
  return b.edited_at && (!a.edited_at || Date.parse(a.edited_at) < Date.parse(b.edited_at)) ? b : a;
}

/** A post with what this page wrote to it, unless the hub's copy already has it or is newer. */
function patched(p: THubPost, x?: TPatch): THubPost {
  if (!x) return p;
  const edit = x.edited_at && (!p.edited_at || Date.parse(p.edited_at) < Date.parse(x.edited_at));
  return {
    ...p,
    reply_thread: p.reply_thread ?? x.reply_thread ?? null,
    ...(edit ? { body: x.body ?? p.body, edited_at: x.edited_at ?? null } : {}),
  };
}

/**
 * Every post seen while a thread is open, and its edit drafts by post id: refreshes add to it, so no row (or
 * draft) drops away under you. With `onRestart` (a thread with Older messages), a newest page that jumped past
 * what is held (a hidden tab, a lost link) starts it again and bumps `era`, so an older page asked for before
 * that is dropped instead of leaving a gap; drafts stay, and Older messages reaches their posts again. Without
 * it (the reply panel, which has no paging) nothing held is ever dropped.
 * ponytail: grows for as long as the thread stays open; trim it if a thread is ever left open for days.
 */
function useHeld(fresh: THubPost[] | undefined, onRestart?: () => void) {
  const [posts, setPosts] = useState<THubPost[]>([]);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const era = useRef(0);
  useEffect(() => {
    if (!fresh?.length) return;
    const top = posts.at(-1)?.n;
    if (onRestart && top !== undefined && fresh[0].n > top + 1 && !posts.some((p) => p.id === fresh[0].id)) {
      era.current += 1;
      setPosts(fresh);
      onRestart();
    } else setPosts(merge(posts, fresh));
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh]);
  const draft = (id: number): [string | null, (v: string | null) => void] => [
    drafts[id] ?? null,
    (v) => setDrafts(({ [id]: _, ...rest }) => (v === null ? rest : { ...rest, [id]: v })),
  ];
  return { posts, setPosts, era, draft };
}

/** Posts of both lists by id (b's copy wins), oldest first. ponytail: a gap stays if over 50 posts land in one 8 s refresh. */
function merge(a: THubPost[], b: THubPost[]) {
  const byId = new Map(a.map((p) => [p.id, p]));
  for (const p of b) byId.set(p.id, p);
  // oxlint-disable-next-line unicorn/no-array-sort -- a fresh array; toSorted is not in this TS lib
  return [...byId.values()].sort((x, y) => x.n - y.n);
}

const minutes = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / 60_000;

function PostRow(props: {
  workspaceSlug: string;
  space: string;
  post: THubPost;
  mine: boolean;
  grouped: boolean;
  selected: boolean;
  onReplies?: () => void;
  onChanged: (edit: { body: string; edited_at: string }) => void;
  draft?: [string | null, (v: string | null) => void]; // kept by the thread, so it outlives this row
}) {
  const { post: p } = props;
  const own = useState<string | null>(null);
  const [editing, setEditing] = props.draft ?? own;
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (editing === null || saving) return;
    setSaving(true); // the editor is read-only until the hub answers, so nothing typed meanwhile is lost
    try {
      const r = await hub.call<{ edited_at: string }>(props.workspaceSlug, "chat_edit", {
        space: props.space,
        post: p.id,
        text: editing,
      });
      setEditing(null);
      props.onChanged({ body: editing, edited_at: r.edited_at });
    } catch (e) {
      setToast({ type: "error", title: "The edit was not saved", message: errorText(e as HubError) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div
      className={`group relative flex gap-3 rounded-md px-2 ${props.grouped ? "py-0.5" : "pt-2 pb-0.5"} ${props.selected ? "bg-accent-subtle" : "hover:bg-layer-transparent-hover"}`}
    >
      <div className="w-7 flex-shrink-0">{props.grouped ? null : <Who id={p.from} size="sm" />}</div>
      <div className="min-w-0 flex-1">
        {props.grouped ? null : (
          <div className="flex items-baseline gap-2">
            <span className="text-body-sm-semibold text-primary">{p.from}</span>
            <span className="text-caption-sm-regular text-tertiary" title={p.created_at}>
              {timeAgo(p.created_at)}
            </span>
            {p.kind !== "chat" ? <Badge size="xs" variant="neutral" label={p.kind} /> : null}
          </div>
        )}
        {editing === null ? (
          <>
            <Body text={p.body} />
            {p.edited_at ? <span className="text-caption-sm-regular text-tertiary">(edited)</span> : null}
          </>
        ) : (
          <div className="mt-1 flex flex-col gap-2">
            <TextArea
              surface="field"
              size="md"
              autoResize
              value={editing}
              readOnly={saving}
              onChange={(e) => setEditing(e.target.value)}
            />
            <div className="flex gap-2">
              <Button
                stretch="auto"
                size="sm"
                variant="primary"
                label="Save"
                disabled={saving || !editing.trim()}
                onClick={() => void save()}
              />
              <Button
                stretch="auto"
                size="sm"
                variant="secondary"
                label="Cancel"
                disabled={saving}
                onClick={() => setEditing(null)}
              />
            </div>
          </div>
        )}
        {props.onReplies && p.replies > 0 ? (
          <button
            type="button"
            onClick={props.onReplies}
            className="mt-1 flex items-center gap-1 text-caption-sm-medium text-accent-primary"
          >
            <ChatOutline className="h-3 w-3" />
            {p.replies} {p.replies === 1 ? "reply" : "replies"}
            {p.replies_unread ? <Badge size="xs" variant="neutral" label={`${p.replies_unread} new`} /> : null}
            {p.last_reply_at ? <span className="text-tertiary">· {timeAgo(p.last_reply_at)}</span> : null}
          </button>
        ) : null}
      </div>
      {editing === null ? (
        <div className="absolute top-1 right-2 hidden gap-1 group-hover:flex">
          {props.onReplies ? (
            <Button stretch="auto" size="sm" variant="ghost" label="Reply in thread" onClick={props.onReplies} />
          ) : null}
          {props.mine && p.kind === "chat" ? (
            <Button stretch="auto" size="sm" variant="ghost" label="Edit" onClick={() => setEditing(p.body)} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** A post's topic thread (its reply thread) beside the channel; the first reply makes it. */
function Replies(props: {
  workspaceSlug: string;
  space: string;
  thread: number;
  post: number;
  known?: THubPost;
  patches: Record<number, TPatch>;
  patch: (id: number, x: TPatch) => void;
  me?: string;
  onClose: () => void;
}) {
  const { workspaceSlug, space, post } = props;
  const root = useHub<THubPage>(workspaceSlug, "thread_posts", { space, thread: props.thread, limit: 100 }, 0);
  const base = newer(
    root.data?.posts.find((p) => p.id === post),
    props.known
  );
  const parent = base && patched(base, props.patches[post]);
  const replyThread = parent?.reply_thread ?? props.patches[post]?.reply_thread ?? null;
  const replies = useHub<THubPage>(
    workspaceSlug,
    "channel_read",
    replyThread ? { space, thread: replyThread, limit: 100 } : null,
    8_000
  );
  const held = useHeld(replies.data?.posts);
  return (
    <aside className="flex w-96 flex-shrink-0 flex-col overflow-hidden border-l border-subtle bg-surface-1">
      <div className="flex items-center gap-2 border-b border-subtle px-4 py-3">
        <ChatOutline className="h-4 w-4 text-tertiary" />
        <span className="flex-1 text-body-md-semibold text-primary">Thread</span>
        <Button stretch="auto" size="sm" variant="ghost" label="Close" onClick={props.onClose} />
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-3">
        {parent ? (
          <PostRow
            workspaceSlug={workspaceSlug}
            space={space}
            post={parent}
            mine={parent.from === props.me}
            grouped={false}
            selected={false}
            onChanged={(edit) => {
              props.patch(post, edit);
              void root.mutate();
            }}
          />
        ) : root.data ? (
          <div className="px-2 text-body-xs-regular text-tertiary">
            This message is older than the channel's last 100: its replies show in search.
          </div>
        ) : null}
        <div className="my-2 border-t border-subtle" />
        {replies.error ? (
          <div className="px-2 text-body-xs-regular text-danger-primary">{errorText(replies.error)}</div>
        ) : null}
        {merge(held.posts, replies.data?.posts ?? []).map((raw) => {
          const p = patched(raw, props.patches[raw.id]);
          return (
            <PostRow
              key={p.id}
              workspaceSlug={workspaceSlug}
              space={space}
              post={p}
              mine={p.from === props.me}
              grouped={false}
              selected={false}
              draft={held.draft(p.id)}
              onChanged={(edit) => {
                props.patch(p.id, edit);
                void replies.mutate();
              }}
            />
          );
        })}
        {!replyThread && root.data ? (
          <div className="px-2 text-body-xs-regular text-tertiary">No replies yet.</div>
        ) : null}
      </div>
      <Composer
        workspaceSlug={workspaceSlug}
        space={space}
        thread={props.thread}
        placeholder="Reply in thread"
        send={async (text, idem) => {
          const r = await hub.call<{ thread: number }>(workspaceSlug, "thread_reply", { space, post, text, idem });
          props.patch(post, { reply_thread: r.thread });
        }}
        onSent={() => {
          void root.mutate();
          void replies.mutate();
        }}
      />
    </aside>
  );
}

/** Enter sends, Shift+Enter breaks the line; @ completes the ids this thread may mention. */
function Composer(props: {
  workspaceSlug: string;
  space: string;
  thread: number;
  placeholder: string;
  send: (text: string, idem: string) => Promise<unknown>;
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  // a retry of the same text keeps its idem (it lands once); changed text is a new message with a new one
  const tried = useRef<{ text: string; idem: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const members = useHub<{ members: { id: string }[] }>(
    props.workspaceSlug,
    "channel_members",
    { space: props.space, thread: props.thread },
    0
  );
  const partial = /(?:^|\s)@([A-Za-z0-9._-]*)$/.exec(text)?.[1];
  const matches = useMemo(
    () =>
      partial === undefined
        ? []
        : (members.data?.members ?? [])
            .map((m) => m.id)
            .filter((id) => id.startsWith(partial))
            .slice(0, 6),
    [partial, members.data]
  );
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const sent = text;
    if (tried.current?.text !== sent) tried.current = { text: sent, idem: newIdem() };
    try {
      await props.send(sent, tried.current.idem);
      tried.current = null;
      setText((t) => (t === sent ? "" : t)); // keep anything typed while it was sending
      props.onSent();
    } catch (e) {
      setToast({ type: "error", title: "The message was not sent", message: errorText(e as HubError) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="px-4 pt-2 pb-3">
      {matches.length ? (
        <div className="mb-2 flex flex-wrap gap-1">
          {matches.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => setText((t) => `${t.slice(0, t.length - (partial?.length ?? 0))}${id} `)}
              className="flex items-center gap-1 rounded-md border border-subtle bg-layer-1 px-2 py-0.5 text-body-xs-medium text-secondary hover:bg-layer-1-hover"
            >
              <Who id={id} size="xs" />@{id}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex items-end gap-2 rounded-lg border border-subtle bg-surface-2 p-1.5 focus-within:border-strong">
        <div className="min-w-0 flex-1">
          <TextArea
            surface="field"
            size="md"
            autoResize
            value={text}
            placeholder={props.placeholder}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </div>
        <Button
          stretch="auto"
          size="sm"
          variant="primary"
          label="Send"
          disabled={busy || !text.trim()}
          onClick={() => void submit()}
        />
      </div>
      <div className="mt-1 px-1 text-caption-sm-regular text-tertiary">
        An @mention asks that member, due in 4 hours; nobody else is woken.
      </div>
    </div>
  );
}

function Search(props: {
  workspaceSlug: string;
  space: string;
  q: string;
  onOpen: (thread: number, post: number | null) => void;
}) {
  const hits = useHub<{ posts: THubHit[] }>(
    props.workspaceSlug,
    "search",
    { space: props.space, q: props.q, limit: 50 },
    0
  );
  return (
    <div className="flex-1 overflow-y-auto px-5 py-3">
      <div className="mb-2 flex items-center gap-2 text-body-sm-semibold text-secondary">
        <SearchOutline className="h-4 w-4" /> Results for “{props.q}”
      </div>
      {hits.error ? <div className="text-body-xs-regular text-danger-primary">{errorText(hits.error)}</div> : null}
      {hits.data?.posts.length === 0 ? (
        <div className="text-body-sm-regular text-tertiary">Nothing matches.</div>
      ) : null}
      {(hits.data?.posts ?? []).map((h) => (
        <button
          key={h.id}
          type="button"
          onClick={() => props.onOpen(h.thread, null)}
          className="mb-2 block w-full rounded-md border border-subtle bg-layer-1 p-3 text-left hover:bg-layer-1-hover"
        >
          <div className="mb-1 flex items-center gap-2 text-caption-sm-regular text-tertiary">
            <Who id={h.from} size="xs" />
            <span className="text-body-xs-medium text-primary">{h.from}</span>
            {h.channel ? <span>#{h.channel}</span> : null}
            {h.scope === "reply" ? <span>in a thread</span> : null}
            <span className="ml-auto">{timeAgo(h.created_at)}</span>
          </div>
          <Body text={h.body} />
        </button>
      ))}
    </div>
  );
}
