import { useEffect, useMemo, useRef, useState } from "react";
import type { PageSummary } from "./model";
import { fuzzyMatch, highlight } from "./fuzzy";

/** ⌘O: fuzzy title-only switcher. Works off the sidebar's page list, so no IO per keypress. */
export default function QuickSwitcher({
  pages,
  onPick,
  onClose,
}: {
  pages: PageSummary[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const results = useMemo(() => {
    const rows = pages.map((p) => {
      const title = p.title || "Untitled";
      const match = fuzzyMatch(query, title);
      return match ? { page: p, title, ...match } : null;
    });

    return rows
      .filter((r): r is { page: PageSummary; title: string; score: number; indices: number[] } =>
        Boolean(r),
      )
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  }, [pages, query]);

  const pick = (id: string | undefined) => {
    if (!id) return;
    onPick(id);
    onClose();
  };

  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-label="Quick switch"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette-input"
          placeholder="Go to page…"
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(results.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(results[active]?.page.id);
            }
          }}
        />

        <div className="palette-results">
          {results.map((row, i) => (
            <button
              key={row.page.id}
              className={`palette-row single${i === active ? " active" : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(row.page.id)}
            >
              <span className="palette-title">
                {highlight(row.title, row.indices).map((part, k) =>
                  part.hit ? <mark key={k}>{part.text}</mark> : <span key={k}>{part.text}</span>,
                )}
              </span>
            </button>
          ))}

          {results.length === 0 && (
            <div className="palette-empty">
              {pages.length === 0 ? "No pages yet." : `No title matches “${query.trim()}”.`}
            </div>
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
