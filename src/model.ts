/**
 * Our block model, plus the conversion to and from BlockNote's nested document.
 *
 * Notion's block is { id, type, properties, content, parent } where `content` is the
 * list of *child block ids*. BlockNote's block is { id, type, props, content, children }
 * where `content` is the inline payload (the text) and `children` is the nested array.
 * The word "content" means opposite things in the two systems, so we rename Notion's:
 *
 *   Notion `properties` -> our `props`
 *   Notion `content`    -> our `children`   (ordered downward pointers)
 *   Notion `parent`     -> our `parent`     (upward pointer)
 *   Notion rich text    -> our `content`    (inline payload)
 *
 * Two rules from the teardown that we keep:
 *   1. `props` is never pruned when the type changes. It is a superset of what the
 *      current type reads, so turning a checked to-do into a heading and back keeps
 *      the checkmark.
 *   2. A block is written back to disk exactly once per save, whole, so a crash cannot
 *      leave a half-updated tree.
 */

export type BlockId = string;

export interface Block {
  id: BlockId;
  type: string;
  /** Type-specific attributes. Never pruned on type change. */
  props: Record<string, unknown>;
  /** Inline payload: rich text runs, table content, or undefined for atoms. */
  content?: unknown;
  /** Ordered child block ids — the downward pointers that define order. */
  children: BlockId[];
  /** Upward pointer. Null only for the page block itself. */
  parent: BlockId | null;
  createdAt: string;
  updatedAt: string;
}

export interface PageDoc {
  version: 1;
  page: Block;
  blocks: Record<BlockId, Block>;
  /**
   * URLs attached to individual blocks, keyed by block id. Separate from the block's own
   * `props` so that turning a paragraph into a to-do cannot drop its references, and so
   * that a block never has to grow a per-type prop just to hold links.
   */
  blockLinks?: Record<BlockId, BlockLink[]>;
}

/** A reference attached to a block: either an external URL or another page. */
export type BlockLink =
  | { kind: "url"; url: string; title: string; addedAt: string }
  | { kind: "page"; pageId: string; title: string; addedAt: string };

export interface PageSummary {
  id: BlockId;
  title: string;
  parent: BlockId | null;
  order: number;
  updatedAt: string;
  /** Titles this page links to. Derived on read, never stored. */
  links: string[];
}

// ---------------------------------------------------------------------------
// BlockNote <-> Block
// ---------------------------------------------------------------------------

/** The slice of BlockNote's Block type we actually touch. Kept structural so we do not
 *  depend on BlockNote's generics in the persisted format. */
export interface BNBlock {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children: BNBlock[];
}

const now = () => new Date().toISOString();

export function newBlockId(): BlockId {
  return crypto.randomUUID();
}

export function emptyPage(
  title: string,
  parent: BlockId | null = null,
  id: BlockId = newBlockId(),
): PageDoc {
  const ts = now();
  const page: Block = {
    id,
    type: "page",
    props: { title },
    children: [],
    parent,
    createdAt: ts,
    updatedAt: ts,
  };
  return { version: 1, page, blocks: { [id]: page }, blockLinks: {} };
}

export function pageTitle(doc: PageDoc): string {
  const t = doc.page.props.title;
  return typeof t === "string" && t.trim() ? t : "Untitled";
}

/**
 * Flatten BlockNote's nested document into the page's block map.
 * `previous` lets us keep original createdAt timestamps across saves.
 */
