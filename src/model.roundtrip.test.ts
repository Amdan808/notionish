/**
 * Round-trip test for the block model: BlockNote nested doc -> flat page file -> nested doc.
 * Run with: node --experimental-strip-types src/model.roundtrip.test.ts
 *
 * This is the invariant the whole app rests on, so it does not need a test framework:
 * if nesting, parent pointers or props drift, the file on disk is lying.
 */
import assert from "node:assert/strict";
import type { BNBlock } from "./model.ts";
import {
  ancestorsOf,
  backlinksFor,
  blocksWithLinks,
  emptyPage,
  hostOf,
  linksFromDoc,
  linksOf,
  linkifyInline,
  sourcesOfPage,
  toMarkdown,
  normalizeLinks,
  normalizeUrl,
  pageText,
  pageTree,
  searchDoc,
  summarize,
  toBlockNoteBlocks,
  toPageDoc,
  withBlockLink,
  withoutBlockLink,
} from "./model.ts";
import { fuzzyMatch, highlight } from "./fuzzy.ts";

const nested: BNBlock[] = [
  {
    id: "b1",
    type: "bulletListItem",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [{ type: "text", text: "parent", styles: {} }],
    children: [
      {
        id: "b2",
        type: "bulletListItem",
        props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
        content: [{ type: "text", text: "child", styles: {} }],
        children: [
          {
            id: "b3",
            type: "checkListItem",
            props: { checked: true, textColor: "default", backgroundColor: "default", textAlignment: "left" },
            content: [{ type: "text", text: "grandchild", styles: { bold: true } }],
            children: [],
          },
        ],
      },
    ],
  },
  {
    id: "b4",
    type: "paragraph",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [{ type: "text", text: "second root", styles: {} }],
    children: [],
  },
];

const doc = emptyPage("Test page");
let flat = toPageDoc(doc, nested, "Test page");

// 1. Every block is in the map exactly once, plus the page block.
assert.equal(Object.keys(flat.blocks).length, 5, "4 content blocks + 1 page block");

// 2. Child order is preserved.
assert.deepEqual(flat.page.children, ["b1", "b4"], "root order");
assert.deepEqual(flat.blocks["b1"].children, ["b2"], "depth 1");
assert.deepEqual(flat.blocks["b2"].children, ["b3"], "depth 2");

// 3. Upward pointers mirror the downward ones.
assert.equal(flat.blocks["b1"].parent, flat.page.id);
assert.equal(flat.blocks["b2"].parent, "b1");
assert.equal(flat.blocks["b3"].parent, "b2");

// 4. Type-specific props survive.
assert.equal(flat.blocks["b3"].props.checked, true);

// 5. Inline content (rich text) survives untouched.
assert.deepEqual(flat.blocks["b3"].content, [
  { type: "text", text: "grandchild", styles: { bold: true } },
]);

// 6. Through JSON and back gives the same nested document.
const onDisk = JSON.parse(JSON.stringify(flat));
const back = toBlockNoteBlocks(onDisk);
assert.equal(back.length, 2, "two roots restored");
assert.equal(back[0].children[0].children[0].id, "b3", "grandchild restored in place");
assert.deepEqual(back[0].children[0].children[0].props, nested[0].children[0].children[0].props);

// 7. Type as a lens: changing a type keeps props the new type does not read.
//    Turn the checked to-do into a heading and back; `checked` must survive.
const lensed: BNBlock[] = [
  {
    ...nested[0].children[0].children[0],
    type: "heading",
    props: { ...nested[0].children[0].children[0].props, level: 2 },
  },
];
flat = toPageDoc(flat, lensed, "Test page");
assert.equal(flat.blocks["b3"].type, "heading");
assert.equal(flat.blocks["b3"].props.checked, true, "checked survives a type change");
assert.equal(flat.blocks["b3"].props.level, 2);

const backAgain = toBlockNoteBlocks(flat);
const restored = backAgain[0];
assert.equal(restored.type, "heading");
assert.equal(restored.props.checked, true, "checked still there on reload");

