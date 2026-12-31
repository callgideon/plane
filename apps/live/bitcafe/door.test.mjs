// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// node --test: the door between a live server, with people on the page or not, and an API that keeps its rows in memory.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, afterEach, beforeEach, test } from "node:test";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { Server } from "@hocuspocus/server";
import { getBinaryDataFromDocumentEditorHTMLString as binary } from "@plane/editor/server";
import WebSocket from "ws";
import * as Y from "yjs";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (f) => {
  for (let i = 0; !f(); i++) {
    assert.ok(i < 300, `never: ${f}`);
    await sleep(10);
  }
};
const say = (doc) =>
  doc
    .getXmlFragment("default")
    .toString()
    .replaceAll(/<(paragraph|heading)[^>]*>(.*?)<\/\1>/g, (_, kind, words) =>
      kind === "heading" ? `# ${words}|` : `${words}|`
    );

// the database has what was saved; as in Plane, a page is saved some time after a change, or when the last one leaves
let page, database, saves;
const text = () => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, database);
  return say(doc);
};
process.env.LIVE_SERVER_SECRET_KEY = "secret";
await import("./alone.mjs"); // as in front of Plane's live server
let slow; // the time it takes to let somebody in
const live = new Server({
  port: 0,
  quiet: true,
  stopOnSignals: false,
  debounce: 400,
  maxDebounce: 400,
  onAuthenticate: async ({ token }) => {
    assert.equal(JSON.parse(token).cookie, "c");
    if (slow) await sleep(slow);
  },
  onLoadDocument: async ({ document }) => {
    Y.applyUpdate(document, database);
    return document;
  },
  onStoreDocument: async ({ document }) => {
    if (saves) database = Y.encodeStateAsUpdate(document);
  },
});
await live.listen();

const people = [];
/** A person with the page open, or on the way in, by the same client as in a browser. */
function comes() {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${live.address.port}`,
    WebSocketPolyfill: WebSocket,
  });
  const p = new HocuspocusProvider({
    websocketProvider,
    name: page,
    token: JSON.stringify({ cookie: "c" }),
    onAuthenticationFailed: ({ reason }) => (me.turnedAway = reason),
    onStateless: ({ payload }) => me.heard.push(payload),
  });
  p.attach();
  const me = {
    heard: [],
    in: () => p.synced,
    sees: () => say(p.document),
    type: (i, words, at = 0) => p.document.getXmlFragment("default").get(i).get(0).insert(at, words),
    says: (words) => p.sendStateless(words),
    leave() {
      p.destroy();
      websocketProvider.destroy();
    },
  };
  people.push(me);
  return me;
}
async function person() {
  const me = comes();
  await until(me.in);
  return me;
}

let thing, rows, asked, onChange, refuse;
const api = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  body = JSON.parse(body);
  const op = req.url.split("/").at(-2);
  asked.push([op, body]);
  assert.deepEqual([req.headers["x-api-key"], req.headers["live-server-secret-key"]], ["key", "secret"]);
  let status = 200,
    out = {};
  const last = rows.at(-1);
  if (op === "look") {
    out = {
      kind: "page",
      id: page,
      name: "P",
      session: { id: "u", cookie: "c" },
      prev: last?.id ?? null,
      text: rows.filter((r) => r.state === "done" && r.field === "text").at(-1) ?? null,
      unsure: last?.state === "unsure" ? last.id : null,
      ...thing,
    };
    if (body.undo)
      Object.assign(out, {
        undo: rows.find((r) => r.id === body.undo),
        later: rows.filter((r) => r.id > body.undo && r.state !== "failed"),
      });
  } else if (op === "saved") {
    out = { binary: Buffer.from(database).toString("base64") };
  } else if (op === "change") {
    if (refuse.length) [status, out] = refuse.shift();
    else if (body.prev !== (last?.id ?? null) || last?.state === "unsure")
      [status, out] = [409, { error: "another agent" }];
    else {
      out = { ...body, id: rows.length + 1, state: thing.kind === "item" ? "done" : "unsure" };
      rows.push({ ...out, seen: text() });
      await onChange?.();
    }
  } else if (op === "settle") rows.find((r) => r.id === body.change).state = body.state;
  res.writeHead(status).end(JSON.stringify(out));
});
await new Promise((ok) => api.listen(0, ok));

Object.assign(process.env, {
  LIVE_URL: `ws://127.0.0.1:${live.address.port}`,
  API_BASE_URL: `http://127.0.0.1:${api.address().port}`,
  SAVED_WITHIN: "1500",
  PORT: "0",
});
const { server } = await import("./door.mjs");
const { open } = await import("./page.mjs");
const ask = async (body, path = "/keep/w", method = "POST") => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { "X-Api-Key": "key" },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
  const out = await r.json();
  return r.status === 200 ? out : `${r.status} ${out.error}`;
};
const change = (op, more) => ask({ op, ref: "page", why: "w", ...more });
const undo = (id) => ask({ op: "undo", change: id, why: "w" });
const names = async () =>
  Object.fromEntries((await ask({ op: "read", ref: "page" })).blocks.map((b) => [b.text, b.name]));
