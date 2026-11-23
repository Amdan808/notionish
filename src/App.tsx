import { useCallback, useEffect, useRef, useState } from "react";
import type { PartialBlock } from "@blocknote/core";
import { BlockNoteView } from "@blocknote/mantine";
import { SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import {
  getDefaultReactSlashMenuItems,
  type DefaultReactSuggestionItem,
} from "@blocknote/react";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";

import type { BNBlock, PageDoc, PageNode, PageSummary } from "./model";
import {
  ancestorsOf,
  backlinksFor,
  hostOf,
  linksOf,
  pageTitle,
  pageTree,
  toBlockNoteBlocks,
  toPageDoc,
  withBlockLink,
  withoutBlockLink,
} from "./model";
import type { BlockLink } from "./model";
import { insertWikilink, noteSchema } from "./links";
import { confirmAction } from "./confirm";
import { EXTERNAL_URL, openExternal } from "./openExternal";
import SearchPalette from "./SearchPalette";
import LinksPanel from "./LinksPanel";
import QuickSwitcher from "./QuickSwitcher";
import { isTauri, store } from "./store";

type Status = "idle" | "saving" | "saved" | "error";

/** Guards the first-boot effect against React StrictMode's double invoke, which would
 *  otherwise create two pages when the workspace is empty. */
let booted = false;

export default function App() {
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [doc, setDoc] = useState<PageDoc | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [workspace, setWorkspace] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const docRef = useRef<PageDoc | null>(null);
  const timer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    const rows = await store.listPages();
    setPages(rows);
    return rows;
  }, []);

  // First boot: open the last-used page, or make one.
  useEffect(() => {
    if (booted) return;
    booted = true;
    (async () => {
      setWorkspace(await store.workspacePath());
      let rows = await store.listPages();
      if (rows.length === 0) {
        const created = await store.createPage("Untitled");
        rows = await store.listPages();
        setActiveId(created.page.id);
        setDoc(created);
        docRef.current = created;
      } else {
        setActiveId(rows[0].id);
      }
      setPages(rows);
    })();
  }, []);

  // Load the selected page.
  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    (async () => {
      const loaded = await store.loadPage(activeId);
      if (cancelled) return;
      setDoc(loaded);
      docRef.current = loaded;
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  /** Debounced write. Every edit rebuilds the whole page document and saves it as one
   *  file, so a crash cannot leave half a tree. */
  const handleEdit = useCallback(
    (blocks: BNBlock[], title: string) => {
      const base = docRef.current;
      if (!base) return;
      const next = toPageDoc(base, blocks, title);
      docRef.current = next;
      setStatus("saving");
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(async () => {
        try {
          await store.savePage(next);
          await refresh();
          setStatus("saved");
        } catch (err) {
          console.error("save failed", err);
          setStatus("error");
        }
      }, 400);
    },
    [refresh],
  );

  /** Attach a URL to a block and persist immediately — links are deliberate actions, not
   *  typing, so they do not belong in the 400 ms debounce. */
  const addBlockLink = async (blockId: string, url: string) => {
    const base = docRef.current;
    if (!base) return;
    const link: BlockLink = {
      url,
      title: hostOf(url),
      addedAt: new Date().toISOString(),
    };
    const next = withBlockLink(base, blockId, link);
    docRef.current = next;
    setDoc(next);
    try {
      await store.savePage(next);
      setStatus("saved");
    } catch (err) {
      console.error("could not save link", err);
      setStatus("error");
    }
  };

  const removeBlockLink = async (blockId: string, url: string) => {
    const base = docRef.current;
    if (!base) return;
    const next = withoutBlockLink(base, blockId, url);
    docRef.current = next;
    setDoc(next);
    try {
      await store.savePage(next);
      setStatus("saved");
    } catch (err) {
      console.error("could not remove link", err);
      setStatus("error");
    }
  };

  const createPage = async (parentId: string | null = null) => {
    const created = await store.createPage("Untitled", parentId);
    await refresh();
    if (parentId) {
      // Make sure the new child is visible in the tree.
      setCollapsed((prev) => {
        if (!prev.has(parentId)) return prev;
        const next = new Set(prev);
        next.delete(parentId);
        return next;
      });
    }
    setDoc(created);
    docRef.current = created;
    setActiveId(created.page.id);
    return created;
  };

  const toggleCollapsed = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const deletePage = async (id: string) => {
    const target = pages.find((p) => p.id === id);
    if (!target) return;

    const childCount = pages.filter((p) => p.parent === id).length;
    const detail =
      childCount > 0
        ? ` Its ${childCount} child ${childCount === 1 ? "page" : "pages"} will move up one level.`
        : "";
    const ok = await confirmAction(
      `Move "${target.title || "Untitled"}" to the workspace trash?${detail} You can restore the file by hand.`,
      { title: "Delete page", okLabel: "Move to trash", cancelLabel: "Cancel" },
    );
    if (!ok) return;

    // Reparent before deleting, so children never point at a page that is gone.
    const orphans = pages.filter((p) => p.parent === id);
    for (const child of orphans) {
      const doc = await store.loadPage(child.id);
      if (!doc) continue;
      doc.page.parent = target.parent;
      doc.blocks[doc.page.id] = doc.page;
      await store.savePage(doc);
    }

    await store.deletePage(id);
    const rows = await refresh();
    if (activeId === id) {
      if (rows.length > 0) setActiveId(rows[0].id);
      else await createPage();
    }
  };

  /** Follow a wikilink. Unknown titles create the page, like Obsidian's red links. */
  const openByTitle = useCallback(
    async (rawTitle: string) => {
      const wanted = rawTitle.trim();
      if (!wanted) return;
      const needle = wanted.toLowerCase();
      const existing = pages.find((p) => p.title.trim().toLowerCase() === needle);
      if (existing) {
        setActiveId(existing.id);
        return;
      }
      const created = await store.createPage(wanted);
      await refresh();
      setDoc(created);
      docRef.current = created;
      setActiveId(created.page.id);
    },
    [pages, refresh],
  );

  // Chips are rendered inside ProseMirror's editable tree, which handles pointer events
  // itself and never lets React's onClick fire. Delegating in the capture phase at the
  // document level runs before the editor sees the event, so navigation actually happens.
  useEffect(() => {
    const chipOf = (node: EventTarget | null): HTMLElement | null => {
      const el = node instanceof HTMLElement ? node.closest(".wikilink") : null;
      return el instanceof HTMLElement ? el : null;
    };

    const go = (chip: HTMLElement) => {
      const target = chip.dataset.wikilinkTarget ?? "";
      if (!target) return;
      void openByTitle(target).catch((err) => {
        console.error("wikilink navigation failed", target, err);
      });
    };

    const onClick = (e: MouseEvent) => {
      const chip = chipOf(e.target);
      if (!chip) return;
      // Suppress the editor's default so clicking a link navigates instead of placing a
      // caret; otherwise the click also collapses the selection inside the chip.
      e.preventDefault();
      e.stopPropagation();
      go(chip);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const chip = chipOf(e.target);
      if (!chip) return;
      e.preventDefault();
      e.stopPropagation();
      go(chip);
    };

    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openByTitle]);

  // External hyperlinks are useless without this: the webview refuses to navigate to
  // another origin and window.open is a no-op, so the URL goes to the OS browser instead.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const anchor =
        e.target instanceof HTMLElement ? e.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!EXTERNAL_URL.test(href)) return;
      e.preventDefault();
      e.stopPropagation();
      void openExternal(href).catch((err) =>
        console.error("could not open link", href, err),
      );
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  // ⌘K searches everything; ⌘O jumps by title. Bound on window so both work from inside
  // the editor, which swallows most keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setSearchOpen(true);
      } else if (key === "o") {
        e.preventDefault();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const activeTitle = doc ? pageTitle(doc) : "";
  const backlinks = backlinksFor(activeTitle, pages);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-head">
          <span className="brand">notionish</span>
          <button className="icon-btn" title="New page" onClick={() => void createPage()}>
            +
          </button>
        </div>

        <nav className="page-list">
          <button className="search-row" onClick={() => setSearchOpen(true)}>
            <span>Search</span>
            <kbd>⌘K</kbd>
          </button>
          <button className="search-row" onClick={() => setQuickOpen(true)}>
            <span>Go to page</span>
            <kbd>⌘O</kbd>
          </button>
          {pageTree(pages).map((node) => (
            <PageRow
              key={node.id}
              node={node}
              depth={0}
              activeId={activeId}
              collapsed={collapsed}
              onSelect={setActiveId}
              onToggle={toggleCollapsed}
              onDelete={(id) => void deletePage(id)}
              onAddChild={(id) => void createPage(id)}
            />
          ))}
          {pages.length === 0 && <p className="empty">No pages yet.</p>}
        </nav>

        <footer className="sidebar-foot">
          <span className={`status status-${status}`}>
            {status === "saving" && "Saving…"}
            {status === "saved" && "Saved"}
            {status === "error" && "Save failed"}
            {status === "idle" && "Ready"}
          </span>
          {isTauri() && (
            <button className="link-btn" onClick={() => void store.revealWorkspace()}>
              Reveal files
            </button>
          )}
          <span className="workspace" title={workspace}>
            {workspace}
          </span>
        </footer>
      </aside>

      <main className="main">
        {doc ? (
          <PageEditor
            key={doc.page.id}
            doc={doc}
            onEdit={handleEdit}
            pageTitles={pages.map((p) => p.title)}
            backlinks={backlinks}
            ancestors={ancestorsOf(doc.page.id, pages)}
            onOpenId={(id) => setActiveId(id)}
            onCreateChild={() => void createPage(doc.page.id)}
            onAddLink={addBlockLink}
            onRemoveLink={removeBlockLink}
          />
        ) : (
          <div className="placeholder">Select or create a page.</div>
        )}
      </main>

      {searchOpen && (
        <SearchPalette onPick={(id) => setActiveId(id)} onClose={() => setSearchOpen(false)} />
      )}
      {quickOpen && (
        <QuickSwitcher
          pages={pages}
          onPick={(id) => setActiveId(id)}
          onClose={() => setQuickOpen(false)}
        />
      )}
    </div>
  );
}