// 8. Wikilinks are found whether typed as text or inserted as a chip, deduped
//    case-insensitively, and never double-counted.
const linkPage = emptyPage("Home");
const linked = toPageDoc(
  linkPage,
  [
    {
      id: "l1",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [
        { type: "text", text: "see [[Alpha beta]] and ", styles: {} },
        { type: "wikilink", props: { target: "Alpha Beta" } },
        { type: "text", text: " plus [[Gamma]]", styles: {} },
      ],
      children: [],
    },
  ],
  "Home",
);

assert.deepEqual(linksFromDoc(linked), ["Alpha beta", "Gamma"], "both forms, deduped");

// 9. Backlinks resolve by title, case-insensitively, and a page linking to itself is
//    not its own backlink.
const sourceDoc = toPageDoc(
  emptyPage("Source page"),
  [
    {
      id: "s1",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: "back to [[home]]", styles: {} }],
      children: [],
    },
  ],
  "Source page",
);

const rows = [summarize(linked, 0), summarize(sourceDoc, 1)];
assert.deepEqual(
  backlinksFor("Home", rows).map((p) => p.title),
  ["Source page"],
  "the linking page is listed, the target is not",
);
assert.deepEqual(backlinksFor("Nobody", rows), [], "unknown title has no backlinks");

// 10. Search: body matches produce a snippet containing the hit, title matches score
//     higher, and misses return null.
const searchable = toPageDoc(
  emptyPage("Kale"),
  [
    {
      id: "x1",
      type: "paragraph",
      props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: "Lacinato kale is a brassica", styles: {} }],
      children: [],
    },
  ],
  "Kale",
);

const bodyHit = searchDoc(searchable, "Kale", "brassica");
assert.ok(bodyHit, "body match found");
assert.equal(bodyHit.hit, "brassica");
assert.equal(searchDoc(searchable, "Kale", "zzz"), null, "miss returns null");

const titleHit = searchDoc(searchable, "Kale", "kale");
assert.ok(titleHit, "title match found");
assert.ok(titleHit.score >= 5, "title matches outrank body-only matches");

assert.ok(pageText(searchable).includes("Lacinato kale"), "page text is extracted");

// 11. Fuzzy title matching: subsequences match, non-subsequences don't, and tighter
//     matches on shorter titles rank first.
assert.ok(fuzzyMatch("kale", "Kale"), "exact word matches");
assert.ok(fuzzyMatch("kale", "Lacinato kale salad"), "substring matches");
assert.ok(fuzzyMatch("kls", "Kale Salad"), "subsequence matches");
assert.equal(fuzzyMatch("kale", "Brassica"), null, "missing characters do not match");
assert.equal(fuzzyMatch("elk", "Kale"), null, "order matters");
assert.equal(fuzzyMatch("   ", "Kale")?.score, 0, "blank query matches everything at score 0");

const rank = ["Lacinato kale salad", "Kale", "Kaleidoscope notes"]
  .map((t) => ({ t, s: fuzzyMatch("kale", t)?.score ?? -Infinity }))
  .sort((a, b) => b.s - a.s)
  .map((r) => r.t);
assert.equal(rank[0], "Kale", `shortest tightest match should win, got ${rank.join(" > ")}`);

// 12. Highlighting marks exactly the matched characters.
const parts = highlight("Kale", fuzzyMatch("kl", "Kale")!.indices);
assert.equal(
  parts.map((p) => (p.hit ? `[${p.text}]` : p.text)).join(""),
  "[K]a[l]e",
  "runs are grouped and only matched chars are marked",
);

// 13. Page tree: nesting, breadcrumb chain, and resilience to bad pointers.
const row = (id: string, parent: string | null, order: number, title: string) => ({
  id,
  title,
  parent,
  order,
  updatedAt: "",
  links: [],
});

const flatRows = [
  row("a", null, 0, "A"),
  row("b", "a", 1, "B"),
  row("c", "b", 2, "C"),
  row("d", null, 3, "D"),
];