const verdicts = () => rows.map((r) => r.state).join();

beforeEach(() => {
  [thing, asked, onChange, refuse, saves, slow] = [{}, [], null, [], true, 0];
  page = crypto.randomUUID();
  process.env.ALONE_AFTER = "0";
  Object.assign(live.hocuspocus.configuration, { debounce: 400, maxDebounce: 400 });
  database = binary("<p>one</p><p>two</p>");
  rows = [{ id: 1, state: "done", field: "text", verb: "new", before: "", after: "<p>one</p><p>two</p>", own: null }];
});
afterEach(async () => {
  for (const p of people.splice(0)) p.leave();
  await until(() => !live.hocuspocus.documents.size);
});
after(async () => {
  for (const s of [server, api]) (s.close(), s.closeAllConnections());
  await live.destroy();
});

test("a change is in the log before it is in the page, and done when it is saved", async () => {
  const out = await change("set", { block: (await names()).one, text: "1" });
  assert.deepEqual([out.id, out.state, text()], [2, "done", "1|two|"]);
  assert.deepEqual([rows[1].state, rows[1].seen], ["done", "one|two|"]);
  assert.deepEqual([rows[1].verb, rows[1].why, rows[1].prev, rows[1].own], ["set", "w", 1, [0, 1]]);
  assert.match(rows[1].after, /1.*two/);
  assert.equal((await undo(2)).undoes, 2);
  assert.equal(text(), "one|two|");
  assert.match(await undo(2), /409 change 2 is undone already, by change 3/);
  assert.match(await undo(3), /409 change 3 cannot be undone/);
});

test("a change that Plane does not save is unsure, and stays so until a lead settles it", async () => {
  saves = false;
  assert.equal((await change("append", { text: "x" })).state, "unsure");
  assert.deepEqual([verdicts(), text()], ["done,unsure", "one|two|"]);
  assert.equal((await ask({ op: "read", ref: "page" })).unsure, 2);
  assert.match(await change("append", { text: "y" }), /409/);
  assert.equal(verdicts(), "done,unsure", "nothing guesses");
  assert.match(await ask({ op: "settle", change: 2, state: "failed" }), /400 say why/);
  await ask({ op: "settle", change: 2, state: "failed", why: "it is not there" });
  saves = true;
  assert.equal((await change("append", { text: "y" })).state, "done");
});

test("with somebody on the page, words in a block change and blocks come, and it is saved at once", async () => {
  Object.assign(live.hocuspocus.configuration, { debounce: 60_000, maxDebounce: 60_000 }); // not by itself in time
  const p = await person();
  const out = await change("set", { block: (await names()).one, text: "1" });
  assert.deepEqual([out.state, p.sees(), text()], ["done", "1|two|", "1|two|"]);
  assert.equal((await change("after", { block: (await names()).two, text: "# 3" })).state, "done");
  assert.equal((await undo(2)).state, "done");
  assert.equal(p.sees(), "one|two|# 3|");
});

test("with somebody on the page, nothing is taken away: they may be typing there", async () => {
  await change("append", { text: "x" });
  const p = await person();
  const { one } = await names();
  for (const no of [
    () => change("set", { block: one, text: "# one" }), // another kind of block
    () => undo(2),
  ])
    assert.match(await no(), /409 somebody has the page open/);
  assert.deepEqual([rows.length, p.sees()], [2, "one|two|x|"]);
  p.leave();
  await until(() => !live.hocuspocus.documents.size);
  process.env.ALONE_AFTER = "400";
  assert.match(await undo(2), /409 somebody has the page open, or had it/, "a lost connection comes back");
  await sleep(400);
  assert.equal((await undo(2)).state, "done");
  assert.equal(text(), "one|two|");
});

