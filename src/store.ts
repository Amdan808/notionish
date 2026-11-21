/**
 * Page store. One JSON file per page on disk, written through the Rust side.
 *
 * Every write goes through a temp file + fsync + rename in Rust, so a crash mid-save leaves
 * the previous version intact. There is one writer (us), so no CRDT and no merge: the disk
 * is the source of truth.
 *
 * When the app runs in a plain browser (`npm run dev` without Tauri) we fall back to
 * localStorage so the editor is still usable. Same interface, so the UI does not care.
 */

import type { PageDoc, PageSummary, SearchHit } from "./model";
import { emptyPage, pageTitle, searchDoc, summarize } from "./model";

export interface PageStore {
  workspacePath(): Promise<string>;
  listPages(): Promise<PageSummary[]>;
  loadPage(id: string): Promise<PageDoc | null>;
  savePage(doc: PageDoc): Promise<void>;
  createPage(title: string, parentId?: string | null): Promise<PageDoc>;
  deletePage(id: string): Promise<void>;
  revealWorkspace(): Promise<void>;
  searchPages(query: string, limit?: number): Promise<SearchHit[]>;
}

export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// ---------------------------------------------------------------------------
// Tauri
// ---------------------------------------------------------------------------

class TauriStore implements PageStore {
  private async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, args);
  }

  workspacePath = () => this.invoke<string>("workspace_path");
  listPages = () => this.invoke<PageSummary[]>("list_pages");
  loadPage = (id: string) => this.invoke<PageDoc | null>("load_page", { id });
  savePage = (doc: PageDoc) => this.invoke<void>("save_page", { doc });
  deletePage = (id: string) => this.invoke<void>("delete_page", { id });
  revealWorkspace = () => this.invoke<void>("reveal_workspace");
  searchPages = (query: string, limit = 20) =>
    this.invoke<SearchHit[]>("search_pages", { query, limit });

  async createPage(title: string, parentId: string | null = null): Promise<PageDoc> {
    const doc = emptyPage(title, parentId);
    await this.savePage(doc);
    return doc;
  }
}

// ---------------------------------------------------------------------------
// Browser fallback
// ---------------------------------------------------------------------------

const LS_INDEX = "notionish.index";
const LS_PAGE = (id: string) => `notionish.page.${id}`;

class LocalStore implements PageStore {
  private readIndex(): PageSummary[] {
    try {
      return JSON.parse(localStorage.getItem(LS_INDEX) ?? "[]") as PageSummary[];
    } catch {
      return [];
    }
  }

  private writeIndex(rows: PageSummary[]) {
    localStorage.setItem(LS_INDEX, JSON.stringify(rows));
  }

  async workspacePath() {
    return "localStorage (browser fallback — run `npm run tauri dev` for real files)";
  }

  async listPages() {
    return this.readIndex().sort((a, b) => a.order - b.order);
  }

  async loadPage(id: string) {
    const raw = localStorage.getItem(LS_PAGE(id));
    return raw ? (JSON.parse(raw) as PageDoc) : null;
  }

  async savePage(doc: PageDoc) {
    localStorage.setItem(LS_PAGE(doc.page.id), JSON.stringify(doc));
    const rows = this.readIndex().filter((r) => r.id !== doc.page.id);
    rows.push(summarize(doc, rows.length));
    this.writeIndex(rows);
  }

  async createPage(title: string, parentId: string | null = null) {
    const doc = emptyPage(title, parentId);
    await this.savePage(doc);
    return doc;
  }

  async deletePage(id: string) {
    localStorage.removeItem(LS_PAGE(id));
    this.writeIndex(this.readIndex().filter((r) => r.id !== id));
  }

  async revealWorkspace() {
    console.info("notionish: nothing to reveal in browser mode");
  }

  async searchPages(query: string, limit = 20) {
    const hits: SearchHit[] = [];
    for (const row of this.readIndex()) {
      const doc = await this.loadPage(row.id);
      if (!doc) continue;
      const hit = searchDoc(doc, row.title, query);
      if (hit) hits.push(hit);
    }
    hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    return hits.slice(0, limit);
  }
}

export const store: PageStore = isTauri() ? new TauriStore() : new LocalStore();

export { pageTitle };