const tree = pageTree(flatRows);
assert.equal(tree.length, 2, "two roots");
assert.equal(tree[0].id, "a", "root order follows summary order");
assert.equal(tree[0].children[0].id, "b", "child attached to its parent");
assert.equal(tree[0].children[0].children[0].id, "c", "grandchild attached");
assert.deepEqual(
  ancestorsOf("c", flatRows).map((p) => p.id),
  ["a", "b"],
  "breadcrumbs are root-first",
);

// A parent cycle must not hide pages: both become roots.
const cyclic = pageTree([row("e", "f", 0, "E"), row("f", "e", 1, "F")]);
assert.equal(cyclic.length, 2, "cycle broken, nothing lost");

// A dangling parent pointer falls back to root.
const orphaned = pageTree([row("g", "gone", 0, "G")]);
assert.equal(orphaned.length, 1);
assert.equal(orphaned[0].id, "g");

// 14. Typed [[brackets]] become chips on load, so a hand-typed link is clickable too.
const typed = linkifyInline([
  { type: "text", text: "see [[Kale]] and [[Chard]] now", styles: { bold: true } },
]);
assert.equal(typed.length, 5, "two links split the run into five nodes");
assert.deepEqual(
  typed.map((n: any) => (n.type === "wikilink" ? `<${n.props.target}>` : n.text)),
  ["see ", "<Kale>", " and ", "<Chard>", " now"],
);
assert.deepEqual((typed[0] as any).styles, { bold: true }, "styles survive the split");

const plain = [{ type: "text", text: "no links here", styles: {} }];
assert.equal(linkifyInline(plain).length, 1, "text without links is left alone");
assert.equal(linkifyInline(plain)[0], plain[0], "and not needlessly copied");




// 15. Block links: several URLs per block, deduped by URL, pruned when the block goes.
assert.equal(normalizeUrl("example.com/parts"), "https://example.com/parts");
assert.equal(normalizeUrl("  https://a.b/c  "), "https://a.b/c");
assert.equal(normalizeUrl("not a url"), null);
assert.equal(normalizeUrl("   "), null);
assert.equal(hostOf("https://www.rockauto.com/x"), "rockauto.com");

const oil = emptyPage("Oil change") as any;
const oilBlock = "b1";
oil.blocks[oilBlock] = {
  id: oilBlock,
  type: "paragraph",
  props: {},
  content: [{ type: "text", text: "oil change", styles: {} }],
  children: [],
  parent: oil.page.id,
  createdAt: "t",
  updatedAt: "t",
};
oil.page.children = [oilBlock];

let withLinks = withBlockLink(oil, oilBlock, {
  kind: "url",
  url: "https://a.com",
  title: "A",
  addedAt: "t",
});
withLinks = withBlockLink(withLinks, oilBlock, {
  kind: "url",
  url: "https://b.com",
  title: "B",
  addedAt: "t",
});
withLinks = withBlockLink(withLinks, oilBlock, {
  kind: "url",
  url: "https://a.com",
  title: "A2",
  addedAt: "t2",
});

assert.equal(linksOf(withLinks, oilBlock).length, 2, "re-adding a URL replaces it");
assert.equal(linksOf(withLinks, oilBlock)[0].title, "A2", "newest link first");
assert.equal(blocksWithLinks(withLinks).length, 1, "page walks find the block");

// A page reference is a separate identity from a URL, and survives a rename of the
// target because it stores the id.
withLinks = withBlockLink(withLinks, oilBlock, {
  kind: "page",
  pageId: "page-oil",
  title: "Oil change",
  addedAt: "t3",
});
assert.equal(linksOf(withLinks, oilBlock).length, 3, "page ref coexists with urls");
assert.deepEqual(
  linksOf(withLinks, oilBlock).map((l) => (l.kind === "page" ? `page:${l.pageId}` : l.url)),
  ["page:page-oil", "https://a.com", "https://b.com"],
  "page ref is newest and keyed by id",
);
withLinks = withBlockLink(withLinks, oilBlock, {
  kind: "page",
  pageId: "page-oil",
  title: "Oil change (renamed)",
  addedAt: "t4",
});
assert.equal(linksOf(withLinks, oilBlock).length, 3, "duplicate page ref replaced, not added");
assert.equal(
  (linksOf(withLinks, oilBlock)[0] as { title: string }).title,
  "Oil change (renamed)",
  "re-adding a page ref updates the label",
);