test("nobody comes in while something is taken away; then they see the page as it is", async () => {
  let p;
  onChange = async () => {
    p = comes();
    await sleep(300);
    assert.equal(p.in(), false);
  };
  assert.equal((await change("set", { block: (await names()).one, text: "# one" })).state, "done");
  await until(p.in);
  assert.equal(p.sees(), "# one|two|");
  p.type(0, "not ");
  await until(() => text() === "# not one|two|");
});

/** The live server goes away and comes back. */
const cut = () => {
  for (const [ws, { connection }] of live.hocuspocus.documents.get(page).connections)
    if (connection.request.headers["live-server-secret-key"]) ws.terminate();
};

test("when the door loses its connection it has lost its hold too, and takes nothing away", async () => {
  onChange = async () => {
    onChange = null;
    cut();
    const p = await person();
    p.type(0, "not ");
    await sleep(50);
  };
  assert.match(await change("set", { block: (await names()).one, text: "# one" }), /409 there is no block/);
  await until(() => text() === "not one|two|");
  assert.equal(verdicts(), "done,failed");
});

test("somebody who is just being let in counts: before the question they are in, after it they wait", async () => {
  slow = 1;
  for (let i = 0; i < 25; i++) {
    const { one } = await names(),
      p = comes();
    await sleep(i % 9);
    const out = await change("set", { block: one, text: "# one" });
    await until(p.in);
    assert.equal(p.sees(), text());
    if (typeof out === "string") assert.match(out, /somebody has the page open/);
    p.leave();
    await until(() => !live.hocuspocus.documents.size);
    [database, rows.length] = [binary("<p>one</p><p>two</p>"), 1];
  }
});

test("whoever is past the gate, but not counted yet when the door asks, counts", async () => {
  const gate = live.hocuspocus.configuration.extensions.at(-1);
  const heard = [],
    document = { name: "x", count: 1, getConnectionsCount: () => document.count, hasConnection: () => true },
    connection = {
      request: { headers: { "live-server-secret-key": "secret" } },
      onClose: () => {},
      sendStateless: (words) => heard.push(words),
    };
  const comesIn = async () => {
    await gate.onAuthenticate({ documentName: "x", requestHeaders: {} });
    for (let i = 0; i < 20; i++) await null; // the live server's own steps until somebody is in
    document.count++;
  };
  comesIn();
  await gate.onStateless({ payload: "bitcafe:hold", connection, document });
  assert.deepEqual([heard, document.count], [["bitcafe:hold:no"], 2]);
  document.count = 1;
  await gate.onStateless({ payload: "bitcafe:hold", connection, document });
  comesIn();
  await sleep(50);
  assert.deepEqual([heard[1], document.count], ["bitcafe:hold:yes", 1]);
});

test("a door that has left before the live server hears it holds nothing", async () => {
  await person();
  const door = await open({ slug: "w", page, session: { cookie: "c" } });
  door.alone().catch(() => {}); // and gone at once, as when the live server stood still for longer than the door waits
  door.close();
  await sleep(100);
  await person();
});

test("a person on the page cannot hold it, and an old live server means no", async () => {
  const p = await person();
  p.says("bitcafe:hold");
  await sleep(50);
  assert.deepEqual(p.heard, []);
  assert.equal((await person()).in(), true);
  for (const one of people.splice(0)) one.leave();
  await until(() => !live.hocuspocus.documents.size);
  const { extensions } = live.hocuspocus.configuration,
    ours = extensions.pop();
  assert.match(await change("set", { block: (await names()).one, text: "# one" }), /503 it cannot be seen/);
  extensions.push(ours);
});

test("a person who types without a pause, before, during and after a change of another block, loses nothing", async () => {
  const p = await person(),
    { one } = await names();
  let typed = "";
  const typing = (async () => {
    for (const c of "abcdefghijklmnopqrstuvwxyz0123456789") {
      p.type(1, c, typed.length);
      typed += c;
      await sleep(20);
    }
  })();
  await sleep(100);
  const results = [await change("append", { text: "x" }), await change("set", { block: one, text: "1" })];
  await typing;
  await until(() => text() === p.sees());
  assert.ok(p.sees().includes(`|${typed}two|`), p.sees());
  // while somebody types all the time it may be refused; it is never half done
  const done = (r) => r.state === "done";
  assert.equal(p.sees(), `${done(results[1]) ? "1" : "one"}|${typed}two|${done(results[0]) ? "x|" : ""}`);
});

