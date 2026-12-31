// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// The blocks of a page or a work item's text, and whose each one is. Pure functions, no network (blocks.test.mjs).
//
// A block is a top-level part of the text: a paragraph, a heading, a whole list, a whole table. Its name is a short
// hash of what it says, so the name is also its version: once somebody changed it, the name is gone.
// A block is an agent's only if the last change in the log says so and it is still there unchanged. In doubt it is a
// person's: also when the same words stand there more often than agents wrote them. (A person who takes a block away
// and writes the very same words again is not seen.)
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Extension, getSchema } from "@tiptap/core";
import { generateHTML, generateJSON } from "@tiptap/html/server";
import { CoreEditorExtensionsWithoutProps, DocumentEditorExtensionsWithoutProps } from "@plane/editor/server";
import { convertHTMLToMarkdown } from "@plane/utils";

// markdown-it comes with the editor's own Markdown support; it is not a dependency of the live server itself
const editor = createRequire(fileURLToPath(import.meta.resolve("@plane/editor/server")));
const markdown = createRequire(editor.resolve("tiptap-markdown"));
const md = markdown("markdown-it")({ html: false, linkify: true }).use(markdown("markdown-it-task-lists"));
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false }); // only what starts with https://: "notes.md" is no address

const PLANE = [...CoreEditorExtensionsWithoutProps, ...DocumentEditorExtensionsWithoutProps];
// Plane's schema for servers leaves out the ids that its browser editor gives to blocks; without them here, changing a
// block would take its id away
const Ids = Extension.create({
  name: "blockIds",
  addGlobalAttributes: () => [
    {
      types: ["paragraph", "heading", "blockquote", "codeBlock", "bulletList", "orderedList", "taskList", "table"],
      attributes: { id: { default: null, parseHTML: () => null, renderHTML: () => ({}) } },
    },
  ],
});
export const schema = getSchema([...PLANE, Ids]);

export class Refused extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

// what a browser or a parser adds on its own says nothing about who wrote the words
const NOISE = new Set(["id", "rel", "target"]);
const set = (attrs) => Object.entries(attrs ?? {}).filter(([k, v]) => !NOISE.has(k) && v !== null && v !== undefined);

/** What a block says, without what a browser adds when it only opens the page. */
function plain(node) {
  const out = { type: node.type };
  const attrs = set(node.attrs).toSorted(([a], [b]) => (a < b ? -1 : 1));
  if (attrs.length) out.attrs = attrs;
  if (node.text !== undefined) out.text = node.text;
  const marks = (node.marks ?? [])
    .filter((m) => !m.attrs || set(m.attrs).length) // a colour mark without a colour
    .map((m) => JSON.stringify([m.type, set(m.attrs).toSorted(([a], [b]) => (a < b ? -1 : 1))]));
  if (marks.length) out.marks = marks.toSorted();
  const content = [];
  for (const child of (node.content ?? []).map(plain)) {
    const last = content.at(-1);
    if (last?.text !== undefined && child.text !== undefined && String(last.marks) === String(child.marks))
      last.text += child.text;
    else content.push(child);
  }
  if (content.length) out.content = content;
  return out;
}