export function toPageDoc(
  doc: PageDoc,
  blocks: BNBlock[],
  title: string,
): PageDoc {
  const ts = now();
  const map: Record<BlockId, Block> = {};

  const walk = (siblings: BNBlock[], parent: BlockId | null): BlockId[] =>
    siblings.map((bn) => {
      const prev = doc.blocks[bn.id];
      map[bn.id] = {
        id: bn.id,
        type: bn.type,
        props: { ...bn.props },
        content: bn.content,
        children: walk(bn.children ?? [], bn.id),
        parent,
        createdAt: prev?.createdAt ?? ts,
        updatedAt: ts,
      };
      return bn.id;
    });

  const rootIds = walk(blocks, doc.page.id);

  const page: Block = {
    ...doc.page,
    props: { ...doc.page.props, title },
    children: rootIds,
    updatedAt: ts,
  };

  map[page.id] = page;

  // Drop links belonging to blocks that no longer exist, so deleting a block cannot leave
  // orphan entries in the file forever.
  const blockLinks: Record<string, BlockLink[]> = {};
  for (const [blockId, list] of Object.entries(doc.blockLinks ?? {})) {
    if (map[blockId] && list.length > 0) blockLinks[blockId] = list;
  }

  return { version: 1, page, blocks: map, blockLinks };
}

/** Rebuild BlockNote's nested document from the flat page map. */
export function toBlockNoteBlocks(doc: PageDoc): BNBlock[] {
  const build = (ids: BlockId[]): BNBlock[] =>
    ids
      .map((id) => doc.blocks[id])
      .filter((b): b is Block => Boolean(b))
      .map((b) => ({
        id: b.id,
        type: b.type,
        props: b.props,
        // Hand-typed [[brackets]] become chips here, so a link is clickable whether it was
        // inserted from the menu or typed out.
        content: Array.isArray(b.content) ? linkifyInline(b.content) : b.content,
        children: build(b.children),
      }));

  return build(doc.page.children);
}

/**
 * Split text runs so any `[[Target]]` inside them becomes a wikilink chip. Styling on the
 * surrounding text is preserved.
 */
export function linkifyInline<T>(content: T[]): T[] {
  const out: T[] = [];
  for (const node of content as unknown as {
    type?: string;
    text?: string;
    styles?: unknown;
  }[]) {
    if (node?.type !== "text" || typeof node.text !== "string") {
      out.push(node as unknown as T);
      continue;
    }

    const src = node.text;
    const re = new RegExp(WIKILINK_RE.source, "g");
    let cursor = 0;
    let m: RegExpExecArray | null;

    while ((m = re.exec(src))) {
      const target = m[1].trim();
      if (!target) continue;
      if (m.index > cursor) {
        out.push({
          type: "text",
          text: src.slice(cursor, m.index),
          styles: node.styles,
        } as unknown as T);
      }
      out.push({ type: "wikilink", props: { target } } as unknown as T);
      cursor = m.index + m[0].length;
    }

    if (cursor === 0) out.push(node as unknown as T);
    else if (cursor < src.length) {
      out.push({
        type: "text",
        text: src.slice(cursor),
        styles: node.styles,
      } as unknown as T);
    }
  }
  return out;
}

export function summarize(doc: PageDoc, order: number): PageSummary {
  return {
    id: doc.page.id,
    title: pageTitle(doc),
    parent: doc.page.parent,
    order,
    updatedAt: doc.page.updatedAt,
    links: linksFromDoc(doc),
  };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** `[[Target]]` inside a run of text. Mirrors the Rust scanner in store.rs. */
const WIKILINK_RE = /\[\[([^[\]\n]+)\]\]/g;

function pushLink(out: string[], target: string) {
  const t = target.trim();
  if (!t) return;
  if (out.some((s) => s.toLowerCase() === t.toLowerCase())) return;
  out.push(t);
}

/** Every title a page links to, whether typed as `[[text]]` or inserted as a chip. */
export function linksFromDoc(doc: PageDoc): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 24 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    const obj = v as Record<string, unknown>;
    if (obj.type === "wikilink") {
      const props = obj.props as Record<string, unknown> | undefined;
      if (typeof props?.target === "string") pushLink(out, props.target);
    }
    if (typeof obj.text === "string") {
      for (const m of obj.text.matchAll(WIKILINK_RE)) pushLink(out, m[1]);
    }
    for (const child of Object.values(obj)) walk(child, depth + 1);
  };

  for (const block of Object.values(doc.blocks)) walk(block.content, 0);
  return out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

