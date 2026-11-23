import { useState } from "react";
import { hostOf, normalizeUrl, type BlockLink } from "./model";
import { openExternal } from "./openExternal";

/**
 * References attached to one block. Lives beside the page rather than in the prose, so a
 * task can carry three links without the sentence becoming a list of URLs.
 */
export default function LinksPanel({
  blockId,
  label,
  links,
  onAdd,
  onRemove,
  onClose,
}: {
  blockId: string | null;
  label: string;
  links: BlockLink[];
  onAdd: (url: string) => void;
  onRemove: (url: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");

  const submit = () => {
    const url = normalizeUrl(draft);
    if (!url) {
      setError(draft.trim() ? "That does not look like a URL." : "");
      return;
    }
    setError("");
    setDraft("");
    onAdd(url);
  };

  return (
    <aside className="links-panel" aria-label="Links for this block">
      <div className="links-head">
        <span className="links-title">Links</span>
        {links.length > 0 && <span className="links-count">{links.length}</span>}
        <button className="links-close" title="Hide panel" onClick={onClose}>
          ×
        </button>
      </div>

      {!blockId ? (
        <p className="links-hint">Click into a block to attach links to it.</p>
      ) : (
        <>
          <p className="links-block" title={label}>
            {label || "Empty block"}
          </p>

          <div className="links-add">
            <input
              className={`links-input${error ? " invalid" : ""}`}
              placeholder="Paste a URL…"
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
            <button className="links-add-btn" disabled={!draft.trim()} onClick={submit}>
              Add
            </button>
          </div>
          {error && <p className="links-error">{error}</p>}

          {links.length === 0 ? (
            <p className="links-hint">No links on this block yet.</p>
          ) : (
            <ul className="links-list">
              {links.map((link) => (
                <li key={link.url} className="links-item">
                  <button
                    className="links-open"
                    title={link.url}
                    onClick={() =>
                      void openExternal(link.url).catch((err) =>
                        console.error("could not open link", link.url, err),
                      )
                    }
                  >
                    <span className="links-name">{link.title || hostOf(link.url)}</span>
                    <span className="links-host">{hostOf(link.url)}</span>
                  </button>
                  <button
                    className="links-remove"
                    title="Remove link"
                    onClick={() => onRemove(link.url)}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  );
}
