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
  pageTitle,
  pageTree,
  sourcesOfPage,
  toBlockNoteBlocks,
  toMarkdown,
  toPageDoc,
  withBlockLink,
  withoutBlockLink,
} from "./model";
import type { BlockLink } from "./model";
import { insertWikilink, noteSchema } from "./links";
import { confirmAction } from "./confirm";
import { EXTERNAL_URL, openExternal } from "./openExternal";
import SearchPalette from "./SearchPalette";
import BlockLinks from "./BlockLinks";
import ReferencesPanel from "./ReferencesPanel";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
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
  const addBlockLink = async (blockId: string, link: BlockLink) => {
    const base = docRef.current;
    if (!base) return;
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

  const removeBlockLink = async (blockId: string, key: string) => {
    const base = docRef.current;
    if (!base) return;
    const next = withoutBlockLink(base, blockId, key);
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
            pages={pages}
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
  pages,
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
  pages: PageSummary[];
  onOpenId: (id: string) => void;
  onCreateChild: () => void;
  onAddLink: (blockId: string, link: BlockLink) => Promise<void>;
  onRemoveLink: (blockId: string, key: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(pageTitle(doc));
  const titleRef = useRef(title);
  const [refsOpen, setRefsOpen] = useState(false);
  const sourceCount = sourcesOfPage(doc).length;

  // BlockNote throws on an empty initialContent, so an empty page starts with one
  // paragraph block. That block is what the cursor lands in on first open.
  const initialBlocks = (() => {
    const blocks = toBlockNoteBlocks(doc);
    return (blocks.length > 0
      ? blocks
      : [{ type: "paragraph", content: [] }]) as unknown as PartialBlock[];
  })();

  const editor = useCreateBlockNote({ schema: noteSchema, initialContent: initialBlocks });

  const hostRef = useRef<HTMLDivElement>(null);

  const emit = (nextTitle: string) =>
    onEdit(editor.document as unknown as BNBlock[], nextTitle);

  /** Jump from a reference in the panel to the block that cites it. */
  const focusBlock = (blockId: string) => {
    const el = hostRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(blockId)}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    try {
      editor.setTextCursorPosition(blockId, "end");
    } catch {
      // block vanished between render and click
    }
    if (el) {
      el.classList.add("flash");
      window.setTimeout(() => el.classList.remove("flash"), 1400);
    }
  };

  /**
   * Export is a plain markdown file: the page as the notes app of your choice would write
   * it, sources as footnotes. Nothing is written unless a path is chosen.
   */
  const exportMarkdown = async () => {
    const body = toMarkdown(doc);
    const name = `${pageTitle(doc).replace(/[\\/:*?"<>|]/g, "-").trim() || "Untitled"}.md`;
    if (!isTauri()) {
      const url = URL.createObjectURL(new Blob([body], { type: "text/markdown" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    const target = await save({
      defaultPath: name,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!target) return;
    try {
      await invoke("write_export", { path: target, contents: body });
    } catch (err) {
      window.alert(`Export failed: ${String(err)}`);
    }
  };

  // ⌘⇧L adds a source to the block under the cursor, ⌘⇧R toggles the panel, ⌘⇧E exports.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "l") {
        e.preventDefault();
        window.dispatchEvent(new Event("notionish:add-source"));
      } else if (key === "r") {
        e.preventDefault();
        setRefsOpen((v) => !v);
      } else if (key === "e") {
        e.preventDefault();
        void exportMarkdown();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  return (
    <div className="page-shell">
      <div className="page">
      <div className="page-bar">
        <button
          className={`bar-btn${refsOpen ? " active" : ""}`}
          title="Every source on this page, grouped (⌘⇧R)"
          onClick={() => setRefsOpen((v) => !v)}
        >
          References{sourceCount > 0 ? ` ${sourceCount}` : ""}
        </button>
        <button
          className="bar-btn"
          title="Export as Markdown (⌘⇧E)"
          onClick={() => void exportMarkdown()}
        >
          Export .md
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

        <BlockLinks
          editor={editor}
          hostRef={hostRef}
          blockLinks={doc.blockLinks ?? {}}
          pages={pages}
          currentPageId={doc.page.id}
          onAdd={(blockId, link) => void onAddLink(blockId, link)}
          onRemove={(blockId, key) => void onRemoveLink(blockId, key)}
          onOpenPage={onOpenId}
        />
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

      {refsOpen && (
        <ReferencesPanel
          doc={doc}
          onClose={() => setRefsOpen(false)}
          onFocusBlock={focusBlock}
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