/** Pages that link to `title`, case-insensitively. */
export function backlinksFor(title: string, pages: PageSummary[]): PageSummary[] {
  const needle = title.trim().toLowerCase();
  if (!needle) return [];
  return pages.filter((p) => p.links.some((l) => l.toLowerCase() === needle));
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export interface SearchHit {
  id: string;
  title: string;
  score: number;
  /** Snippet split around the match so the UI highlights without parsing. */
  pre: string;
  hit: string;
  post: string;
}

/** Plain text of a page in document order. Mirrors `page_text` in store.rs. */
export function pageText(doc: PageDoc): string {
  const parts: string[] = [];

  const inline = (v: unknown) => {
    if (v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v) inline(item);
      return;
    }
    const obj = v as Record<string, unknown>;
    if (obj.type === "wikilink") {
      const props = obj.props as Record<string, unknown> | undefined;
      if (typeof props?.target === "string") parts.push(props.target);
    }
    if (typeof obj.text === "string") parts.push(obj.text);
    for (const [key, child] of Object.entries(obj)) {
      if (key === "text" || key === "props") continue;
      inline(child);
    }
  };

  const walk = (ids: string[], depth: number) => {
    if (depth > 32) return;
    for (const id of ids) {
      const block = doc.blocks[id];
      if (!block) continue;
      inline(block.content);
      walk(block.children, depth + 1);
    }
  };

  walk(doc.page.children, 0);
  return parts.join(" ");
}

/** Case-insensitive substring search with a snippet. Mirrors `search_pages` in store.rs. */
export function searchDoc(doc: PageDoc, title: string, query: string): SearchHit | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;

  const body = pageText(doc);
  const bodyLower = body.toLowerCase();
  let score = 0;
  if (title.toLowerCase().includes(q)) score += 5;
  score += Math.min(5, bodyLower.split(q).length - 1);
  if (score === 0) return null;

  const pos = bodyLower.indexOf(q);
  if (pos < 0) {
    return { id: doc.page.id, title, score, pre: "", hit: "", post: "title match" };
  }

  const start = Math.max(0, pos - 40);
  const end = Math.min(body.length, pos + q.length + 60);
  return {
    id: doc.page.id,
    title,
    score,
    pre: (start > 0 ? "…" : "") + body.slice(start, pos),
    hit: body.slice(pos, pos + q.length),
    post: body.slice(pos + q.length, end) + (end < body.length ? "…" : ""),
  };
}

/** Count every block in a page, for a cheap "did anything change" signal. */
export function blockCount(doc: PageDoc): number {
  return Object.keys(doc.blocks).length;
}

// ---------------------------------------------------------------------------
// Page tree
// ---------------------------------------------------------------------------

export interface PageNode extends PageSummary {
  children: PageNode[];
}

/** True when every parent pointer on the way up resolves without revisiting a page. */
function chainIsClean(id: string, byId: Map<string, PageSummary>): boolean {
  const seen = new Set<string>([id]);
  let cur = byId.get(id)?.parent ?? null;
  while (cur) {
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = byId.get(cur)?.parent ?? null;
  }
  return true;
}

/**
 * Build the sidebar tree. A page whose parent is missing or loops becomes a root, so a
 * corrupt pointer costs one nesting level instead of hiding the page entirely.
 */
export function pageTree(pages: PageSummary[]): PageNode[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const nodes = new Map<string, PageNode>(
    pages.map((p) => [p.id, { ...p, children: [] as PageNode[] }]),
  );

  const roots: PageNode[] = [];
  for (const page of pages) {
    const node = nodes.get(page.id)!;
    const parent =
      page.parent && byId.has(page.parent) && chainIsClean(page.id, byId)
        ? nodes.get(page.parent)
        : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }

  const sortRec = (list: PageNode[]) => {
    list.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    for (const n of list) sortRec(n.children);
  };
  sortRec(roots);
  return roots;
}

/** Root-first trail of ancestors for breadcrumbs. */
export function ancestorsOf(id: string, pages: PageSummary[]): PageSummary[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const chain: PageSummary[] = [];
  const seen = new Set<string>([id]);
  let cur = byId.get(id)?.parent ?? null;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const page = byId.get(cur);
    if (!page) break;
    chain.unshift(page);
    cur = page.parent;
  }
  return chain;
}

