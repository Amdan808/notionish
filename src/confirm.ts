/**
 * Confirmation dialogs.
 *
 * `window.confirm` does not exist in Tauri's WebView — wry does not implement JS dialogs,
 * so it returns undefined and a `if (!window.confirm(...)) return` guard silently cancels
 * every action. Call this instead: it uses the native dialog inside the app and the
 * browser's own confirm when running as a plain web page.
 */

import { isTauri } from "./store";

export async function confirmAction(
  message: string,
  opts: { title?: string; okLabel?: string; cancelLabel?: string } = {},
): Promise<boolean> {
  if (!isTauri()) {
    return window.confirm(message);
  }

  try {
    const { confirm } = await import("@tauri-apps/plugin-dialog");
    return await confirm(message, {
      title: opts.title ?? "notionish",
      kind: "warning",
      okLabel: opts.okLabel,
      cancelLabel: opts.cancelLabel,
    });
  } catch (err) {
    // If the dialog plugin is missing or denied, do not swallow the user's intent —
    // surface it instead of pretending they cancelled.
    console.error("confirm dialog failed", err);
    throw err;
  }
}
