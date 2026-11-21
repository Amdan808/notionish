import { useCallback, useEffect, useRef, useState } from "react";
import type { PartialBlock } from "@blocknote/core";
import { BlockNoteView } from "@blocknote/mantine";
import { SuggestionMenuController, useCreateBlockNote } from "@blocknote/react";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";

import type { BNBlock, PageDoc, PageSummary } from "./model";
import { backlinksFor, pageTitle, toBlockNoteBlocks, toPageDoc } from "./model";
import { insertWikilink, noteSchema, setOpenPageHandler } from "./links";
import { confirmAction } from "./confirm";
import SearchPalette from "./SearchPalette";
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

  const createPage = async () => {
    const created = await store.createPage("Untitled");
    await refresh();
    setDoc(created);
    docRef.current = created;
    setActiveId(created.page.id);
  };

  const deletePage = async (id: string) => {
    const target = pages.find((p) => p.id === id);
    if (!target) return;
    const ok = await confirmAction(
      `Move "${target.title || "Untitled"}" to the workspace trash? You can restore the file by hand.`,
      { title: "Delete page", okLabel: "Move to trash", cancelLabel: "Cancel" },
    );
    if (!ok) return;
    await store.deletePage(id);
    const rows = await refresh();
    if (activeId === id) {
      if (rows.length > 0) setActiveId(rows[0].id);
      else {
        const created = await store.createPage("Untitled");
        await refresh();
        setDoc(created);
        docRef.current = created;
        setActiveId(created.page.id);
      }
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

  // Chips render inside BlockNote's React tree, so they reach us through a module hook.
  useEffect(() => {
    setOpenPageHandler((title) => {
      void openByTitle(title);
    });
  }, [openByTitle]);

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
          <button className="icon-btn" title="New page" onClick={createPage}>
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
          {pages.map((p) => (
            <div
              key={p.id}
              className={`page-row${p.id === activeId ? " active" : ""}`}
              onClick={() => setActiveId(p.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === "Enter" && setActiveId(p.id)}
            >
              <span className="page-title">{p.title || "Untitled"}</span>
              <button
                className="row-delete"
                title="Delete page"
                onClick={(e) => {
                  e.stopPropagation();
                  void deletePage(p.id);
                }}
              >
                ×
              </button>
            </div>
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
            onOpenPage={(t) => void openByTitle(t)}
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
  onOpenPage,
}: {
  doc: PageDoc;
  onEdit: (blocks: BNBlock[], title: string) => void;
  pageTitles: string[];
  backlinks: PageSummary[];
  onOpenPage: (title: string) => void;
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

  const emit = (nextTitle: string) =>
    onEdit(editor.document as unknown as BNBlock[], nextTitle);

  return (
    <div className="page">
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
      <BlockNoteView editor={editor} theme="light" onChange={() => emit(titleRef.current)}>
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

      <footer className="backlinks">
        {backlinks.length > 0 ? (
          <>
            <span className="backlinks-label">
              Linked from {backlinks.length} {backlinks.length === 1 ? "page" : "pages"}
            </span>
            <ul>
              {backlinks.map((b) => (
                <li key={b.id}>
                  <button className="backlink" onClick={() => onOpenPage(b.title)}>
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
  );
}