/** Ids of every descendant of `id`, depth first. */
export function descendantsOf(id: string, pages: PageSummary[]): PageSummary[] {
  const out: PageSummary[] = [];
  const walk = (parentId: string, depth: number) => {
    if (depth > 32) return;
    for (const p of pages) {
      if (p.parent === parentId) {
        out.push(p);
        walk(p.id, depth + 1);
      }
    }
  };
  walk(id, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Block links — several URLs attached to one block
// ---------------------------------------------------------------------------

/** Accept a bare domain, add https://, reject anything that is not a real link. */
export function normalizeUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^(https?|mailto):/i.test(s)) return s;
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(s)) return `https://${s}`;
  return null;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function linksOf(doc: PageDoc, blockId: string): BlockLink[] {
  return normalizeLinks(doc.blockLinks?.[blockId]);
}

/** Stable identity for a link, used for dedupe and removal. */
export function linkKey(link: BlockLink): string {
  return link.kind === "page" ? `page:${link.pageId}` : `url:${link.url}`;
}

/**
 * Links written before page references existed have no `kind`; those are URLs. Reading
 * through this keeps old page files working without a migration pass.
 */
export function normalizeLinks(raw: unknown): BlockLink[] {
  if (!Array.isArray(raw)) return [];
  const out: BlockLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const l = item as {
      kind?: string;
      url?: string;
      pageId?: string;
      title?: string;
      addedAt?: string;
    };
    if (l.kind === "page" && typeof l.pageId === "string") {
      out.push({
        kind: "page",
        pageId: l.pageId,
        title: l.title ?? "Untitled",
        addedAt: l.addedAt ?? "",
      });
    } else if (typeof l.url === "string") {
      out.push({
        kind: "url",
        url: l.url,
        title: l.title ?? hostOf(l.url),
        addedAt: l.addedAt ?? "",
      });
    }
  }
  return out;
}

/**
 * Attach a link to a block. Re-adding the same target replaces the old entry instead of
 * duplicating it, which is what happens when you paste a link twice.
 */
export function withBlockLink(doc: PageDoc, blockId: string, link: BlockLink): PageDoc {
  const key = linkKey(link);
  const existing = linksOf(doc, blockId).filter((l) => linkKey(l) !== key);
  return { ...doc, blockLinks: { ...doc.blockLinks, [blockId]: [link, ...existing] } };
}

export function withoutBlockLink(doc: PageDoc, blockId: string, key: string): PageDoc {
  const next = linksOf(doc, blockId).filter((l) => linkKey(l) !== key);
  const blockLinks: Record<string, BlockLink[]> = { ...doc.blockLinks };
  if (next.length > 0) blockLinks[blockId] = next;
  else delete blockLinks[blockId];
  return { ...doc, blockLinks };
}

/** Every block that carries links, in document order. */
export function blocksWithLinks(doc: PageDoc): { blockId: string; links: BlockLink[] }[] {
  const out: { blockId: string; links: BlockLink[] }[] = [];
  const seen = new Set<string>();
  const walk = (ids: string[]) => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const links = linksOf(doc, id);
      if (links.length > 0) out.push({ blockId: id, links });
      walk(doc.blocks[id]?.children ?? []);
    }
  };
  walk(doc.page.children);
  return out;
}

// ---------------------------------------------------------------------------
// Sources: one reference, cited by many blocks
// ---------------------------------------------------------------------------

export interface SourceGroup {
  key: string;
  link: BlockLink;
  /** Blocks citing this source, in reading order. */
  blockIds: BlockId[];
}

/** Blocks in reading order: depth-first over the page block's children. */
export function blocksInOrder(doc: PageDoc): { block: Block; depth: number }[] {
  const out: { block: Block; depth: number }[] = [];
  const walk = (ids: BlockId[], depth: number) => {
    for (const id of ids) {
      const block = doc.blocks[id];
      if (!block) continue;
      out.push({ block, depth });
      walk(block.children, depth + 1);
    }
  };
  walk(doc.page.children, 0);
  return out;
}

