import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  hostOf,
  linkKey,
  normalizeLinks,
  normalizeUrl,
  type BlockLink,
  type PageSummary,
} from "./model";
import { fuzzyMatch } from "./fuzzy";
import { openExternal } from "./openExternal";

/**
 * Links ride on blocks, so the control rides on the block too: a chip sits in the right
 * gutter of every block that carries links, and clicking it opens a popover anchored to
 * that block's vertical position.
 *
 * A reference is either an external URL or another page. Page references store the page
 * id, so renaming the target does not break them the way an inline [[wikilink]] would.
 *
 * The chips are a measured overlay rather than nodes inside the editor, because
 * ProseMirror rebuilds its DOM on every keystroke and would eat anything we appended.
 */

interface Anchor {
  id: string;
  top: number;
}

export default function BlockLinks({
  editor,
  hostRef,
  blockLinks,
  pages,
  currentPageId,
  onAdd,
  onRemove,
  onOpenPage,
}: {
  editor: any;
  hostRef: React.RefObject<HTMLDivElement | null>;
  blockLinks: Record<string, BlockLink[]>;
  pages: PageSummary[];
  currentPageId: string;
  onAdd: (blockId: string, link: BlockLink) => void;
  onRemove: (blockId: string, key: string) => void;
  onOpenPage: (pageId: string) => void;
}) {
  const [marks, setMarks] = useState<(Anchor & { count: number })[]>([]);
  const [hover, setHover] = useState<Anchor | null>(null);
  const [open, setOpen] = useState<Anchor | null>(null);

  /** Vertical offset of a block, relative to the editor host. */
  const anchorOf = useCallback(
    (blockId: string): Anchor | null => {
      const host = hostRef.current;
      const el = host ? blockElement(host, blockId) : null;
      if (!host || !el) return null;
      return {
        id: blockId,
        top: el.getBoundingClientRect().top - host.getBoundingClientRect().top,
      };
    },
    [hostRef],
  );

  const measure = useCallback(() => {
    const next: (Anchor & { count: number })[] = [];
    for (const [id, raw] of Object.entries(blockLinks)) {
      // Normalise on read: entries written before page refs existed have no `kind`.
      const list = normalizeLinks(raw);
      if (list.length === 0) continue;
      const anchor = anchorOf(id);
      if (anchor) next.push({ ...anchor, count: list.length });
    }
    setMarks(next);
  }, [anchorOf, blockLinks]);

  // Re-measure whenever the editor reflows: scroll, resize, typing, link changes.
  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };

    schedule();
    const host = hostRef.current;
    const scroller = (host?.closest(".main") as HTMLElement | null) ?? window;
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);

    const offChange = editor.onChange?.(schedule);
    const offSelection = editor.onSelectionChange?.(schedule);

    return () => {
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (typeof offChange === "function") offChange();
      if (typeof offSelection === "function") offSelection();
      cancelAnimationFrame(raf);
    };
  }, [editor, measure, hostRef]);

  // Which block the pointer is over, so blocks without links can offer the chip too.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const onOver = (e: MouseEvent) => {
      const hit = (e.target as HTMLElement | null)?.closest?.("[data-id]") as
        | HTMLElement
        | null;
      if (!hit) return;
      // The outer wrapper carries the same id; the inner block element is the real one.
      const inner =
        hit.getAttribute("data-node-type") === "blockOuter"
          ? (hit.querySelector('[data-id]:not([data-node-type="blockOuter"])') as HTMLElement | null)
          : hit;
      const id = inner?.dataset.id;
      if (!id) return;
      const anchor = anchorOf(id);
      if (anchor) setHover(anchor);
    };
    const onLeave = (e: MouseEvent) => {
      // Moving onto the chip is not leaving: the chip lives in the same gutter and must
      // stay put long enough to be pressed.
      const to = e.relatedTarget as Node | null;
      if (to && host.contains(to)) return;
      setHover(null);
    };

    host.addEventListener("mouseover", onOver);
    host.addEventListener("mouseleave", onLeave);
    return () => {
      host.removeEventListener("mouseover", onOver);
      host.removeEventListener("mouseleave", onLeave);
    };
  }, [anchorOf, hostRef]);

  // Pasting a bare URL while a block is focused attaches it instead of dumping the raw
  // text into the sentence. Multi-token clipboard content is left alone.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text/plain")?.trim() ?? "";
      if (!text || /\s/.test(text)) return;
      const url = normalizeUrl(text);
      if (!url) return;

      let blockId: string | null = null;
      try {
        blockId = editor.getTextCursorPosition().block.id;
      } catch {
        blockId = null;
      }
      if (!blockId) return;

      e.preventDefault();
      e.stopPropagation();
      onAdd(blockId, {
        kind: "url",
        url,
        title: hostOf(url),
        addedAt: new Date().toISOString(),
      });
      const anchor = anchorOf(blockId);
      if (anchor) setOpen(anchor);
    };

    host.addEventListener("paste", onPaste, true);
    return () => host.removeEventListener("paste", onPaste, true);
  }, [anchorOf, editor, hostRef, onAdd]);

  // Belt and braces: if hover tracking never fires (nested or re-rendered DOM), the block
  // holding the cursor still offers its chip.
  useEffect(() => {
    const off = editor.onSelectionChange?.(() => {
      try {
        const id = editor.getTextCursorPosition().block.id;
        const anchor = anchorOf(id);
        // Never override an active hover: clicking the chip blurs the editor and would
        // otherwise move the chip away from the pointer before the click lands.
        if (anchor) setHover((prev) => prev ?? anchor);
      } catch {
        // no cursor yet
      }
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, [anchorOf, editor]);

  // Opening a chip happens on mousedown, in the capture phase, before the editor can blur
  // or reflow. Everything else about the chip — hover state, click, focus — has proved
  // unreliable once the pointer leaves the text.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const chip = (e.target as HTMLElement | null)?.closest?.(".block-marker") as
        | HTMLElement
        | null;
      const id = chip?.dataset.blockId;
      if (!chip || !id) return;
      e.preventDefault();
      e.stopPropagation();
      const anchor = anchorOf(id);
      if (anchor) setOpen(anchor);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [anchorOf]);

  // The chip is a mouse affordance; the keyboard route has to work on its own.
  useEffect(() => {
    const onAddSource = () => {
      try {
        const id = editor.getTextCursorPosition().block.id;
        const anchor = anchorOf(id);
        if (anchor) setOpen(anchor);
      } catch {
        // no cursor
      }
    };
    window.addEventListener("notionish:add-source", onAddSource);
    return () => window.removeEventListener("notionish:add-source", onAddSource);
  }, [anchorOf, editor]);

  // Esc closes; a click anywhere outside the popover closes.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".link-popover, .block-marker")) return;
      setOpen(null);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [open]);

  const attached = open ? normalizeLinks(blockLinks[open.id]) : [];

  return (
    <>
      <div className="marker-layer">
        {marks.map((m) => (
          <button
            key={m.id}
            className={`block-marker${open?.id === m.id ? " open" : ""}`}
            data-block-id={m.id}
            style={{ top: m.top }}
            title={`${m.count} ${m.count === 1 ? "link" : "links"} on this block`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen({ id: m.id, top: m.top })}
          >
            {m.count}
          </button>
        ))}

        {hover && !marks.some((m) => m.id === hover.id) && (
          <button
            className={`block-marker ghost${open?.id === hover.id ? " open" : ""}`}
            data-block-id={hover.id}
            style={{ top: hover.top }}
            title="Add a link or page reference"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen(hover)}
          >
            +
          </button>
        )}
      </div>

      {open &&
        createPortal(
          <div
            className="link-popover"
            style={{
              top: Math.min(Math.max(56, windowTop(open, hostRef)), window.innerHeight - 320),
            }}
          >
            <div className="popover-head">
              <span className="popover-title">Links</span>
              <span className="popover-count">{attached.length}</span>
              <button className="popover-close" title="Close" onClick={() => setOpen(null)}>
                ×
              </button>
            </div>

            <p className="popover-block">{blockLabel(editor, open.id) || "Empty block"}</p>

            <AddField
              pages={pages.filter((p) => p.id !== currentPageId)}
              onAdd={(link) => {
                onAdd(open.id, link);
                const anchor = anchorOf(open.id);
                if (anchor) setOpen(anchor);
              }}
            />

            {attached.length === 0 ? (
              <p className="popover-hint">Paste a URL, or type a page name to reference.</p>
            ) : (
              <ul className="popover-list">
                {attached.map((link) => (
                  <li key={linkKey(link)} className="popover-item">
                    <button
                      className="popover-open"
                      title={link.kind === "page" ? "Go to page" : link.url}
                      onClick={() => {
                        if (link.kind === "page") {
                          setOpen(null);
                          onOpenPage(link.pageId);
                        } else {
                          void openExternal(link.url).catch((err) =>
                            console.error("could not open link", link.url, err),
                          );
                        }
                      }}
                    >
                      <span className="popover-name">{link.title}</span>
                      <span className="popover-host">
                        {link.kind === "page" ? "Page" : hostOf(link.url)}
                      </span>
                    </button>
                    <button
                      className="popover-remove"
                      title="Remove"
                      onClick={() => onRemove(open.id, linkKey(link))}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}


/**
 * The element that visually represents a block. BlockNote wraps blocks in an outer div that
 * shares the id, and the exact node type carrying `data-id` has changed between versions,
 * so resolve it instead of hard-coding one selector.
 */
function blockElement(host: HTMLElement, blockId: string): HTMLElement | null {
  const all = Array.from(
    host.querySelectorAll<HTMLElement>(`[data-id="${CSS.escape(blockId)}"]`),
  );
  const inner = all.filter((el) => el.getAttribute("data-node-type") !== "blockOuter");
  return (
    inner.find((el) => el.getAttribute("data-node-type") === "blockContainer") ??
    inner[inner.length - 1] ??
    all[all.length - 1] ??
    null
  );
}

/** Where the popover should sit vertically: level with its block, clamped into view. */
function windowTop(anchor: Anchor, hostRef: React.RefObject<HTMLDivElement | null>): number {
  const host = hostRef.current;
  if (!host) return 120;
  return host.getBoundingClientRect().top + anchor.top;
}

function AddField({
  pages,
  onAdd,
}: {
  pages: PageSummary[];
  onAdd: (link: BlockLink) => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");

  const url = normalizeUrl(draft);
  const query = draft.trim();

  // Suggestions only while the text is not already a URL.
  const matches =
    url || !query
      ? []
      : pages
          .map((page) => ({ page, match: fuzzyMatch(query, page.title || "Untitled") }))
          .filter(
            (row): row is { page: PageSummary; match: { score: number; indices: number[] } } =>
              Boolean(row.match),
          )
          .sort((a, b) => b.match.score - a.match.score)
          .slice(0, 5);

  const attachPage = (page: PageSummary) => {
    setDraft("");
    setError("");
    onAdd({
      kind: "page",
      pageId: page.id,
      title: page.title || "Untitled",
      addedAt: new Date().toISOString(),
    });
  };

  const submit = () => {
    if (url) {
      setDraft("");
      setError("");
      onAdd({ kind: "url", url, title: hostOf(url), addedAt: new Date().toISOString() });
      return;
    }
    if (matches.length > 0) {
      attachPage(matches[0].page);
      return;
    }
    setError(query ? "No page by that name, and it is not a URL." : "");
  };

  return (
    <>
      <div className="popover-add">
        <input
          className={`popover-input${error ? " invalid" : ""}`}
          placeholder="URL or page name…"
          value={draft}
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              setDraft("");
              setError("");
            }
          }}
        />
        <button className="popover-add-btn" disabled={!draft.trim()} onClick={submit}>
          Add
        </button>
      </div>

      {matches.length > 0 && (
        <ul className="popover-suggest">
          {matches.map(({ page }) => (
            <li key={page.id}>
              <button className="suggest-row" onClick={() => attachPage(page)}>
                <span className="suggest-name">{page.title || "Untitled"}</span>
                <span className="suggest-kind">page</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {error && <p className="popover-error">{error}</p>}
    </>
  );
}

/** Plain text of a block, for the popover header. */
function blockLabel(editor: any, id: string): string {
  const walk = (blocks: any[]): string | null => {
    for (const block of blocks) {
      if (block.id === id) return inlineText(block.content).slice(0, 90);
      const nested = walk(block.children ?? []);
      if (nested !== null) return nested;
    }
    return null;
  };
  return walk(editor.document ?? []) ?? "";
}

function inlineText(content: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== "object") return;
    const n = node as {
      type?: string;
      text?: string;
      props?: { target?: string };
      content?: unknown;
    };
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