// Links written before page refs existed carry no `kind`; they must read as URLs.
assert.deepEqual(
  normalizeLinks([{ url: "https://old.example/x", title: "Old", addedAt: "t" }]),
  [{ kind: "url", url: "https://old.example/x", title: "Old", addedAt: "t" }],
  "legacy entries are read as urls",
);

const oneLeft = withoutBlockLink(withLinks, oilBlock, "url:https://b.com");
assert.equal(linksOf(oneLeft, oilBlock).length, 2);
assert.deepEqual(
  withoutBlockLink(withoutBlockLink(oneLeft, oilBlock, "url:https://a.com"), oilBlock, "page:page-oil")
    .blockLinks,
  {},
  "removing the last link drops the block key",
);

assert.deepEqual(
  toPageDoc(withLinks, [], "Oil change").blockLinks,
  {},
  "links for a deleted block are pruned on save",
);

// ---- the research milestone: cite a source, reword, cite again, export ----

const block = (id: string, text: string): BNBlock => ({
  id,
  type: "paragraph",
  props: {},
  content: [{ type: "text", text, styles: {} }],
  children: [],
});

let research = toPageDoc(
  emptyPage("Oil change research", null, "pg-research"),
  [block("b-task", "Drain the oil cold"), block("b-note", "Use 5W-30")],
  "Oil change research",
);
research = withBlockLink(research, "b-task", {
  kind: "url",
  url: "https://parts.example/oil",
  title: "Parts catalogue",
  addedAt: "t1",
});
research = withBlockLink(research, "b-note", {
  kind: "url",
  url: "https://parts.example/oil",
  title: "Parts catalogue",
  addedAt: "t2",
});
research = withBlockLink(research, "b-task", {
  kind: "page",
  pageId: "pg-oil",
  title: "Oil change",
  addedAt: "t3",
});

// Rewording the block keeps its sources: they are keyed by block id, not by text.
const reworded = toPageDoc(
  research,
  [block("b-task", "Drain the oil while the engine is warm"), block("b-note", "Use 5W-30")],
  "Oil change research",
);
assert.equal(linksOf(reworded, "b-task").length, 2, "rewording a block keeps its sources");
assert.equal(
  linksOf(reworded, "b-task")[0].kind,
  "page",
  "and preserves which source is which",
);

const grouped = sourcesOfPage(reworded);
assert.equal(grouped.length, 2, "a url cited twice is one source, plus one page ref");
const partsSource = grouped.find((g) => g.link.kind === "url");
assert.deepEqual(
  partsSource?.blockIds,
  ["b-task", "b-note"],
  "one source grouped across the blocks that cite it",
);

const md = toMarkdown(reworded);
assert.ok(md.startsWith("# Oil change research"), "export opens with the page title");
assert.match(md, /Drain the oil while the engine is warm/, "export carries the current text");
const marks = (md.match(/\[\^\d+\](?!:)/g) ?? []).length;
assert.equal(marks, 3, "every citation is marked, the twice-cited source included");
assert.equal((md.match(/^\[\^\d+\]:/gm) ?? []).length, 2, "one definition per source");

const urlFootnote = md.match(/^\[\^(\d+)\]:.*parts\.example\/oil/m)?.[1];
assert.ok(urlFootnote, "the url is defined in the bibliography");
assert.equal(
  (md.match(new RegExp(`\\[\\^${urlFootnote}\\](?!:)`, "g")) ?? []).length,
  2,
  "the source cited by two blocks is marked in both, and defined once",
);
assert.match(md, /## Sources/, "export has a sources section");
assert.match(md, /https:\/\/parts\.example\/oil/, "export carries the url");
assert.match(md, /cited in 2 blocks/, "export records how widely a source is cited");

console.log("model round-trip: all assertions passed");
