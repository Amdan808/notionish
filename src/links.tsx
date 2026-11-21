/**
 * Wikilinks — the Obsidian half of the hybrid.
 *
 * Two ways to make one survive:
 *   1. typed as plain text `[[Page title]]`, which the Rust scanner in store.rs picks up
 *   2. inserted as a chip through the `[[` menu, stored as inline content
 *      `{ type: "wikilink", props: { target } }`
 *
 * Both end up in the page's derived `links` list, so backlinks work either way. Nothing
 * about the stored tree changes: a chip is just another inline node in a block's content.
 */

import { BlockNoteSchema, defaultInlineContentSpecs } from "@blocknote/core";
import { createReactInlineContentSpec } from "@blocknote/react";

/** Set by App so a chip can navigate without threading callbacks through the schema. */
let openPageHandler: (title: string) => void = () => {};

export function setOpenPageHandler(fn: (title: string) => void) {
  openPageHandler = fn;
}

export const WikilinkInline = createReactInlineContentSpec(
  {
    type: "wikilink" as const,
    propSchema: {
      target: { default: "" },
    },
    content: "none",
  },
  {
    render: ({ inlineContent }) => {
      const target = String(inlineContent.props.target ?? "");
      return (
        <span
          className="wikilink"
          role="link"
          tabIndex={0}
          title={target ? `Go to "${target}"` : "Empty link"}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (target) openPageHandler(target);
          }}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === " ") && target) {
              e.preventDefault();
              openPageHandler(target);
            }
          }}
        >
          {target ? `[[${target}]]` : "[[]]"}
        </span>
      );
    },
    parse: (el) => {
      const fromAttr = el.getAttribute("data-wikilink-target");
      if (fromAttr) return { target: fromAttr };
      const m = /^\[\[([^[\]\n]+)\]\]$/.exec(el.textContent ?? "");
      return m ? { target: m[1] } : undefined;
    },
    toExternalHTML: ({ inlineContent }) => {
      const target = String(inlineContent.props.target ?? "");
      return <span data-wikilink-target={target}>{`[[${target}]]`}</span>;
    },
  },
);

/** Schema: BlockNote's defaults plus the wikilink chip. */
export const noteSchema = BlockNoteSchema.create({
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    wikilink: WikilinkInline,
  },
});

/** The editor type for our schema, so call sites stay typed without spelling generics. */
export type NoteEditor = typeof noteSchema.BlockNoteEditor;

/** Insert a chip at the cursor. */
export function insertWikilink(editor: NoteEditor, target: string) {
  editor.insertInlineContent([{ type: "wikilink", props: { target } }, " "]);
}