test("when a person writes in between, the change is made again on what stands there then", async () => {
  const p = await person(),
    { one } = await names();
  onChange = async () => {
    onChange = null;
    p.type(1, "really ");
    await sleep(100);
  };
  await change("set", { block: one, text: "1" });
  assert.deepEqual([p.sees(), verdicts()], ["1|really two|", "done,failed,done"]);
  assert.deepEqual(rows[2].own, [0], "and what the person wrote is theirs");
});

test("when a person writes in that very block in between, their words stay", async () => {
  const p = await person(),
    { one } = await names();
  onChange = async () => {
    onChange = null;
    p.type(0, "not ");
    await sleep(100);
  };
  assert.match(await change("set", { block: one, text: "1" }), /409 there is no block/);
  assert.deepEqual([p.sees(), verdicts()], ["not one|two|", "done,failed"]);
});

test("a person's block is refused before anything is written", async () => {
  database = binary("<p>not one</p><p>two</p>");
  const { "not one": theirs } = await names();
  assert.match(await change("set", { block: theirs, text: "1" }), /409 block .* is a person's/);
  assert.equal(asked.filter(([op]) => op === "change").length, 0);
  await change("after", { block: theirs, text: "answer" });
  assert.equal(text(), "not one|answer|two|");
  assert.deepEqual(rows[1].own, [1, 2]);
});

test("a page is not archived by this command yet, and says what to do instead", async () => {
  assert.match(await change("archive"), /400 a page cannot be archived .* write as its first line/);
  assert.equal(rows.length, 1);
});

test("that something was made is not undone: others may have worked on it since", async () => {
  for (thing of [{}, { kind: "item", html: "<p>one</p>", person: { text: false } }])
    assert.match(await undo(1), /400 change 1 made it, .* close the work item and then archive it/);
  assert.equal(asked.filter(([op]) => op === "change").length, 0);
});

test("two agents at once: one after the other, and nothing is lost", async () => {
  const both = await Promise.all(["a", "b"].map((words) => change("append", { text: words })));
  assert.deepEqual([both.map((r) => r.state).join(), text()], ["done,done", "one|two|a|b|"]);
});

test("a live server that does not answer is an answer, not the end of the door", async () => {
  const silent = net.createServer(() => {}); // takes the connection and says nothing
  await new Promise((ok) => silent.listen(0, "127.0.0.1", ok));
  for (const port of [silent.address().port, 1])
    await assert.rejects(open({ slug: "w", page, session: {}, live: `ws://127.0.0.1:${port}`, wait: 200 }), {
      status: 503,
    });
  await sleep(300); // the socket's own error comes later
  silent.close();
  assert.equal((await change("append", { text: "x" })).state, "done");
});

test("a refusal of the API is passed on, and the page stays as it was", async () => {
  refuse = [[409, { error: "the page is locked" }]];
  assert.equal(await change("append", { text: "x" }), "409 the page is locked");
  assert.equal(await change("set", { block: (await names()).one, text: "one" }), "409 it says that already");
  assert.equal(text(), "one|two|");
});

test("a work item's text is changed by the API itself; in one that no person wrote in, all is agents'", async () => {
  thing = { kind: "item", html: "<div><p>a</p><p>b</p></div>", person: { text: true } };
  const { a } = await names();
  assert.match(await change("set", { block: a, text: "A" }), /person's/);
  thing.person = { text: false };
  const { blocks } = await ask({ op: "read", ref: "page" });
  assert.ok(blocks.every((b) => b.agent));
  assert.equal((await change("set", { block: a, text: "A" })).state, "done");
  assert.deepEqual(
    [rows[1].before, rows[1].after.replaceAll(/ class="[^"]*"/g, ""), rows[1].own],
    [thing.html, "<p>A</p><p>b</p>", [0, 1]]
  );
});

test("what it does not know, it refuses", async () => {
  assert.match(await ask({ op: "set", ref: "page", block: "x", text: "y" }), /400 say why/);
  assert.match(await ask({ op: "delete", ref: "page", why: "w" }), /400 no such op/);
  assert.match(await ask({ op: "constructor", ref: "page", why: "w" }), /400 no such op/);
  assert.match(await ask(null), /400/);
  assert.match(await ask({ op: "read" }, "/keep/w/x"), /404/);
  assert.match(await ask({ op: "read" }, "/keep/w", "GET"), /404/);
  assert.equal(asked.length, 0);
});
