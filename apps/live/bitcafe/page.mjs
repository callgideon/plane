// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// An open page: one more client of Plane's own live server, so whoever has the page open sees the change at once. Plane
// saves the page itself. What a person types while it is on its way is lost only if the place where they type goes away:
// so nothing is taken away while somebody else has the page open (alone.mjs, in the live server, knows who has).
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { prosemirrorToYXmlFragment, updateYFragment } from "@tiptap/y-tiptap";
import { getAllDocumentFormatsFromDocumentEditorBinaryData } from "@plane/editor/server";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import * as Y from "yjs";
import { Refused, schema, split } from "./blocks.mjs";

const LIVE = process.env.LIVE_URL ?? "ws://live:3000";
const WAIT = 15_000;

const parts = (doc) => doc.getXmlFragment("default").toArray();
const node = (json, id) => schema.nodeFromJSON({ ...json, attrs: { ...json.attrs, id: json.attrs?.id ?? id } });

/** The page as Plane itself would save it. */
export function html(doc) {
  if (!parts(doc).length) return "";
  return getAllDocumentFormatsFromDocumentEditorBinaryData(Y.encodeStateAsUpdate(doc), false).contentHTML;
}

/** A copy of the page with the plan carried out, and nothing else touched. */
export function carryOut(doc, { at, out, nodes }) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const page = copy.getXmlFragment("default"),
    was = parts(copy).map(String);
  copy.transact(() => {
    let kept = 0;
    // the same kind of block: change the letters inside it, so that a cursor or a keystroke in it is not lost
    if (out && nodes.length && page.get(at).nodeName === nodes[0].type) {
      const one = page.get(at);
      updateYFragment(copy, one, node(nodes[0], one.getAttribute("id")), { mapping: new Map(), isOMark: new Map() });
      kept = 1;
    }
    if (out > kept) page.delete(at + kept, out - kept);
    const fresh = nodes.slice(kept).map((n) => node(n, randomUUID()));
    if (fresh.length) {
      const made = new Y.Doc().getXmlFragment("default");
      prosemirrorToYXmlFragment(schema.topNodeType.create(null, fresh), made);
      page.insert(
        at + kept,
        made.toArray().map((e) => e.clone())
      );
    }
    if (!page.length) page.insert(0, [new Y.XmlElement("paragraph")]);
  });
  const now = parts(copy).map(String);
  const others = [...now.slice(0, at), ...now.slice(at + nodes.length)];
  const same = [...was.slice(0, at), ...was.slice(at + out)];
  if (was.length !== out && String(others) !== String(same)) throw new Error("it would have changed another block");
  return copy;
}

/** Every part of a page that can hold a cursor, by its id in the document. */
const spots = (part) => [part._item.id, ...(part instanceof Y.XmlElement ? part.toArray().flatMap(spots) : [])];
/** Does the change take a part of the page away (a block, a line of a list), and not only letters inside one? */
export const takesAway = (doc, copy) =>
  parts(doc)
    .flatMap(spots)
    .some((id) => Y.getItem(copy.store, id).deleted);

/** Is all of an update in a saved page already? */
export function holds(saved, update) {
  if (!saved.length) return false;
  const doc = new Y.Doc();
  let more = false;
  Y.applyUpdate(doc, saved);
  doc.on("update", () => (more = true));
  Y.applyUpdate(doc, update);
  return !more && !doc.store.pendingStructs && !doc.store.pendingDs;
}

/** Shows the live server that it is the door. Closing a socket that never opened is an error, and by then the provider
 * listens no more. */
class Socket extends WebSocket {
  constructor(url) {
    super(url, [], { headers: { "live-server-secret-key": process.env.LIVE_SERVER_SECRET_KEY ?? "" } });
    this.on("error", () => {});
  }
}

export async function open({ slug, page, session, live = LIVE, wait = WAIT }) {
  const socket = new HocuspocusProviderWebsocket({
    url: `${live}/live/collaboration?documentType=project_page&workspaceSlug=${encodeURIComponent(slug)}`,
    WebSocketPolyfill: Socket,
  });
  let provider,
    lost = false;
  const close = () => {
    provider?.destroy();
    socket.destroy();
    socket.connect = async () => {}; // after a lost connection its own timer would connect once more, and for ever
  };
  try {
    await new Promise((ok, no) => {
      setTimeout(() => no(new Refused("Plane's live server does not answer: try again", 503)), wait).unref();
      provider = new HocuspocusProvider({
        websocketProvider: socket,
        name: page,
        token: JSON.stringify(session),
        onSynced: () => ok(),
        onAuthenticationFailed: ({ reason }) => no(new Refused(`Plane's live server refused: ${reason}`, 502)),
      });
      provider.attach();
    });
  } catch (e) {
    close();
    throw e;
  }
  const doc = provider.document;
  /** Says something to alone.mjs in the live server and gives back its answer; none within the time: undefined. */
  const tell = (what, time) =>
    new Promise((ok) => {
      if (lost) return ok();
      const hear = ({ payload }) => {
        const [, said, yes] = /^bitcafe:(\w+):(yes|no)$/.exec(payload) ?? [];
        if (said === what) end(yes === "yes");
      };
      const end = (answer) => {
        clearTimeout(late);
        provider.off("stateless", hear);
        ok(answer);
      };
      const late = setTimeout(end, time);
      provider.on("stateless", hear);
      provider.sendStateless(`bitcafe:${what}`);
    });
  return {
    close,
    doc,
    html: () => html(doc),
    blocks() {
      const all = split(html(doc));
      if (all.length !== parts(doc).length)
        throw new Refused("the page holds something the editor's schema does not know");
      return all;
    },
    /** Makes sure that nobody else has the page open, and that nobody gets in until it is closed here. With the
     * connection that is lost: so it must not come back by itself, as it does otherwise. */
    async alone() {
      socket.on("close", () => {
        lost = true;
        close();
      });
      const said = await tell("hold", 5000);
      if (said === undefined) throw new Refused("it cannot be seen whether somebody has the page open: try again", 503);
      if (!said)
        throw new Refused(
          "somebody has the page open, or had it two minutes ago, and this would take a part of it away: try again later. Until then only the words inside a block can be changed, and blocks added"
        );
    },
    /** Plane would save it some seconds later. */
    save: () => tell("save", 5000),
    /** Writes the copy's change into the open page and gives back the update; nothing if somebody wrote in between. */
    async write(copy, before) {
      if (lost || html(doc) !== before) return null;
      const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc));
      Y.applyUpdate(doc, update, "agent");
      for (const end = Date.now() + wait; provider.hasUnsyncedChanges && !lost && Date.now() < end; )
        await new Promise((r) => setTimeout(r, 20));
      return update;
    },
  };
}
