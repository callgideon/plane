// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Loaded in front of Plane's live server, which stays as it is: node --import ./bitcafe/alone.mjs apps/live
// Only the live server knows who has a page open. It tells the door (door.mjs), which shows the shared secret:
//   hold: is nobody else there, and was nobody just now? Then nobody gets in either until the door leaves the page.
//   save: save the page now, not some seconds later.
import { timingSafeEqual } from "node:crypto";
import { Hocuspocus } from "@hocuspocus/server";

const SECRET = Buffer.from(process.env.LIVE_SERVER_SECRET_KEY ?? "");
// A browser that lost its connection comes back with what was typed meanwhile: whoever left only now still counts.
const quiet = () => Number(process.env.ALONE_AFTER ?? 120_000);

const isDoor = (headers) => {
  const given = Buffer.from(String(headers["live-server-secret-key"] ?? ""));
  return SECRET.length > 0 && given.length === SECRET.length && timingSafeEqual(given, SECRET);
};

function rules(server) {
  const held = new Map(), // page -> a promise that ends when the door leaves it
    left = new Map(), // page -> when somebody last left it
    since = Date.now(); // at a start of the server everybody is on the way back

  async function hold(connection, document) {
    const page = document.name;
    if (held.has(page)) return false;
    let open;
    const mine = new Promise((ok) => (open = ok));
    held.set(page, mine);
    const letGo = () => {
      if (held.get(page) === mine) held.delete(page);
      open();
    };
    connection.onClose(letGo);
    await new Promise((ok) => setImmediate(ok)); // whoever was past the gate below is in the page by now
    const alone =
      document.hasConnection(connection) && // else it is gone already, and nothing would let go of the page any more
      document.getConnectionsCount() === 1 &&
      Date.now() - Math.max(since, left.get(page) ?? 0) >= quiet();
    if (!alone) letGo();
    return alone;
  }

  const first = {
    async onDisconnect({ documentName, requestHeaders }) {
      if (!isDoor(requestHeaders)) left.set(documentName, Date.now());
    },
  };
  const last = {
    /** The gate: after it comes nothing any more but being let in. */
    async onAuthenticate({ documentName }) {
      while (held.has(documentName)) await held.get(documentName);
    },
    async onStateless({ payload, connection, document }) {
      if (!payload.startsWith("bitcafe:") || !isDoor(connection.request.headers)) return;
      let yes = true;
      if (payload === "bitcafe:hold") yes = await hold(connection, document);
      else if (payload === "bitcafe:save")
        await Promise.resolve(server.debouncer.executeNow(`onStoreDocument-${document.name}`)).catch(() => {});
      else return;
      connection.sendStateless(`${payload}:${yes ? "yes" : "no"}`);
    },
  };
  return { first, last };
}

const { configure } = Hocuspocus.prototype;
Hocuspocus.prototype.configure = function (...args) {
  configure.apply(this, args);
  const { first, last } = rules(this);
  this.configuration.extensions.unshift(first);
  this.configuration.extensions.push(last);
  return this;
};
