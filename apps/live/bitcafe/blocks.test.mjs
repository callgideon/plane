// Copyright (c) 2026-present Cambria Research and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// node --test: whose a block is, where a change goes, how it is taken back, and that nothing else is touched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getBinaryDataFromDocumentEditorHTMLString as binary } from "@plane/editor/server";
import * as Y from "yjs";
import { join, ownAfter, owned, plan, read, segment, show, split, takeBack, whole } from "./blocks.mjs";
import { carryOut, holds, html, takesAway } from "./page.mjs";

const p = (...lines) => lines.map((l) => `<p>${l}</p>`).join("");
const say = (blocks) => blocks.map((b) => show(b));
const own = (last, now) => owned(last, split(now)).map(Number).join("");
const name = (now, i) => split(now)[i].name;

const EVERY = `<h1>Title</h1><p>A <strong>bold</strong>, <em>slanted</em>, <s>struck</s>, <code>code</code>,
<a href="https://example.com/a?b=1&amp;c=2">link</a> &amp; &lt;angle&gt; 🎉.</p><ul><li>one</li><li>two<ul><li>two a</li></ul></li></ul>
<ol><li><p>first</p></li></ol><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li>
<li data-type="taskItem" data-checked="false"><p>open</p></li></ul><table><tbody><tr><th>Node</th><th>GPU</th></tr><tr><td>n1</td><td>8</td></tr></tbody></table>
<pre><code class="language-sh">echo 1
echo 2</code></pre><blockquote><p>quote</p></blockquote><hr><p>line one<br>line two</p>`;

test("every kind of block survives being read as Markdown and written back", () => {
  const blocks = split(EVERY).filter((b) => !b.blank);
  assert.equal(blocks.length, 10);
  for (const b of blocks)
    assert.deepEqual(
      split(join(read(show(b)))).map((x) => x.key),
      [b.key],
      show(b)
    );
});

test("a file's name is no address", () => {
  const html = join(read("See notes.md, a@b.example and https://a.example/x."));
  assert.equal(html.match(/<a /g).length, 1);
});

test("a name says what the words are, not how a browser wrote them", () => {
  const plain = split("<p>End 🎉 <a href='https://a.example'>x</a>.</p>");
  const browser = split(
    `<p class="x" data-id="7">End <span data-name="party" data-type="emoji">🎉</span> <a target="_blank" rel="noopener nofollow" href="https://a.example">x</a>.</p>`
  );
  assert.equal(plain[0].key, browser[0].key);
  for (const other of [
    "<p>End 🎉 <a href='https://b.example'>x</a>.</p>",
    "<p>End 🎉 x.</p>",
    "<h1>End 🎉 <a href='https://a.example'>x</a>.</h1>",
  ])
    assert.notEqual(plain[0].key, split(other)[0].key, other);
  assert.deepEqual(
    split(p("a", "b", "a")).map((b) => b.name.slice(8)),
    [".1of2", "", ".2of2"]
  );
});

test("a block is an agent's only while the log says so and it stands there unchanged", () => {
  const all = { after: p("a", "b", "c"), own: null };
  assert.equal(own(null, p("a")), "0", "no log: a person's");
  assert.equal(own(all, p("a", "b", "c")), "111");
  assert.equal(own(all, p("a", "b!", "c", "d")), "1010", "changed or added: a person's");
  assert.equal(own(all, p("c", "a")), "11", "moved, or another one gone: still an agent's");
  assert.equal(own({ ...all, own: [0, 2] }, p("a", "b", "c")), "101");
  assert.equal(own(all, p("a", "a", "b")), "001", "more often than agents wrote it: a person's");
  assert.equal(own({ after: p("a", "a"), own: [0] }, p("a", "a")), "00", "one of two alike is a person's: both");
  assert.equal(own({ after: p("a", "a"), own: [0] }, p("a")), "0", "and nobody knows which one is left");
});

