# Notion, torn down

Research notes for building a Notion/Obsidian hybrid: Tauri desktop app, local-first
files on disk, first milestone = blocks and a block editor done well.

Written 2026-11-20. Sources at the bottom. Anything marked **[unverified]** I could not
confirm in Notion's own docs and should be treated as a report, not a fact.

---

## 1. The model in one paragraph

Notion is one record type repeated billions of times. A paragraph, a to-do, an image, a
page, even a database row are all *blocks*. A block is a UUID, a type, a bag of
properties, an ordered array of child ids, and a pointer to its parent. Everything else
— pages, databases, views, permissions — is built by giving blocks particular types and
following those two pointers. There is no separate "document" object.

That is the whole trick, and it is worth stealing.

---

## 2. The block

Five attributes, straight from Notion's own engineering post:

| Attribute | What it is |
|---|---|
| `id` | Random UUID v4. A page's id is the tail of its URL. Stable for the life of the record — moving a block changes its parent and the parent's content array, never its id. |
| `type` | How it renders and how its properties are read: `paragraph`, `heading_2`, `to_do`, `toggle`, `page`, … |
| `properties` | A map. The universal one is `title` (the text). A database row adds the properties its schema defines. |
| `content` | Ordered array of child block ids. The "downward pointer" — this is what gives order. |
| `parent` | The block above it. The "upward pointer". |

The post is explicit that `parent` exists **only for permissions**. It also explains why
permissions can't ride on `content`: a block can be referenced from more than one content
array (synced blocks), which would make inheritance ambiguous, and walking down the tree
to find ancestors is slow, especially on the client.

### The render tree

`content` arrays form a "render tree". Each block type decides how its children draw:

- list blocks draw children indented
- a toggle draws them only when expanded
- a **page** draws them on a new page instead of inline

Indentation is therefore *structural, not presentational*. Tab moves the selected block
into the content array of the previous sibling — and only if that sibling is a list-ish
block. Nothing happens when the previous block isn't one. This is the single most
Notion-feeling behaviour in the editor and it falls straight out of the model.

---

## 3. Type is a lens, not a conversion

The best idea in the whole system:

> Changing the type of a block doesn't change the block's properties or content — it
> only changes the type attribute.

Consequence: turn a checked to-do into a heading, then back, and it is still checked. The
`checked` property was never deleted, just not read by the heading renderer. Same for
colors, callout icons, and anything else a type ignores.

Two things this buys:

1. `Turn into` is lossless and cheap — no data migration on type change.
2. Property storage is decoupled from rendering, so renderers can change without touching
   user data.

**Our copy of this rule:** never strip unknown properties on read, never on write. A block
is a superset of what its current type uses.

---

## 4. Rich text

Block text is not a string. It is an array of runs:

```json
{
  "type": "text",
  "text": { "content": "Order brake pads", "link": null },
  "annotations": {
    "bold": false, "italic": false, "strikethrough": false,
    "underline": false, "code": false, "color": "default"
  },
  "plain_text": "Order brake pads",
  "href": null
}
```

- `type` is `text`, `mention` or `equation`.
- `mention` covers `user`, `page`, `database`, `date`, `link_preview`, `template_mention`
  (`today` / `now` / `me`). A page mention stores the id and resolves `plain_text` at read
  time, showing "Untitled" when the reader can't see the page.
- `equation` holds a LaTeX string.
- Colors are a 20-ish enum of `color` and `color_background` pairs.
- **API limit: 2,000 characters per run.** Notion splits long text into runs. Our own store
  can ignore this, but if we ever import/export through their API we must honour it.

Two derived fields are computed, not stored: `plain_text` (concatenation without
annotations) and `href`. Cheap to compute, worth implementing the same way — it keeps the
on-disk file the source of truth.

---

## 5. Pages, rows, databases, views

**Pages are blocks** of type `page`. Outside a database their only property is `title`;
they also carry `icon`, `cover`, `parent`, `url`, `in_trash`. Their body is their block
children.

**A database row is a page.** Not "like a page" — it *is* one, with property values *and* a
block body. That is why a table row can hold a full write-up and why the same tree serves
documents and records.

**Databases vs data sources.** API version `2025-09-03` split what used to be one object:

- a **database** is the container: title, icon, cover, parent, inline-or-not. It lists
  `data_sources`.
- a **data source** holds the schema (`properties`) and the rows. A row's parent is a
  `data_source_id`.

