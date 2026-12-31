// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// The one door through which agents change pages and work items: POST /keep/<workspace> with the agent's own X-Api-Key
// and {op, ...}. bitcafe/cli/plane is its command. It runs beside Plane's live server from the same image; the rules
// about blocks are in blocks.mjs, all others and the log in apps/api/bitcafe/changes.py.
import http from "node:http";
import { alike, ownAfter, join, owned, plan, read, Refused, show, split, takeBack, whole } from "./blocks.mjs";
import { carryOut, holds, html, open, takesAway } from "./page.mjs";

const API = process.env.API_BASE_URL ?? "http://api:8000";
const SECRET = process.env.LIVE_SERVER_SECRET_KEY ?? "";
const MOST = 1_000_000; // characters of a request
const SAVED = Number(process.env.SAVED_WITHIN ?? 20_000); // Plane saves an open page at the latest ten seconds later

async function ask(who, op, body) {
  const answer = await fetch(`${API}/api/v1/workspaces/${encodeURIComponent(who.slug)}/keep/${op}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Api-Key": who.key, "live-server-secret-key": SECRET },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => {
    if (e.cause?.code === "ECONNREFUSED") throw new Refused("Plane is away: try again in a minute", 503); // nothing sent
    throw e;
  });
  const said = await answer.json().catch(() => ({}));
  if (!answer.ok)
    throw new Refused(
      said.error ?? said.detail ?? `Plane says ${answer.status} ${JSON.stringify(said)}`,
      answer.status
    );
  return said;
}

/** The text now and whose each block is, for a page from the open page itself. `f` gets both; the page is closed after. */
async function withText(who, thing, f) {
  if (thing.kind === "item" || thing.archived) {
    const now = split(thing.html);
    // a work item that no person ever wrote in is agents' whole, also what they wrote past this door
    const own = thing.kind === "item" && !thing.person.text ? now.map(() => true) : owned(thing.text, now);
    return f({ now, own, before: thing.html });
  }
  const page = await open({ slug: who.slug, page: thing.id, session: thing.session });
  try {
    const now = page.blocks();
    return await f({ now, own: owned(thing.text, now), before: page.html(), page });
  } finally {
    page.close();
  }
}

/** Waits until Plane's database holds an update of a page. */
async function saved(who, id, update) {
  for (const end = Date.now() + SAVED; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const { binary } = await ask(who, "saved", { id });
    if (holds(Buffer.from(binary, "base64"), update)) return true;
  }
  return false;
}

const common = (body) => ({ why: body.why, run: body.run, chat: body.chat });

/** One change of a text. `make` turns the text now into a plan; it is asked again when somebody wrote in between. */
async function write(who, look, make, more) {
  for (let turn = 0; turn < 3; turn++) {
    const thing = await look();
    const done = await withText(who, thing, async ({ now, own, before, page }) => {
      const p = make(now, own, thing);
      const row = { id: thing.id, prev: thing.prev, field: "text", before, own: ownAfter(p, own), ...more };
      if (!page) {
        whole(before, now);
        const nodes = now.map((b) => b.node);
        nodes.splice(p.at, p.out, ...p.nodes);
        return ask(who, "change", { ...row, after: changed(now, join(nodes) || "<p></p>") });
      }
      const copy = carryOut(page.doc, p);
      if (takesAway(page.doc, copy)) await page.alone();
      const said = await ask(who, "change", { ...row, after: changed(now, html(copy)) }); // the row says `unsure`
      const update = await page.write(copy, before);
      if (!update) {
        await ask(who, "settle", { change: said.id, state: "failed" });
        return null;
      }
      await page.save();
      if (!(await saved(who, thing.id, update).catch(() => false))) return said;
      await ask(who, "settle", { change: said.id, state: "done" });
      return { ...said, state: "done" };
    });
    if (done) return done;
  }
  throw new Refused("somebody is writing in it just now: try again in a minute");
}

function changed(now, after) {
  if (alike(split(after), now)) throw new Refused("it says that already");
  return after;
}

/** Puts a work item away, or brings it back; whether it may is for the API to say. */
function archive(who, thing, on, more) {
  if (thing.kind !== "item")
    throw new Refused(
      "a page cannot be archived by this command yet: ask a person to do it in Plane, or write as its first line: Over since DATE, see ...",
      400
    );
  const [before, after] = on ? ["", "archived"] : ["archived", ""];
  return ask(who, "change", { id: thing.id, prev: thing.prev, field: "archived", before, after, ...more });
}

const ops = {
  async read(who, body) {
    const thing = await ask(who, "look", { ref: body.ref });
    return withText(who, thing, ({ now, own }) => ({
      kind: thing.kind,
      id: thing.id,
      name: thing.name,
      key: thing.key,
      state: thing.status,
      archived: thing.archived,
      unsure: thing.unsure,
      blocks: now
        .map((b, i) => ({ name: b.name, agent: own[i], blank: b.blank, text: show(b, body.html) }))
        .filter((b) => !b.blank),
    }));
  },
  async new(who, body) {
    const text = body.text ? join(read(String(body.text), body.html)) : "<p></p>";
    return ask(who, "new", {
      kind: body.kind,
      project: body.project,
      name: body.name,
      description_html: text,
      ...common(body),
    });
  },
  async text(who, body) {
    const { op, block } = body,
      nodes = read(String(body.text ?? ""), body.html);
    const look = () => ask(who, "look", { ref: body.ref });
    return write(who, look, (now, own) => plan({ op, block, nodes }, now, own), { verb: op, ...common(body) });
  },
  async close(who, body) {
    const thing = await ask(who, "look", { ref: body.ref });
    if (thing.kind !== "item") throw new Refused("a page is not closed: archive it", 400);
    return ask(who, "change", {
      id: thing.id,
      prev: thing.prev,
      field: "state",
      verb: "close",
      before: thing.status,
      after: body.state ?? "",
      ...common(body),
    });
  },
  async archive(who, body) {
    const thing = await ask(who, "look", { ref: body.ref });
    return archive(who, thing, true, { verb: "archive", ...common(body) });
  },
  async undo(who, body) {
    const look = () => ask(who, "look", { undo: body.change });
    const thing = await look(),
      row = thing.undo;
    const more = { verb: "undo", undoes: row.id, ...common(body) };
    const already = thing.later.find((r) => r.undoes === row.id);
    if (already) throw new Refused(`change ${row.id} is undone already, by change ${already.id}`);
    if (row.verb === "new")
      throw new Refused(
        `change ${row.id} made it, and that is not undone: close the work item and then archive it (both can be undone); a page: ask a person to archive it in Plane`,
        400
      );
    if (row.state !== "done" || ["undo", "claim"].includes(row.verb))
      throw new Refused(`change ${row.id} cannot be undone: it is ${row.state === "done" ? "no change" : row.state}`);
    if (row.field === "archived") return archive(who, thing, false, more);
    if (row.field === "state")
      return ask(who, "change", {
        id: thing.id,
        prev: thing.prev,
        field: "state",
        before: row.after,
        after: row.before,
        ...more,
      });
    return write(who, look, (now, own, t) => takeBack(t.undo, t.later, now, own), more);
  },
  /** A lead looked at the page and says whether an unsure change stands there. */
  settle: (who, body) => ask(who, "settle", { change: body.change, state: body.state, ...common(body) }),
  log: (who, body) => ask(who, "log", body),
};

const lines = new Map();
/** For one page or work item one after the other, each until it is saved. */
async function inTurn(who, body, f) {
  const { id } =
    body.op === "new" ? {} : await ask(who, "look", body.change ? { undo: body.change } : { ref: body.ref });
  const mine = (lines.get(id) ?? Promise.resolve()).then(f),
    end = mine.catch(() => {}).then(() => lines.get(id) === end && lines.delete(id));
  lines.set(id, end);
  return mine;
}

async function handle(req) {
  const slug = /^\/keep\/([\w-]+)\/?$/.exec(req.url)?.[1];
  if (req.method !== "POST" || !slug) throw new Refused("POST /keep/<workspace>", 404);
  let text = "";
  for await (const c of req.setEncoding("utf8")) if ((text += c).length > MOST) throw new Refused("too long", 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {}
  const name = ["set", "after", "before", "append"].includes(body?.op) ? "text" : body?.op;
  if (!Object.hasOwn(ops, name ?? "")) throw new Refused("no such op", 400);
  if (!["read", "log"].includes(name) && !String(body.why ?? "").trim()) throw new Refused("say why", 400);
  const who = { slug, key: String(req.headers["x-api-key"] ?? "") };
  return name === "log" ? ops.log(who, body) : inTurn(who, body, () => ops[name](who, body));
}

if (!SECRET) throw new Error("LIVE_SERVER_SECRET_KEY is not set");
export const server = http
  .createServer(async (req, res) => {
    let status = 200,
      out;
    try {
      out = await handle(req);
    } catch (e) {
      status = e instanceof Refused ? e.status : 500;
      if (status === 500) console.error("door:", e);
      out = { error: status === 500 ? "the door failed: read it again to see what stands there" : e.message };
    }
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(out));
  })
  .listen(Number(process.env.PORT ?? 3100), () => console.log("door on", server.address().port));