test("only an agent's block is replaced; beside a person's there is room for an answer", () => {
  const text = p("mine", "theirs", ""),
    now = split(text),
    mine = [true, false, false],
    nodes = read("new");
  const at = (op, i) => plan({ op, block: i === undefined ? undefined : now[i].name, nodes }, now, mine);
  assert.deepEqual({ ...at("set", 0), nodes: 0 }, { at: 0, out: 1, nodes: 0 });
  assert.throws(() => at("set", 1), /person's/);
  assert.deepEqual(
    [at("after", 1).at, at("before", 1).at, at("append").at],
    [2, 1, 2],
    "append: before the empty last line"
  );
  assert.equal(at("after", 1).out + at("before", 1).out + at("append").out, 0);
  assert.throws(() => plan({ op: "set", block: name(p("old"), 0), nodes }, now, mine), /no block/);
  assert.deepEqual(ownAfter(at("set", 0), mine), [0]);
  assert.deepEqual(ownAfter(at("before", 1), mine), [0, 1]);
  assert.deepEqual(ownAfter({ at: 0, out: 1, nodes: read("x\n\ny") }, [true, false, true]), [0, 1, 3]);
  for (const nothing of ["", "  \n", "<!-- x -->"])
    assert.throws(() => read(nothing, nothing.startsWith("<")), /no text/);
});

test("undo puts back its own block, while it stands between the same two", () => {
  const row = { before: p("a", "b", "c", "d"), after: p("a", "B", "c", "d") };
  const back = (now, last, later = []) => {
    const all = split(now),
      p = takeBack(row, later, all, owned(last, all));
    all.splice(p.at, p.out, ...split(join(p.nodes)));
    return say(all).join(" ");
  };
  const mine = { after: row.after, own: null };
  assert.equal(back(p("a", "B", "c", "d"), mine), "a b c d");
  assert.equal(back(p("new", "a", "B", "c", "d!", "e"), mine), "new a b c d! e", "a person wrote elsewhere");
  assert.equal(back(p("a", "", "B", "c", "d", ""), mine), "a  b c d ", "an empty line is nobody's");
  assert.throws(() => back(p("a", "B?", "c", "d"), mine), /a person changed it since/);
  assert.throws(() => back(p("a", "B", "c", "a", "B", "c"), mine), /stand there twice/);
  for (const moved of [
    p("a", "c", "d", "B"), // taken away, and the same words written at the end
    p("c", "a", "B"),
    p("B", "c", "d"),
    p("a", "B", "why?", "c", "d"), // an answer right below
    p("a!", "B", "c", "d"),
    p("B", "a", "B, no", "c", "d"),
  ])
    assert.throws(() => back(moved, mine), /not sure that this is its place/);
  const twice = { after: p("a", "B", "c", "B"), own: null };
  assert.throws(() => back(p("a", "B, no", "c", "B"), twice), /not sure/, "the other one stays");
  const bob = (before, after) => ({ id: 9, actor: "bob", field: "text", before, after });
  const later = [bob(row.after, p("a", "BB", "c", "d"))],
    his = { after: later[0].after, own: null };
  assert.throws(() => back(his.after, his, later), /bob changed it since, in change 9/);
  assert.throws(() => back(row.after, his, later), /a person wrote the same words by now/, "over bob's change");
});

test("undo of added words takes them away again", () => {
  const row = { before: p("a"), after: p("a", "x", "y") },
    now = (...words) => [row, [], split(p(...words)), words.map(() => true)];
  assert.deepEqual(takeBack(...now("0", "a", "x", "y", "")), { at: 2, out: 2, nodes: [] });
  assert.throws(() => takeBack(...now("a", "x", "y", "z")), /not sure/, "it was the end of the page");
  const { at, was, is } = segment(split(p("a", "a")), split(p("a", "a", "a")));
  assert.deepEqual([at, was.length, is.length], [2, 0, 1]);
});

test("a text that the editor would shorten is refused", () => {
  const ok = "<div><p>a &amp; &quot;b&quot;</p><p>c</p></div>";
  whole(ok, split(ok));
  assert.throws(() => whole("<p>a</p><style>b</style><script>c</script>", split("<p>a</p>")), /does not know/);
});

/** A page as a browser leaves it: with ids on its blocks, which Plane's own HTML leaves out. */
function page(text) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, binary(text, "Title"));
  doc
    .getXmlFragment("default")
    .toArray()
    .forEach((e, i) => e.setAttribute("id", `id-${i}`));
  return doc;
}
const elements = (doc) => doc.getXmlFragment("default").toArray().map(String);

test("in the open page only the one block changes, and it keeps its id", () => {
  const doc = page(EVERY),
    was = elements(doc);
  for (const [i] of was.entries()) {
    const now = elements(carryOut(doc, { at: i, out: 1, nodes: read("New *words*") }));
    assert.deepEqual(now.toSpliced(i, 1), was.toSpliced(i, 1));
    if (was[i].startsWith("<paragraph")) assert.match(now[i], new RegExp(`id="id-${i}"`));
  }
  assert.deepEqual(elements(doc), was, "the page itself is not touched: it is a copy");
  const more = carryOut(doc, { at: 1, out: 0, nodes: read("x\n\n- y") });
  assert.deepEqual(elements(more).toSpliced(1, 2), was);
  assert.equal(
    say(split(html(more)))
      .slice(1, 3)
      .join("|"),
    "x|* y"
  );
  assert.equal(
    elements(carryOut(page(p("a")), { at: 0, out: 1, nodes: [] })).length,
    1,
    "a page is never without a line"
  );
});

test("a keystroke in the block at the same moment is not lost", () => {
  const doc = page(p("one two three")),
    copy = carryOut(doc, { at: 0, out: 1, nodes: read("one 2 three") });
  doc.getXmlFragment("default").get(0).get(0).insert(13, " four");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)));
  assert.equal(say(split(html(doc))).join(), "one 2 three four");
});

test("whether a change takes a part of the page away, where somebody may be typing", () => {
  const away = (was, op, text) => {
    const doc = page(was);
    const nodes = text ? read(text) : [];
    return takesAway(doc, carryOut(doc, { at: 1, out: op === "add" ? 0 : 1, nodes }));
  };
  const list = "<p>a</p><ul><li><p>one</p></li><li><p>two</p></li></ul>";
  assert.equal(away(p("a", "b"), "set", "b, *really*"), false);
  assert.equal(away(p("a", "b"), "add", "new\n\n- x"), false);
  assert.equal(away(list, "set", "- one\n- 2"), false);
  assert.equal(away(list, "set", "- one\n- two\n- three"), false);
  assert.equal(away(list, "set", "- one"), true, "a line less");
  assert.equal(away(p("a", "b"), "set", "# b"), true, "another kind of block");
  assert.equal(away(p("a", "b"), "set"), true);
});

test("whether a saved page has a change in it", () => {
  const doc = page(p("one", "two")),
    before = Y.encodeStateAsUpdate(doc);
  for (const nodes of [read("1"), read("# 1"), []]) {
    const copy = carryOut(doc, { at: 0, out: 1, nodes });
    const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc));
    assert.equal(holds(before, update), false);
    assert.equal(holds(Y.encodeStateAsUpdate(copy), update), true);
    const later = new Y.Doc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(copy));
    later.getXmlFragment("default").delete(0, 1); // a person took it away again: it was saved all the same
    assert.equal(holds(Y.encodeStateAsUpdate(later), update), true);
  }
  assert.equal(holds(new Uint8Array(), before), false, "nothing is saved yet");
  assert.equal(holds(before, before), true);
});
