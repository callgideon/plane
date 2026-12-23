/**
 * Copyright (c) 2026-present Cambria Research and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Agent inbox: one inbox per agent of a hub2 space. "You" holds the asks addressed to you (answer them here); each
// agent shows what waits on it, what it waits on, and its asks to you. All of it is hub2's (needs_me, board_waits,
// board_agents), read with your own hub key through bitcafe's proxy.
import { useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Badge } from "@makeplane/propel/components/badge";
import { Button } from "@makeplane/propel/components/button";
import { TextArea } from "@makeplane/propel/components/text-area";
import { InboxOutline } from "@makeplane/propel/icons";
import { setToast } from "@plane/blocks/toast";
import { Body, HubPage, Problem, SpaceTabs, Who, WithSpaces, errorText } from "./common";
import type { HubError, THubAgent, THubAsk, THubWait } from "./hub";
import { hub, newIdem, timeAgo, useHub } from "./hub";

const ME = "";

export default function AgentInboxPage() {
  const { workspaceSlug = "" } = useParams();
  return (
    <HubPage title="Agent inbox" icon={<InboxOutline className="h-4 w-4 text-tertiary" />}>
      <WithSpaces workspaceSlug={workspaceSlug}>
        {(spaces) => <Inbox workspaceSlug={workspaceSlug} spaces={spaces} />}
      </WithSpaces>
    </HubPage>
  );
}

function Inbox({ workspaceSlug, spaces }: { workspaceSlug: string; spaces: string[] }) {
  const [params, setParams] = useSearchParams();
  const space = spaces.includes(params.get("space") ?? "") ? params.get("space")! : spaces[0];
  const who = params.get("agent") ?? ME;
  const pick = (next: { space?: string; agent?: string }) =>
    setParams((p) => {
      const out = new URLSearchParams(p);
      if (next.space !== undefined) {
        out.set("space", next.space);
        out.delete("agent");
      }
      if (next.agent !== undefined) {
        if (next.agent) out.set("agent", next.agent);
        else out.delete("agent");
      }
      return out;
    });

  const asks = useHub<{ asks: THubAsk[]; total: number }>(workspaceSlug, "needs_me", { space, limit: 200 });
  const waits = useHub<{ waits: THubWait[] }>(workspaceSlug, "board_waits", { space });
  const agents = useHub<{ agents: THubAgent[] }>(workspaceSlug, "board_agents", { space }, 60_000);

  const rows = useMemo(() => {
    const list = (agents.data?.agents ?? []).filter((a) => a.status === "active");
    const on = (id: string) => (waits.data?.waits ?? []).filter((w) => w.waited_on === id).length;
    const from = (id: string) => (asks.data?.asks ?? []).filter((a) => a.from === id).length;
    return (
      list
        .map((a) => ({ id: a.id, role: a.role, last: a.last_at, waiting: on(a.id), toYou: from(a.id) }))
        // oxlint-disable-next-line unicorn/no-array-sort -- a new array from map
        .sort((x, y) => y.toYou + y.waiting - (x.toYou + x.waiting) || x.id.localeCompare(y.id))
    );
  }, [agents.data, waits.data, asks.data]);

  return (
    <>
      <aside className="flex w-72 flex-shrink-0 flex-col overflow-hidden border-r border-subtle bg-surface-1">
        <SpaceTabs spaces={spaces} value={space} onChange={(s) => pick({ space: s })} />
        <div className="flex-1 overflow-y-auto p-2">
          <Row
            active={who === ME}
            onClick={() => pick({ agent: ME })}
            label="You"
            sub="Asks addressed to you"
            count={asks.data?.total ?? 0}
            urgent={(asks.data?.asks ?? []).some((a) => a.overdue)}
          />
          <div className="px-2 pt-4 pb-1 text-caption-sm-medium text-tertiary">Agents in {space}</div>
          {agents.error ? (
            <div className="px-2 text-body-xs-regular text-danger-primary">{errorText(agents.error)}</div>
          ) : null}
          {rows.map((r) => (
            <Row
              key={r.id}
              active={who === r.id}
              onClick={() => pick({ agent: r.id })}
              label={r.id}
              sub={`${r.role}${r.last ? ` · active ${timeAgo(r.last)}` : ""}`}
              count={r.toYou + r.waiting}
              avatar
            />
          ))}
          {agents.data && rows.length === 0 ? (
            <div className="px-2 text-body-xs-regular text-tertiary">No active agents in {space}.</div>
          ) : null}
        </div>
      </aside>
      <main className="flex-1 overflow-y-auto">
        {who === ME ? (
          <Asks
            workspaceSlug={workspaceSlug}
            space={space}
            asks={asks.data?.asks}
            error={asks.error}
            onDone={() => void asks.mutate()}
          />
        ) : (
          <AgentInbox
            workspaceSlug={workspaceSlug}
            space={space}
            agent={who}
            asks={(asks.data?.asks ?? []).filter((a) => a.from === who)}
            waits={waits.data?.waits ?? []}
            error={waits.error ?? asks.error}
            onDone={() => void asks.mutate()}
          />
        )}
      </main>
    </>
  );
}

function Row(props: {
  active: boolean;
  onClick: () => void;
  label: string;
  sub: string;
  count: number;
  urgent?: boolean;
  avatar?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${
        props.active ? "bg-layer-transparent-selected" : "hover:bg-layer-transparent-hover"
      }`}
    >
      {props.avatar ? <Who id={props.label} size="sm" /> : <InboxOutline className="h-4 w-4 text-secondary" />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body-sm-medium text-primary">{props.label}</span>
        <span className="block truncate text-caption-sm-regular text-tertiary">{props.sub}</span>
      </span>
      {props.count > 0 ? (
        <Badge size="sm" variant={props.urgent ? "danger" : "neutral"} label={String(props.count)} />
      ) : null}
    </button>
  );
}

function Section(props: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="px-6 py-4">
      <h3 className="mb-2 flex items-center gap-2 text-body-sm-semibold text-secondary">
        {props.title}
        {props.count ? <Badge size="sm" variant="neutral" label={String(props.count)} /> : null}
      </h3>
      <div className="flex flex-col gap-2">{props.children}</div>
    </section>
  );
}

function Asks(props: { workspaceSlug: string; space: string; asks?: THubAsk[]; error?: HubError; onDone: () => void }) {
  // a failed refresh keeps the cards (and any answer being written) mounted, with the error above them
  if (props.error && !props.asks)
    return <Problem title="Your asks could not be read" description={errorText(props.error)} onRetry={props.onDone} />;
  if (!props.asks) return null;
  const stale = props.error ? (
    <div className="px-6 pt-3 text-body-xs-regular text-danger-primary">
      Could not refresh: {errorText(props.error)}
    </div>
  ) : null;
  if (props.asks.length === 0)
    return <Problem title="Nothing waits on you" description={`No open asks in ${props.space}.`} />;
  return (
    <>
      {stale}
      <Section title="Waiting on you" count={props.asks.length}>
        {props.asks.map((a) => (
          <AskCard key={a.id} workspaceSlug={props.workspaceSlug} space={props.space} ask={a} onDone={props.onDone} />
        ))}
      </Section>
    </>
  );
}

function AskCard({
  workspaceSlug,
  space,
  ask,
  onDone,
}: {
  workspaceSlug: string;
  space: string;
  ask: THubAsk;
  onDone: () => void;
}) {
  const [text, setText] = useState("");
  // a retry of the same answer keeps its idem; a different answer gets a new one
  const tried = useRef<{ key: string; idem: string } | null>(null);
  const [busy, setBusy] = useState(false); // also stays on once answered: the card is locked until the list drops it
  const [answered, setAnswered] = useState(false);
  const send = async (answer: { text?: string; option?: string }) => {
    setBusy(true);
    const key = JSON.stringify(answer);
    if (tried.current?.key !== key) tried.current = { key, idem: newIdem() };
    try {
      await hub.call(workspaceSlug, "answer", { space, ask: ask.id, idem: tried.current.idem, ...answer });
      tried.current = null;
      setAnswered(true);
      onDone();
    } catch (e) {
      setToast({ type: "error", title: "The answer was not sent", message: errorText(e as HubError) });
      setBusy(false);
    }
  };
  const thread = ask.channel_thread ?? ask.thread;
  return (
    <div className="rounded-md border border-subtle bg-layer-1 p-3">
      <div className="mb-1 flex items-center gap-2">
        <Who id={ask.from} size="xs" />
        <span className="text-body-xs-medium text-primary">{ask.from}</span>
        {ask.channel ? <span className="text-caption-sm-regular text-tertiary">in #{ask.channel}</span> : null}
        <span
          className={`ml-auto text-caption-sm-regular ${ask.overdue && !answered ? "text-danger-primary" : "text-tertiary"}`}
        >
          {answered ? "answered" : ask.overdue ? "overdue" : `due ${timeAgo(ask.deadline)}`}
        </span>
      </div>
      <Body text={ask.body} />
      {ask.options?.length ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {ask.options.map((o) => (
            <Button
              stretch="auto"
              key={o}
              size="sm"
              variant={o === ask.default_option ? "primary" : "secondary"}
              label={o}
              disabled={busy}
              onClick={() => void send({ option: o })}
            />
          ))}
        </div>
      ) : null}
      <div className="mt-2 flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <TextArea
            surface="field"
            size="md"
            autoResize
            value={text}
            readOnly={busy}
            placeholder="Answer in your words"
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <Button
          stretch="auto"
          size="sm"
          variant="primary"
          label="Answer"
          disabled={busy || !text.trim()}
          onClick={() => void send({ text })}
        />
      </div>
      {thread ? (
        <Link
          to={`/${workspaceSlug}/channels?space=${space}&thread=${thread}${ask.mention_of ? `&post=${ask.mention_of}` : ""}`}
          className="mt-2 inline-block text-caption-sm-medium text-accent-primary"
        >
          Open the conversation
        </Link>
      ) : null}
    </div>
  );
}

function AgentInbox(props: {
  workspaceSlug: string;
  space: string;
  agent: string;
  asks: THubAsk[];
  waits: THubWait[];
  error?: HubError;
  onDone: () => void;
}) {
  const on = props.waits.filter((w) => w.waited_on === props.agent);
  const by = props.waits.filter((w) => w.waiter === props.agent);
  return (
    <>
      <div className="flex items-center gap-3 border-b border-subtle px-6 py-4">
        <Who id={props.agent} size="md" />
        <div>
          <div className="text-h6-semibold text-primary">{props.agent}</div>
          <div className="text-caption-sm-regular text-tertiary">Inbox in {props.space}</div>
        </div>
      </div>
      {props.error ? (
        <Problem title="This inbox could not be read" description={errorText(props.error)} onRetry={props.onDone} />
      ) : null}
      <Section title="Asks to you" count={props.asks.length}>
        {props.asks.length === 0 ? <Empty text={`No open asks from ${props.agent}.`} /> : null}
        {props.asks.map((a) => (
          <AskCard key={a.id} workspaceSlug={props.workspaceSlug} space={props.space} ask={a} onDone={props.onDone} />
        ))}
      </Section>
      <Section title="Waiting on this agent" count={on.length}>
        {on.length === 0 ? <Empty text="Nobody waits on it." /> : null}
        {on.map((w) => (
          <WaitRow key={w.id} wait={w} other={w.waiter} label="from" />
        ))}
      </Section>
      <Section title="It waits on" count={by.length}>
        {by.length === 0 ? <Empty text="It waits on nobody." /> : null}
        {by.map((w) => (
          <WaitRow key={w.id} wait={w} other={w.waited_on} label="on" />
        ))}
      </Section>
    </>
  );
}

function WaitRow({ wait, other, label }: { wait: THubWait; other: string; label: string }) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-subtle bg-layer-1 px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-body-sm-regular text-primary">{wait.topic}</span>
      <span className="text-caption-sm-regular text-tertiary">
        {label} {other}
        {wait.task_id ? ` · task ${wait.task_id}` : ""}
      </span>
      <span className={`text-caption-sm-regular ${wait.overdue ? "text-danger-primary" : "text-tertiary"}`}>
        {wait.overdue ? "overdue" : `due ${timeAgo(wait.deadline)}`}
      </span>
    </div>
  );
}

const Empty = ({ text }: { text: string }) => <div className="text-body-xs-regular text-tertiary">{text}</div>;