/**
 * Every source on the page, grouped by what it points at, in order of first citation.
 * Two blocks citing the same URL collapse into one group — that grouping is the point of
 * the references panel, and the same grouping shapes the markdown export.
 */
export function sourcesOfPage(doc: PageDoc): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const { block } of blocksInOrder(doc)) {
    for (const link of normalizeLinks(doc.blockLinks?.[block.id])) {
      const key = linkKey(link);
      const existing = groups.get(key);
      if (existing) {
        existing.blockIds.push(block.id);
        // A re-added reference carries the newest label the user typed.
        existing.link = link;
      } else {
        groups.set(key, { key, link, blockIds: [block.id] });
      }
    }
  }
  return [...groups.values()];
}

/** One line describing a source, used by the panel and the export. */
export function describeSource(link: BlockLink): string {
  return link.kind === "url" ? link.url : `page:${link.title}`;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

interface InlineRun {
  type?: string;
  text?: string;
  href?: string;
  content?: unknown;
  styles?: Record<string, unknown>;
}

/** Inline content of a block as markdown. Unknown shapes degrade to their text. */
export function inlineToMarkdown(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      if (typeof raw === "string") return raw;
      const run = raw as InlineRun;
      if (run.type === "link") {
        const label = inlineToMarkdown(run.content) || run.href || "";
        return `[${label}](${run.href ?? ""})`;
      }
      let text = run.text ?? "";
      if (!text) return "";
      const s = run.styles ?? {};
      if (s.code) text = `\`${text}\``;
      if (s.bold) text = `**${text}**`;
      if (s.italic) text = `*${text}*`;
      if (s.strike) text = `~~${text}~~`;
      return text;
    })
    .join("");
}

/** A single block, without its children, as markdown. */
export function blockToMarkdown(block: Block): string {
  const text = inlineToMarkdown(block.content);
  const props = block.props as { level?: unknown; language?: unknown; checked?: unknown };
  switch (block.type) {
    case "heading": {
      const level = typeof props.level === "number" ? Math.min(6, Math.max(1, props.level)) : 1;
      return `${"#".repeat(level)} ${text}`;
    }
    case "quote":
      return text
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "codeBlock": {
      const lang = typeof props.language === "string" ? props.language : "";
      return ["```" + lang, text, "```"].join("\n");
    }
    case "bulletListItem":
      return `- ${text}`;
    case "numberedListItem":
      return `1. ${text}`;
    case "checkListItem":
      return `- [${props.checked ? "x" : " "}] ${text}`;
    default:
      return text;
  }
}

/**
 * The page as portable markdown. Sources are cited inline as footnote markers and defined
 * once at the bottom, so a source cited by four blocks appears four times in the prose and
 * exactly once in the bibliography.
 */
export function toMarkdown(doc: PageDoc): string {
  const groups = sourcesOfPage(doc);
  const number = new Map(groups.map((g, i) => [g.key, i + 1]));

  const lines: string[] = [`# ${pageTitle(doc)}`, ""];

  for (const { block, depth } of blocksInOrder(doc)) {
    const refs = normalizeLinks(doc.blockLinks?.[block.id]);
    let body = blockToMarkdown(block);
    if (refs.length > 0) {
      const marks = refs.map((l) => `[^${number.get(linkKey(l)) ?? 0}]`).join("");
      body = body.trim() ? `${body} ${marks}` : marks;
    }
    const pad = block.type === "codeBlock" ? "" : "  ".repeat(depth);
    lines.push(
      body
        .split("\n")
        .map((l) => (pad && l ? pad + l : l))
        .join("\n"),
    );
    lines.push("");
  }

  if (groups.length > 0) {
    lines.push("## Sources", "");
    groups.forEach((g, i) => {
      const cited = `*(cited in ${g.blockIds.length} ${g.blockIds.length === 1 ? "block" : "blocks"})*`;
      lines.push(`[^${i + 1}]: ${g.link.title} — ${describeSource(g.link)} ${cited}`);
    });
    lines.push("");
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