The upgrade guide is blunt that this is not backward-compatible, and the two id spaces are
"not interchangeable". For us this is a warning about our own model: if we ever add
multiple schemas per database, do it before there's data.

The internal (undocumented) names are still the old ones: `collection` for a database,
`collection_view` for an inline database block.

**Property types:** `title` (exactly one, cannot be removed), `rich_text`, `number`,
`checkbox`, `date` (single, time, or range), `url`, `email`, `phone_number`, `place`,
`select`, `multi_select`, `status` (fixed groups: To-do / In progress / Complete),
`relation`, `people`, `files`, plus derived read-only types: `formula`, `rollup`,
`created_time`, `created_by`, `last_edited_time`, `last_edited_by`, `unique_id`.

**Views are records too.** A table, board, list, calendar, timeline or gallery is its own
object carrying the filter, sorts, grouping and visible properties for one data source.
Two views over the same rows = two view records, one data source. A *linked view* is just a
view placed elsewhere in the tree; it does not copy rows.

`/v1/views` shipped around March 2026 **[unverified — reported, check the changelog]**. Some
reference pages still claim views can't be managed through the API, so the docs contradict
each other there.

---

## 6. Storage and the source of truth

**Server:** Postgres, sharded by workspace into 480 logical shards. Every block belongs to
exactly one workspace, so most queries never cross a shard. Internal names differ from the
public API: `block`, `space`, `collection`, `collection_view`, `discussion`, `comment`.

**Client:** two pieces, and these are the interesting ones for us.

- **RecordCache** — an LRU cache of records on SQLite (native) or IndexedDB (web). It is a
  *cache*: miss it and you refetch.
- **TransactionQueue** — durable queue of edits the server hasn't yet accepted. This is what
  makes the UI feel instant and is the thing that must survive a crash.

Offline mode (Dec 2025) turned the best-effort cache into a guarantee via an `offline_page`
table plus an `offline_action` table recording *why* each page is kept offline (`toggled`,
`favorite`, recent visit, inherited from a parent); a page leaves the set only when its last
reason goes. Their stated preference: rather not open a page than open one with blocks
missing.

**Source of truth is the server.** The client is optimistic and rolls back on rejection.
We invert this — our disk is the source of truth — which is the single biggest structural
difference and the reason several mechanisms below are unnecessary for us.

---

## 7. The write path

One UI action becomes one or more **operations** (each creates or updates a single record).
Related operations are batched into a **transaction** that commits or fails as a whole.

Pressing Enter in a to-do list = exactly two operations in one transaction:

1. create a `to_do` block with a fresh UUID, empty title, `checked: false`
2. insert that id into the parent's `content` array

Then:

1. client applies the transaction locally and re-renders within milliseconds
2. transaction is written durably to TransactionQueue
3. posted as JSON to `/saveTransactions`
4. server loads every block and parent involved → the "before" picture
5. duplicates it, applies the operations → the "after" picture
6. validates permissions and coherency against both
7. commits, returns success
8. background: version-history snapshot, search indexing, notify MessageStore

The before/after duplication is a nice detail: validation runs on a diff, not on a mutated
object, so a failure leaves nothing half-applied.

**Real time:** each client holds a WebSocket to MessageStore and subscribes to the records
it renders. After a commit, MessageStore pushes *which* records changed. Clients compare
versions, and only the stale ones call `syncRecordValues` to fetch data. Notices carry ids,
not content — that's why the payload stays small.

---

## 8. The read path

`loadPageChunk` descends from a starting block down the content tree and returns the blocks
plus any dependent records needed to render them. Reads try memory → RecordCache → the API.
It is recursive and can hit the database many times in the worst case, which is why there
are several layers of caching in front of it.

Two practical notes for anyone copying the shape:

- a chunk is capped at roughly **100 blocks** regardless of the limit you ask for, so
  clients page with `cursor.stack` and `chunkNumber` until the stack empties **[unverified —
  observed by third-party clients]**
- the response is a `recordMap`: `{ block, collection, collection_view, discussion,
  comment, notion_user, ... }`, i.e. normalized, not nested. A page is reconstructed by
  following ids.

Normalized-with-ids is the right shape for us too: it makes re-fetching one block cheap and
makes "which records changed" trivially expressible.

---

## 9. Concurrency, history, trash

- **Until 2025:** last-write-wins per block record. Two people editing *different* blocks
  was fine; two editing the *same* block could lose text.