function PageEditor({
  doc,
  onEdit,
  pageTitles,
  backlinks,
  ancestors,
  onOpenId,
  onCreateChild,
  onAddLink,
  onRemoveLink,
}: {
  doc: PageDoc;
  onEdit: (blocks: BNBlock[], title: string) => void;
  pageTitles: string[];
  backlinks: PageSummary[];
  ancestors: PageSummary[];
  onOpenId: (id: string) => void;
  onCreateChild: () => void;
  onAddLink: (blockId: string, url: string) => Promise<void>;
  onRemoveLink: (blockId: string, url: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(pageTitle(doc));
  const titleRef = useRef(title);

  // BlockNote throws on an empty initialContent, so an empty page starts with one
  // paragraph block. That block is what the cursor lands in on first open.
  const initialBlocks = (() => {
    const blocks = toBlockNoteBlocks(doc);
    return (blocks.length > 0
      ? blocks
      : [{ type: "paragraph", content: [] }]) as unknown as PartialBlock[];
  })();

  const editor = useCreateBlockNote({ schema: noteSchema, initialContent: initialBlocks });

  // Which block the cursor sits in decides which block the links panel is editing.
  const [cursorBlockId, setCursorBlockId] = useState<string | null>(null);
  const [cursorLabel, setCursorLabel] = useState("");

  useEffect(() => {
    const read = () => {
      try {
        const block = editor.getTextCursorPosition().block;
        setCursorBlockId(block.id);
        setCursorLabel(inlineTextOf(block.content).slice(0, 90));
      } catch {
        // No cursor yet (fresh mount); leave the panel in its empty state.
      }
    };
    read();
    const off = editor.onSelectionChange?.(read);
    return () => {
      if (typeof off === "function") off();
    };
  }, [editor]);

  const [panelOpen, setPanelOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const totalLinks = Object.values(doc.blockLinks ?? {}).reduce((n, l) => n + l.length, 0);

  // Gutter markers for blocks that carry links. Done by class on ProseMirror's own block
  // elements rather than by rendering inside the editor: appending nodes into PM's tree
  // gets wiped on the next keystroke, a class does not.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const apply = () => {
      host.querySelectorAll<HTMLElement>("[data-links-count]").forEach((el) => {
        el.removeAttribute("data-links-count");
        el.classList.remove("has-block-links");
      });
      for (const [id, links] of Object.entries(doc.blockLinks ?? {})) {
        if (!links || links.length === 0) continue;
        const el = host.querySelector<HTMLElement>(
          `[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`,
        );
        if (!el) continue;
        el.classList.add("has-block-links");
        el.setAttribute("data-links-count", String(links.length));
      }
    };

    apply();
    const t = window.setTimeout(apply, 60);
    return () => window.clearTimeout(t);
  }, [doc.blockLinks, editor]);

  const emit = (nextTitle: string) =>
    onEdit(editor.document as unknown as BNBlock[], nextTitle);

  return (
    <div className="page-shell">
      <div className="page">
        <div className="page-tools">
          <button
            className={`links-toggle${panelOpen ? " on" : ""}`}
            title="Links attached to blocks"
            onClick={() => setPanelOpen((v) => !v)}
          >
            <span aria-hidden>🔗</span>
            <span>Links{totalLinks > 0 ? ` · ${totalLinks}` : ""}</span>
          </button>
        </div>
      {ancestors.length > 0 && (
        <div className="breadcrumbs">
          {ancestors.map((a) => (
            <button key={a.id} className="crumb" onClick={() => onOpenId(a.id)}>
              {a.title || "Untitled"}
            </button>
          ))}
        </div>
      )}
      <input
        className="page-title-input"
        value={title}
        placeholder="Untitled"
        spellCheck={false}
        onChange={(e) => {
          setTitle(e.target.value);
          titleRef.current = e.target.value;
          emit(e.target.value);
        }}
      />
      <div className="editor-host" ref={hostRef}>
      <BlockNoteView editor={editor} theme="light" onChange={() => emit(titleRef.current)}>
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) => {
            const q = query.trim().toLowerCase();
            const childPage: DefaultReactSuggestionItem = {
              title: "Child page",
              subtext: "Nest a new page under this one",
              aliases: ["page", "subpage", "child", "nested", "new page"],
              icon: <span className="slash-icon">↳</span>,
              onItemClick: () => onCreateChild(),
            };
            const items = [...getDefaultReactSlashMenuItems(editor), childPage];
            if (!q) return items;
            return items.filter(
              (item) =>
                item.title.toLowerCase().includes(q) ||
                (item.aliases ?? []).some((a) => a.toLowerCase().includes(q)),
            );
          }}
        />
        <SuggestionMenuController
          triggerCharacter="[["
          getItems={async (query) => {
            const q = query.trim().toLowerCase();
            const known = pageTitles.filter((t) => t && t.toLowerCase() !== title.toLowerCase());
            const matches = known
              .filter((t) => t.toLowerCase().includes(q))
              .slice(0, 8)
              .map((t) => ({
                title: t,
                subtext: "Link to page",
                onItemClick: () => insertWikilink(editor, t),
              }));

            const exact = known.some((t) => t.toLowerCase() === q);
            const create =
              q && !exact
                ? [
                    {
                      title: `Create "${query.trim()}"`,
                      subtext: "New page, linked",
                      onItemClick: () => insertWikilink(editor, query.trim()),
                    },
                  ]
                : [];

            return [...matches, ...create];
          }}
        />
      </BlockNoteView>
      </div>

      <footer className="backlinks">
        {backlinks.length > 0 ? (
          <>
            <span className="backlinks-label">
              Linked from {backlinks.length} {backlinks.length === 1 ? "page" : "pages"}
            </span>
            <ul>
              {backlinks.map((b) => (
                <li key={b.id}>
                  <button className="backlink" onClick={() => onOpenId(b.id)}>
                    {b.title || "Untitled"}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <span className="backlinks-label muted">
            No backlinks yet — type <code>[[</code> in another page to link here.
          </span>
        )}
      </footer>
      </div>

      {panelOpen && (
        <LinksPanel
          blockId={cursorBlockId}
          label={cursorLabel}
          links={cursorBlockId ? linksOf(doc, cursorBlockId) : []}
          onClose={() => setPanelOpen(false)}
          onAdd={(url) => {
            if (cursorBlockId) void onAddLink(cursorBlockId, url);
          }}
          onRemove={(url) => {
            if (cursorBlockId) void onRemoveLink(cursorBlockId, url);
          }}
        />
      )}
    </div>
  );
}

function PageRow({
  node,
  depth,
  activeId,
  collapsed,
  onSelect,
  onToggle,
  onDelete,
  onAddChild,
}: {
  node: PageNode;
  depth: number;
  activeId: string | null;
  collapsed: Set<string>;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  onDelete: (id: string) => void;
  onAddChild: (id: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const isOpen = !collapsed.has(node.id);

  return (
    <>
      <div
        className={`page-row${node.id === activeId ? " active" : ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onSelect(node.id)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter") onSelect(node.id);
        }}
      >
        <button
          className={`twisty${hasChildren ? "" : " empty"}`}
          tabIndex={hasChildren ? 0 : -1}
          aria-label={isOpen ? "Collapse" : "Expand"}
          onClick={(e) => {
            e.stopPropagation();
            if (hasChildren) onToggle(node.id);
          }}
        >
          {hasChildren ? (isOpen ? "▾" : "▸") : ""}
        </button>

        <span className="page-title">{node.title || "Untitled"}</span>

        <button
          className="row-action"
          title="New child page"
          onClick={(e) => {
            e.stopPropagation();
            onAddChild(node.id);
          }}
        >
          +
        </button>
        <button
          className="row-delete"
          title="Delete page"
          onClick={(e) => {
            e.stopPropagation();
            onDelete(node.id);
          }}
        >
          ×
        </button>
      </div>

      {hasChildren &&
        isOpen &&
        node.children.map((child) => (
          <PageRow
            key={child.id}
            node={child}
            depth={depth + 1}
            activeId={activeId}
            collapsed={collapsed}
            onSelect={onSelect}
            onToggle={onToggle}
            onDelete={onDelete}
            onAddChild={onAddChild}
          />
        ))}
    </>
  );
}

/** Flatten a block's inline content to plain text, for the links panel label. */
function inlineTextOf(content: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as { type?: string; text?: string; props?: { target?: string }; content?: unknown };
    if (typeof n.text === "string") {
      parts.push(n.text);
      return;
    }
    if (n.type === "wikilink") {
      parts.push(`[[${n.props?.target ?? ""}]]`);
      return;
    }
    if (n.content) walk(n.content);
  };
  walk(content);
  return parts.join("").trim();
}
