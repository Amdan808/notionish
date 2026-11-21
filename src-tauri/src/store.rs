//! The on-disk store: one JSON file per page under the app data dir.
//!
//! Shape, per the teardown: `{ version, page, blocks }` where `blocks` is a flat map of
//! block id -> block, and each block holds `children` (ordered child ids) and `parent`.
//! The frontend owns the schema; this layer only does safe atomic IO, so a crash during a
//! save leaves the previous file intact rather than a truncated one.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub id: String,
    pub title: String,
    pub parent: Option<String>,
    pub order: usize,
    pub updated_at: String,
    /// Titles this page links to with `[[...]]`. Derived, recomputed on every listing.
    pub links: Vec<String>,
}

fn workspace_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))?;
    Ok(base.join("workspace"))
}

fn pages_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = workspace_root(app)?.join("pages");
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

fn trash_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = workspace_root(app)?.join(".trash");
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Ids arrive from the webview, so treat them as untrusted: they become filenames.
fn safe_id(id: &str) -> Result<&str, String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(id)
    } else {
        Err(format!("unsafe page id: {id:?}"))
    }
}

fn page_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(pages_dir(app)?.join(format!("{id}.json")))
}

/// Write via a temp file plus rename, with an fsync in between, so a power loss cannot
/// leave a half-written page. Rename within one directory is atomic on APFS.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = File::create(&tmp).map_err(|e| format!("create {}: {e}", tmp.display()))?;
        f.write_all(bytes)
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        f.sync_all()
            .map_err(|e| format!("fsync {}: {e}", tmp.display()))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))?;
    Ok(())
}

fn str_field<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut cur = v;
    for key in path {
        cur = cur.get(*key)?;
    }
    cur.as_str()
}

/// Pull `[[Target]]` out of a plain string. Hand-written rather than a regex crate,
/// because the pattern is trivial and the dependency is not worth it.
fn links_in_text(s: &str, out: &mut Vec<String>) {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(rel_end) = s[i + 2..].find("]]") {
                let target = &s[i + 2..i + 2 + rel_end];
                let t = target.trim();
                if !t.is_empty() && !t.contains('\n') {
                    out.push(t.to_string());
                }
                i += 2 + rel_end + 2;
                continue;
            }
        }
        i += 1;
    }
}

/// Walk every value in a page, collecting both written `[[links]]` and the chip form
/// (`{ "type": "wikilink", "props": { "target": ... } }`).
fn scan_links(v: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 24 {
        return;
    }
    match v {
        Value::Array(items) => {
            for it in items {
                scan_links(it, out, depth + 1);
            }
        }
        Value::Object(map) => {
            let is_wikilink = map.get("type").and_then(Value::as_str) == Some("wikilink");
            if is_wikilink {
                if let Some(t) = map
                    .get("props")
                    .and_then(|p| p.get("target"))
                    .and_then(Value::as_str)
                {
                    let t = t.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
            }
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                links_in_text(text, out);
            }
            for (_, child) in map {
                scan_links(child, out, depth + 1);
            }
        }
        _ => {}
    }
}

fn collect_links(doc: &Value) -> Vec<String> {
    let mut raw: Vec<String> = Vec::new();
    scan_links(doc.get("blocks").unwrap_or(&Value::Null), &mut raw, 0);

    // Dedupe case-insensitively, keep first spelling, sort for a stable file.
    let mut seen: Vec<String> = Vec::new();
    for t in raw {
        if !seen.iter().any(|s| s.eq_ignore_ascii_case(&t)) {
            seen.push(t);
        }
    }
    seen.sort_by_key(|s| s.to_lowercase());
    seen
}

fn summarize(doc: &Value, order: usize) -> Option<PageSummary> {
    let page = doc.get("page")?;
    let id = page.get("id")?.as_str()?.to_string();
    let title = str_field(page, &["props", "title"])
        .map(str::to_string)
        .unwrap_or_else(|| "Untitled".to_string());
    let title = if title.trim().is_empty() {
        "Untitled".to_string()
    } else {
        title
    };
    let parent = page
        .get("parent")
        .and_then(|p| p.as_str())
        .map(str::to_string);
    let updated_at = page
        .get("updatedAt")
        .and_then(|p| p.as_str())
        .unwrap_or_default()
        .to_string();
    Some(PageSummary {
        id,
        title,
        parent,
        order,
        updated_at,
        links: collect_links(doc),
    })
}