- **Since July 2025** (post published Sept 2026): text is a CRDT based on RGA. Every
  character insert has a stable id (session id + Lamport clock), inserts name their origin,
  deletions leave tombstones (offline ops may still point at them), and runs from one session
  share an id and a length. Because Enter splits a block and Backspace merges two, a block's
  text is a "text slice tree" of slices belonging to a "text instance" that survives splits
  and moves. Formatting uses Peritext-style marks with start/end anchors, so bold grows when
  you type at its edge but a link doesn't.
- Structure and properties are still LWW per record as far as anything published says.
- **History:** snapshots every 10 minutes while editing, then 2 minutes after the last edit;
  retention 7 / 30 / 90 days / unlimited by plan. Restoring a database restores rows and
  properties but **not** the text inside those rows. Trash keeps pages 30 days. Undo is per
  client.

**Do not build the CRDT.** It exists because many clients edit the same text offline
through a server. Our disk is one writer at one time; a file lock plus a monotonic revision
covers the real cases. Yjs is already the default answer if sync ever appears — BlockNote
ships Yjs support — and that's the moment to revisit, not now.

---

## 10. The undocumented internal API

Notion's web client talks to `/api/v3/*`, and it is not obfuscated. Everything below comes
from third parties who logged their own traffic — treat as observed behaviour, not contract,
and expect it to change without notice.

| Endpoint | Role |
|---|---|
| `POST /api/v3/loadPageChunk` | read a page tree → `{ cursor, recordMap }` |
| `POST /api/v3/getRecordValues` | fetch specific records by id |
| `POST /api/v3/syncRecordValuesMain` | fetch records newer than a known version |
| `POST /api/v3/saveTransactions` (also seen as `saveTransactionsFanout`) | write: array of operations, atomic |

Useful for us only as a **reference implementation of the shapes** — one more confirmation
that the block record really is that thin. I would not build anything on these endpoints.
The public API plus `/v1/pages/{id}/markdown` (Feb 2026) is the sanctioned read path if we
ever want an importer.

---

## 11. What transfers to a local-first Tauri app, and what doesn't

| Notion mechanism | Keep? | Why |
|---|---|---|
| Block record (id, type, props, content, parent) | **Yes** | The whole point. Cheap, normalized, composable. |
| Type as a lossless lens | **Yes** | One rule, buys turn-into, undo of turn-into, future block types. |
| Structural indentation / render tree | **Yes** | It's the feel of the editor. |
| Rows are pages | **Yes** | Makes the database half a natural extension instead of a bolted-on module. |
| Views as records | **Yes, later** | Lets table and board be the same data, different config. |
| Normalized store + id-following | **Yes** | Makes incremental writes and change notifications trivial. |
| Operations → transaction | **Yes**, lighter | Keep atomic multi-record writes: Enter = create block + splice id into parent. |
| TransactionQueue durability | **Yes**, repurposed | On disk it becomes a write-ahead journal so a crash mid-save can't corrupt a page. |
| RecordCache LRU | **Partly** | We need an in-memory index; we don't need an evictable cache over a local file. |
| Server as source of truth | **No** | Disk is truth. No optimistic rollback, no permission walk. |
| Parent pointer for permissions | **No** | Single user, no sharing. Keep `parent` anyway for tree walks; it's cheap and useful for "where did this live". |
| CRDT text | **Not yet** | No concurrent writers. Revisit with sync. |
| Synced blocks | **Not yet** | The one case where a block sits in two content arrays. If we add it, `parent` must stay single. |
| 480 shards, MessageStore, webhooks | **No** | Infrastructure for a problem we don't have. |

---

## 12. Proposed model for us

### The record

```ts
type BlockId = string;            // uuid v7 — sortable, so creation order is free

interface Block {
  id: BlockId;
  type: string;                   // "paragraph" | "heading_1" | "to_do" | "page" | ...
  props: Record<string, unknown>; // superset: never pruned when the type changes
  content: BlockId[];             // ordered children — the downward pointer
  parent: BlockId | null;         // null at workspace root
  createdAt: string;
  updatedAt: string;
}
```

`props.title` holds the rich text runs. Everything else is type-specific (`checked` on
`to_do`, `language` on `code`, `icon`/`color` on `callout`).

Keep a flat `Map<BlockId, Block>` in memory and write pages as a unit to disk. That gives
Notion's normalization where it matters (identity, references, incremental updates) without
a server.

### Page body = a subtree, addressed by page id

A page is a block. Its body is `page.content`, followed recursively. Nothing else needed.

### Files on disk — the decision that's still open

Two viable layouts:

