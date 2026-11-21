# notionish — PLAN

Living document, updated in place. Tauri + React + BlockNote, local-first JSON files on disk.

**Started:** 2026-11-20
**Directory:** `~/code/notionish` (placeholder slug)
**Research:** `docs/TEARDOWN.md` — Notion's internal data model, what we copy and what we don't.

---

## Decisions taken

| Decision | Choice | Why |
|---|---|---|
| Storage | One JSON file per page under the app data dir | Lossless: keeps props a type doesn't read, column layout, callout icons. Markdown export comes later as a command, not as the store. |
| Editor | BlockNote (`@blocknote/core` MPL-2.0) | Ships slash menu, drag handle, nesting, turn-into. Its block shape is close to Notion's. |
| Concurrency | None. One writer, atomic file writes | The disk is the source of truth. No CRDT until sync exists. |
| Page identity | UUID v4 in the file, filename = id | Stable across renames; title is data, not the filename. |
| Delete | Move to `.trash/` in the workspace | Recoverable by hand. No permanent delete yet. |
| Sidebar order | Creation time | Editing must never reshuffle the list. |

## Model invariants (tested)

`npm test` → `src/model.roundtrip.test.ts`

1. Every block appears once in the page's block map, plus the page block itself.
2. `children` order is preserved at every depth.
3. `parent` pointers mirror the downward pointers exactly.
4. Type-specific props survive (`checked` on a to-do, etc.).
5. Inline rich text survives untouched.
6. A full JSON round trip restores the identical tree.
7. **Type is a lens**: changing a block's type keeps props the new type does not read.

## Status

**Working now**
- Tauri shell, dev + build, TypeScript and `cargo check` clean
- Page list, create, delete (to trash), reveal-in-Finder
- BlockNote editor with slash menu, drag handle, nesting, turn-into, undo
- Autosave (400 ms debounce) writing one atomic JSON file per page
- ErrorBoundary so a UI crash shows the error instead of a white window
- **Wikilinks**: `[[` opens a page picker that inserts a chip; plain `[[Title]]` typed
  into text is also recognised
- **Backlinks**: every page lists the pages linking to it, resolved by title
- Link index computed in Rust on every listing (`links` on each PageSummary), so the
  graph costs no extra file reads
- **Nested pages**: sidebar renders the parent tree with collapse/expand. Hover `+` on a
  row or `/Child page` in the editor creates a child. Breadcrumbs above the title.
  Deleting a page reparents its children to its own parent first
- **Search**: ⌘K palette over page titles and body text, with highlighted snippets.
  Text extraction and ranking happen in Rust; the browser fallback mirrors it in TS
  (`pageText`, `searchDoc`) and is covered by `npm test`
- **Quick switcher**: ⌘O fuzzy title jump. Subsequence match off the in-memory page list,
  no IO per keystroke. Complementary to ⌘K: fuzzy/titles vs literal/full text

**Not started**
- Nested pages / page tree
- Markdown export
- Trash UI (files are in `.trash/`, nothing lists them)
- Databases, views, relations — deliberately out of scope for now

## How to run

```bash
cd ~/code/notionish
npm run tauri dev     # real app, real files
npm run dev           # browser only, localStorage fallback
npm test              # model invariants
```

Workspace path: `~/Library/Application Support/com.notionish.app/workspace/pages/*.json`

## Known constraints

- **`window.confirm` / `alert` do not work in Tauri's WebView** — wry does not implement JS
  dialogs, so they return undefined and any `if (!confirm(...))` guard silently cancels.
  Use `@tauri-apps/plugin-dialog`'s `confirm()` (see `src/confirm.ts`), with `dialog:default`
  in `capabilities/default.json`.
- BlockNote throws on an empty `initialContent`; empty pages seed one paragraph.
- BlockNote needs a non-empty viewport meta tag; `interactive-widget=resizes-content` is set.
- First-boot page creation is guarded against React StrictMode's double invoke.
- Delete has no UI to restore from trash yet — the file is in the workspace `.trash/`.
