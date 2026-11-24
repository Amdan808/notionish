import type { BlockId, PageDoc } from "./model";
import { blocksInOrder, describeSource, inlineToMarkdown, sourcesOfPage } from "./model";

/**
 * The page's sources, grouped by target. The same URL cited by four blocks is one entry
 * listing four blocks, which is the view you want when checking a claim across a draft.
 */
export default function ReferencesPanel({
  doc,
  onClose,
  onFocusBlock,
}: {
  doc: PageDoc;
  onClose: () => void;
  onFocusBlock: (id: BlockId) => void;
}) {
  const groups = sourcesOfPage(doc);
  const snippets = new Map(
    blocksInOrder(doc).map(({ block }) => [block.id, inlineToMarkdown(block.content).trim()]),
  );

  return (
    <aside className="refs-panel">
      <header className="refs-head">
        <span className="refs-title">References</span>
        <span className="refs-count">{groups.length}</span>
        <button className="popover-close" title="Close" onClick={onClose}>
          ×
        </button>
      </header>

      {groups.length === 0 ? (
        <p className="refs-empty">
          No sources on this page yet. Put the cursor in a block and press <kbd>⌘⇧L</kbd>.
        </p>
      ) : (
        <ul className="refs-list">
          {groups.map((group) => (
            <li key={group.key} className="refs-source">
              <div className="refs-source-head">
                <span className={`refs-kind ${group.link.kind}`}>
                  {group.link.kind === "url" ? "URL" : "PAGE"}
                </span>
                <span className="refs-name" title={describeSource(group.link)}>
                  {group.link.title || "Untitled"}
                </span>
              </div>
              <span className="refs-target">{describeSource(group.link)}</span>
              <ul className="refs-blocks">
                {group.blockIds.map((blockId) => (
                  <li key={blockId}>
                    <button
                      className="refs-block"
                      title="Show this block"
                      onClick={() => onFocusBlock(blockId)}
                    >
                      {snippets.get(blockId) || "Empty block"}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