**A. JSON per page (Notion-shaped).**
```
workspace.json                 # { version, pages: [{id, title, parent, order}] }
pages/<pageId>.json            # { block: <page block>, blocks: { <id>: <block> } }
assets/<hash>.<ext>
```
Lossless for everything in the model, including properties a current type doesn't read,
column layout, callout icons, per-block colors. Trivially diffable, one file per page so git
history is readable. Downside: not readable in Obsidian, and not greppable as prose.

**B. Markdown canonical + sidecar.**
```
pages/<slug>.md                # body as markdown, frontmatter for title/icon/props
pages/<slug>.blocks.json       # ids, props-not-expressible-in-md, nesting
```
Opens in Obsidian and every other tool, greppable, future-proof against this project dying.
Downside: markdown cannot express column layout, synced blocks, true nesting for non-list
blocks, or properties an inactive type is currently ignoring. Every export/import round trip
risks dropping something, which quietly violates the type-as-lens rule from §3.

My recommendation is **A for the store, with B as an export command**. The Obsidian half of
the hybrid is then a *compatibility target* (wikilinks, backlinks, plain files) rather than
the storage format. If B is the actual goal, the type-as-lens rule has to be weakened, and
that should be a deliberate choice, not a side effect.

### Editor core — also open

- **BlockNote** — React, block-based by default, ships the sidebar with drag handle, the
  slash menu and the formatting toolbar. `@blocknote/core` is **MPL-2.0** (verified in its
  package.json); the `xl-*` packages are GPL-3.0 or commercial. Its block shape
  (`id`/`type`/`props`/`content`/`children`) is a near-copy of Notion's, which is a real
  argument. Costs: it owns the ProseMirror schema, and its markdown serialization is a
  converter, so fidelity depends on the block types you define.
- **Tiptap** — MIT, headless, ~123 kB gzip vs BlockNote's ~386 kB. You build the slash menu,
  drag handle and toolbar yourself (days to weeks), but the schema maps to our record types
  exactly, and there's a 100+ extension ecosystem for when we add databases.

Recommendation: **BlockNote for milestone 1**, to get the Notion feel on screen fast, and
accept the schema. Revisit only if the block model needs to diverge from ProseMirror's.

### Explicitly out of scope for milestone 1

Databases, relations, views, formulas, rollups, sync, collaboration, permissions, comments,
synced blocks, version history, AI. Also: no Pomodoro, no sounds, no gamification.

### Prior art worth reading before writing code

- **AppFlowy** (Rust + Flutter), **AFFiNE**, **Anytype** — local-first Notion-likes, all with
  published data models.
- **BlockNote** itself — its source *is* the block-editor reference.
- **Novel** — small Notion-style editor, good for reading one end-to-end implementation.
- tldraw (already checked out at `~/code/tldraw-main`) — different model (canvas, not blocks),
  but a good example of a local-first sync architecture and of a very disciplined shape API.

---

## 13. Sources

- Notion engineering, "The data model behind Notion's flexibility" (2021-05-18) —
  https://www.notion.com/blog/data-model-behind-notion
- Notion API, Block object — https://developers.notion.com/reference/block
- Notion API, Rich text — https://developers.notion.com/reference/rich-text
- Notion API, Page object — https://developers.notion.com/reference/page
- Notion API, Working with databases (database / data source split) —
  https://developers.notion.com/guides/data-apis/working-with-databases
- Notion API, request limits — https://developers.notion.com/reference/request-limits
- Notion engineering, "How we made Notion available offline" (2025-12-11) —
  https://www.notion.com/blog/how-we-made-notion-available-offline
- Notion engineering, "How Notion handles concurrent editing with CRDTs" (2026-09-18) —
  https://www.notion.com/blog/how-notion-handles-concurrent-editing-with-crdts
- Notion engineering, "Herding elephants: sharding Postgres at Notion" —
  https://www.notion.com/blog/sharding-postgres-at-notion
- Third-party internal-API observations:
  https://blog.kowalczyk.info/article/88aee8f43620471aa9dbcad28368174c/how-i-reverse-engineered-notion-api.html,
  https://github.com/cofun-labs/cofun/issues/64, https://github.com/kjk/notionapi
- Secondary synthesis read against the above: https://github.com/brancusi/fictty (data-model
  research notes)
- BlockNote licence and block model — https://github.com/TypeCellOS/BlockNote
  (`packages/core/package.json` declares MPL-2.0)
- Editor comparison figures — https://www.editorstack.cc/compare/tiptap-vs-blocknote
