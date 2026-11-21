import { useEffect, useRef, useState } from "react";
import type { SearchHit } from "./model";
import { store } from "./store";

/** Cmd+K palette: searches page titles and body text, keyboard-first. */
export default function SearchPalette({
  onPick,
  onClose,
}: {
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Debounced: the Rust side re-reads the page directory on each query, which is fine at
  // this size but not per keystroke.
  useEffect(() => {
    const handle = window.setTimeout(async () => {
      if (!query.trim()) {
        setHits([]);
        setActive(0);
        return;
      }
      setBusy(true);
      try {
        const rows = await store.searchPages(query, 20);
        setHits(rows);
        setActive(0);
      } catch (err) {
        console.error("search failed", err);
        setHits([]);
      } finally {
        setBusy(false);
      }
    }, 120);
    return () => window.clearTimeout(handle);
  }, [query]);

  const pick = (hit: SearchHit | undefined) => {
    if (!hit) return;
    onPick(hit.id);
    onClose();
  };

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-label="Search pages"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette-input"
          placeholder="Search pages…"
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(hits.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(hits[active]);
            }
          }}
        />

        <div className="palette-results">
          {hits.map((hit, i) => (
            <button
              key={hit.id}
              className={`palette-row${i === active ? " active" : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(hit)}
            >
              <span className="palette-title">{hit.title || "Untitled"}</span>
              {hit.hit ? (
                <span className="palette-snippet">
                  {hit.pre}
                  <mark>{hit.hit}</mark>
                  {hit.post}
                </span>
              ) : (
                <span className="palette-snippet muted">{hit.post}</span>
              )}
            </button>
          ))}

          {query.trim() !== "" && hits.length === 0 && (
            <div className="palette-empty">
              {busy ? "Searching…" : `No page contains “${query.trim()}”.`}
            </div>
          )}
          {query.trim() === "" && (
            <div className="palette-empty">Type to search titles and page text.</div>
          )}
        </div>

        <div className="palette-foot">
          <span>↑↓ to move</span>
          <span>↵ to open</span>
          <span>esc to close</span>
        </div>
      </div>
    </div>
  );
}
