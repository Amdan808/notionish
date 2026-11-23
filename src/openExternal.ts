/**
 * Open a URL in the user's real browser.
 *
 * A Tauri webview is not allowed to navigate itself to an external origin, and
 * `window.open` is a no-op there, so an <a href> click silently does nothing unless the
 * URL is handed to the OS through the opener plugin.
 */

import { openUrl } from "@tauri-apps/plugin-opener";
import { isTauri } from "./store";

export const EXTERNAL_URL = /^(https?:|mailto:|tel:)/i;

export async function openExternal(url: string): Promise<void> {
  if (isTauri()) {
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