#[tauri::command]
pub fn workspace_path(app: AppHandle) -> Result<String, String> {
    let dir = pages_dir(&app)?;
    let root = dir.parent().unwrap_or(&dir).to_path_buf();
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    Ok(root.display().to_string())
}

#[tauri::command]
pub fn list_pages(app: AppHandle) -> Result<Vec<PageSummary>, String> {
    let dir = pages_dir(&app)?;
    let mut rows: Vec<(String, PageSummary)> = Vec::new();

    for entry in fs::read_dir(&dir).map_err(|e| format!("read {}: {e}", dir.display()))? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
            // A corrupt file must not take the sidebar down with it.
            eprintln!("notionish: skipping unreadable page {}", path.display());
            continue;
        };
        let Some(row) = summarize(&doc, 0) else {
            continue;
        };
        let created = str_field(&doc, &["page", "createdAt"])
            .unwrap_or_default()
            .to_string();
        rows.push((created, row));
    }

    // Stable order by creation time: editing a page must never reshuffle the sidebar.
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));

    Ok(rows
        .into_iter()
        .enumerate()
        .map(|(i, (_, mut row))| {
            row.order = i;
            row
        })
        .collect())
}

#[tauri::command]
pub fn load_page(app: AppHandle, id: String) -> Result<Option<Value>, String> {
    let path = page_path(&app, &id)?;
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
            .map(Some)
            .map_err(|e| format!("parse {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

#[tauri::command]
pub fn save_page(app: AppHandle, doc: Value) -> Result<(), String> {
    let id = str_field(&doc, &["page", "id"])
        .ok_or_else(|| "page document has no page.id".to_string())?
        .to_string();
    let path = page_path(&app, &id)?;
    let body = serde_json::to_vec_pretty(&doc).map_err(|e| format!("encode page: {e}"))?;
    write_atomic(&path, &body)
}

#[tauri::command]
pub fn delete_page(app: AppHandle, id: String) -> Result<(), String> {
    let path = page_path(&app, &id)?;
    if !path.exists() {
        return Ok(());
    }
    // Trash, not unlink: recoverable until the user empties it by hand.
    let dest = trash_dir(&app)?.join(format!(
        "{}-{}.json",
        safe_id(&id)?,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    ));
    fs::rename(&path, &dest).map_err(|e| format!("trash {}: {e}", path.display()))
}

#[tauri::command]
pub fn reveal_workspace(app: AppHandle) -> Result<(), String> {
    let root = workspace_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&root)
            .spawn()
            .map_err(|e| format!("open {}: {e}", root.display()))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = &root;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn collects_links_from_text_and_chips() {
        let doc = json!({
            "page": { "id": "p1", "props": { "title": "Home" } },
            "blocks": {
                "b1": { "type": "paragraph", "children": [], "content": [
                    { "type": "text", "text": "see [[Alpha beta]] and [[ gamma ]]" },
                    { "type": "wikilink", "props": { "target": "Delta" } }
                ]},
                "b2": { "type": "paragraph", "children": [], "content": [
                    { "type": "text", "text": "[[ALPHA BETA]] again" },
                    { "type": "text", "text": "[[unterminated" }
                ]}
            }
        });

        assert_eq!(
            collect_links(&doc),
            vec![
                "Alpha beta".to_string(),
                "Delta".to_string(),
                "gamma".to_string()
            ],
            "case-insensitive dedupe, trimmed targets, broken brackets ignored, sorted"
        );
    }

    #[test]
    fn table_cells_are_scanned() {
        let doc = json!({
            "blocks": {
                "t1": { "type": "table", "children": [], "content": {
                    "type": "tableContent",
                    "rows": [ { "cells": [ [ { "type": "text", "text": "[[Cell link]]" } ] ] } ]
                }}
            }
        });
        assert_eq!(collect_links(&doc), vec!["Cell link".to_string()]);
    }
}