const SIGNS = { "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" };
const words = (html) => html.replace(/<[^>]*>|&nbsp;|\s/g, "").replace(/&(quot|#39|#x27|lt|gt|amp);/g, (s) => SIGNS[s]);

/** The blocks of an HTML text: [{node, key, name, blank}]. */
export function split(html) {
  const nodes = html ? (generateJSON(html, PLANE).content ?? []) : [];
  const keys = nodes.map((n) =>
    createHash("sha256")
      .update(JSON.stringify(plain(n)))
      .digest("hex")
  );
  const seen = {};
  return nodes.map((node, i) => {
    const key = keys[i],
      short = key.slice(0, 8),
      all = keys.filter((k) => k === key).length;
    seen[key] = (seen[key] ?? 0) + 1;
    return {
      node,
      key,
      name: all === 1 ? short : `${short}.${seen[key]}of${all}`,
      blank: node.type === "paragraph" && !node.content?.length,
    };
  });
}

export const join = (nodes) => generateHTML({ type: "doc", content: nodes }, PLANE);

/** Refuses a text that the editor's schema does not hold in full: writing it back would lose words. */
export function whole(html, blocks) {
  if (words(html) !== words(join(blocks.map((b) => b.node))))
    throw new Refused("its text has parts that the editor does not know: put your words into a comment");
}

/** A block as Markdown (which `read` turns back into the same block, for all that Markdown can say), or as HTML. */
export function show(block, html) {
  const text = join([block.node]);
  if (html) return text;
  if (block.node.type === "horizontalRule") return "---";
  const lists = text
    .replaceAll(
      /<label><input type="checkbox"( checked="checked")?><span><\/span><\/label><div>/g,
      '<input type="checkbox"$1> '
    )
    .replaceAll(/(<li[^>]*>(?:<input[^>]*> )?)<p[^>]*>(.*?)<\/p>/gs, "$1$2");
  return convertHTMLToMarkdown({ description_html: lists, metaData: { file_assets: [], user_mentions: [] } }).trim();
}

/** The nodes of a new text in Markdown, or in HTML. */
export function read(text, html) {
  const source = html
    ? text
    : md
        .render(text)
        .replaceAll("\n</code></pre>", "</code></pre>")
        .replaceAll(/<ul class="contains-task-list">/g, '<ul data-type="taskList">')
        .replaceAll(
          /<li class="task-list-item[^"]*"><input class="task-list-item-checkbox"( checked="")?[^>]*>\s*/g,
          (_, on) => `<li data-type="taskItem" data-checked="${Boolean(on)}">`
        );
  const nodes = split(source)
    .filter((b) => !b.blank)
    .map((b) => b.node);
  if (!nodes.length)
    throw new Refused("there is no text in it; to take a text away, undo the change that wrote it", 400);
  if (html)
    whole(
      text,
      nodes.map((node) => ({ node }))
    );
  return nodes;
}

export const alike = (a, b) => a.length === b.length && a.every((x, i) => x.key === b[i].key);

const count = (blocks) => {
  const n = {};
  for (const b of blocks) n[b.key] = (n[b.key] ?? 0) + 1;
  return n;
};

/** For each block now: is it an agent's? `last` is the log's last text: {after, own}; none: nothing is. */
export function owned(last, now) {
  if (!last) return now.map(() => false);
  const then = split(last.after),
    all = count(then),
    here = count(now);
  const ours = count(last.own ? last.own.map((i) => then[i]).filter(Boolean) : then);
  return now.map((b) => ours[b.key] > 0 && ours[b.key] === all[b.key] && here[b.key] <= ours[b.key]);
}

/** The one place where two texts differ: at block `at`, `was` stood where `is` stands now. */
export function segment(before, after) {
  let at = 0,
    end = 0;
  const most = Math.min(before.length, after.length);
  while (at < most && before[at].key === after[at].key) at++;
  while (end < most - at && before.at(-1 - end).key === after.at(-1 - end).key) end++;
  return { at, was: before.slice(at, before.length - end), is: after.slice(at, after.length - end) };
}

const named = (blocks, name) => {
  const at = blocks.findIndex((b) => b.name === name);
  if (at < 0)
    throw new Refused(`there is no block ${name} (any more): somebody changed it, or it never was; read it again`);
  return at;
};

/** Where a new text goes: {at, out, nodes}: at block `at`, `out` blocks go and `nodes` come. */
export function plan({ op, block, nodes }, now, own) {
  if (op === "append") {
    let at = now.length;
    while (at > 0 && now[at - 1].blank) at--; // Plane keeps an empty last line for the next words
    return { at, out: 0, nodes };
  }
  const at = named(now, block);
  if (op === "before") return { at, out: 0, nodes };
  if (op === "after") return { at: at + 1, out: 0, nodes };
  if (!own[at]) throw new Refused(`block ${block} is a person's: write your answer after it, never over it`);
  return { at, out: 1, nodes };
}

/** The words right above and right below the `n` blocks at `i`; none at the edge of the page. Empty lines do not count:
 * they come and go when somebody only opens the page. */
const beside = (blocks, i, n) =>
  [blocks.slice(0, i).toReversed(), blocks.slice(i + n)].map((side) => side.find((b) => !b.blank)?.key).join();

/** How to take one change back: the same form as plan. `later`: the changes of the same text since, oldest first.
 * What it wrote has to stand there exactly once, as the change left it, and between the same two blocks. */
export function takeBack(row, later, now, own) {
  const after = split(row.after),
    { at, was, is } = segment(split(row.before), after);
  const places = now.map((_, i) => i).filter((i) => is.length && is.every((b, k) => now[i + k]?.key === b.key));
  if (!places.length) {
    const theirs = later.find(
      (r) =>
        r.field === "text" && segment(split(r.before), split(r.after)).was.some((b) => is.some((x) => x.key === b.key))
    );
    throw new Refused(
      theirs
        ? `${theirs.actor} changed it since, in change ${theirs.id}: that one has to be undone first`
        : "a person changed it since: their words stay"
    );
  }
  if (places.length > 1) throw new Refused("the same words stand there twice: they stay");
  const [i] = places;
  if (!is.every((_, k) => own[i + k])) throw new Refused("a person wrote the same words by now: they stay");
  if (beside(now, i, is.length) !== beside(after, at, is.length))
    throw new Refused(
      "right above or below it stands another text since, so it is not sure that this is its place: it stays. `set` changes it by hand"
    );
  return { at: i, out: is.length, nodes: was.map((b) => b.node) };
}

/** Which blocks are agents' once a plan is carried out, by position. */
export const ownAfter = ({ at, out, nodes }, own) => [
  ...own.slice(0, at).flatMap((mine, i) => (mine ? [i] : [])),
  ...nodes.map((_, i) => at + i),
  ...own.slice(at + out).flatMap((mine, i) => (mine ? [at + nodes.length + i] : [])),
];
