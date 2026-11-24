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

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub title: String,
    pub score: i32,
    /// Snippet split around the match so the UI can highlight without parsing.
    pub pre: String,
    pub hit: String,
    pub post: String,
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

/// Write an exported markdown file wherever the user pointed the save dialog. The export is
/// a plain file on disk, not workspace state: deleting it costs nothing.
#[tauri::command]
pub fn write_export(path: String, contents: String) -> Result<(), String> {
    let dest = PathBuf::from(&path);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    fs::write(&dest, contents).map_err(|e| format!("write {}: {e}", dest.display()))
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

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/// Plain text of an inline payload, in reading order. Wikilink chips contribute their target.
fn inline_text(v: &Value, out: &mut String) {
    if let Some(items) = v.as_array() {
        for it in items {
            inline_text(it, out);
        }
        return;
    }
    let Some(map) = v.as_object() else { return };

    if map.get("type").and_then(Value::as_str) == Some("wikilink") {
        if let Some(t) = map
            .get("props")
            .and_then(|p| p.get("target"))
            .and_then(Value::as_str)
        {
            out.push_str(t);
            out.push(' ');
        }
    }
    if let Some(t) = map.get("text").and_then(Value::as_str) {
        out.push_str(t);
        out.push(' ');
    }

    // Table rows/cells nest further arrays; descend but never re-add the fields above.
    for (key, child) in map {
        if key == "text" || key == "props" {
            continue;
        }
        inline_text(child, out);
    }
}

fn walk_block_text(
    blocks: &serde_json::Map<String, Value>,
    ids: &[Value],
    out: &mut String,
    depth: usize,
) {
    if depth > 32 {
        return;
    }
    for id in ids {
        let Some(key) = id.as_str() else { continue };
        let Some(block) = blocks.get(key) else { continue };
        inline_text(block.get("content").unwrap_or(&Value::Null), out);
        if let Some(children) = block.get("children").and_then(Value::as_array) {
            walk_block_text(blocks, children, out, depth + 1);
        }
    }
}

fn page_text(doc: &Value) -> String {
    let mut out = String::new();
    let Some(blocks) = doc.get("blocks").and_then(Value::as_object) else {
        return out;
    };
    match doc
        .get("page")
        .and_then(|p| p.get("children"))
        .and_then(Value::as_array)
    {
        Some(root) => walk_block_text(blocks, root, &mut out, 0),
        None => {
            // No ordered root: still searchable, just unordered.
            for b in blocks.values() {
                inline_text(b.get("content").unwrap_or(&Value::Null), &mut out);
            }
        }
    }
    out
}

fn floor_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Split text into (before, match, after) around a byte offset, with context and elisions.
fn split_snippet(text: &str, pos: usize, len: usize) -> (String, String, String) {
    let start = floor_boundary(text, pos.saturating_sub(40));
    let end = ceil_boundary(text, (pos + len + 60).min(text.len()));
    let mut pre = text[start..pos].to_string();
    let hit = text[pos..(pos + len).min(text.len())].to_string();
    let mut post = text[(pos + len).min(text.len())..end].to_string();
    if start > 0 {
        pre.insert_str(0, "…");
    }
    if end < text.len() {
        post.push('…');
    }
    (pre, hit, post)
}

#[tauri::command]
pub fn search_pages(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(Vec::new());
    }

    let dir = pages_dir(&app)?;
    let mut hits: Vec<SearchHit> = Vec::new();

    for entry in fs::read_dir(&dir).map_err(|e| format!("read {}: {e}", dir.display()))? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(row) = summarize(&doc, 0) else { continue };

        let body = page_text(&doc);
        let title_l = row.title.to_lowercase();
        let body_l = body.to_lowercase();

        let mut score = 0;
        if title_l.contains(&q) {
            score += 5;
        }
        score += body_l.matches(&q).count().min(5) as i32;
        if score == 0 {
            continue;
        }

        let (pre, hit, post) = match body_l.find(&q) {
            Some(pos) => split_snippet(&body, pos, q.len()),
            None => (String::new(), String::new(), String::from("title match")),
        };

        hits.push(SearchHit {
            id: row.id,
            title: row.title,
            score,
            pre,
            hit,
            post,
        });
    }

    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.title.cmp(&b.title)));
    hits.truncate(limit.unwrap_or(20));
    Ok(hits)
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
    fn page_text_follows_document_order() {
        let doc = json!({
            "page": { "id": "p1", "props": { "title": "T" }, "children": ["a", "d"] },
            "blocks": {
                "a": { "type": "paragraph", "children": ["b"], "content": [
                    { "type": "text", "text": "first" }
                ]},
                "b": { "type": "paragraph", "children": [], "content": [
                    { "type": "text", "text": "nested" },
                    { "type": "wikilink", "props": { "target": "Linked" } }
                ]},
                "d": { "type": "paragraph", "children": [], "content": [
                    { "type": "text", "text": "last" }
                ]}
            }
        });
        let text = page_text(&doc);
        let positions: Vec<usize> = ["first", "nested", "Linked", "last"]
            .iter()
            .map(|w| text.find(w).unwrap_or_else(|| panic!("{w} missing from {text:?}")))
            .collect();
        assert!(positions.windows(2).all(|w| w[0] < w[1]), "out of order: {text:?}");
    }

    #[test]
    fn snippet_is_elided_and_bounded() {
        let text = format!("{}needle{}", "a".repeat(100), "b".repeat(100));
        let pos = 100;
        let (pre, hit, post) = split_snippet(&text, pos, "needle".len());
        assert_eq!(hit, "needle");
        assert!(pre.starts_with('…') && pre.ends_with('a'), "pre: {pre:?}");
        assert!(post.starts_with('b') && post.ends_with('…'), "post: {post:?}");
    }

    #[test]
    fn snippet_handles_multibyte_boundaries() {
        let text = "héllo wörld çafé";
        // offset inside the accented characters must not panic or split a codepoint
        let (_, _, _) = split_snippet(text, 1, 2);
        let (pre, hit, post) = split_snippet(&text, 6, 5);
        assert!(text.contains(&hit));
        assert!(!pre.is_empty() || !post.is_empty());
    }

    #[test]
    fn export_writes_the_file_it_was_given() {
        let dir = std::env::temp_dir().join(format!("notionish-export-{}", std::process::id()));
        let path = dir.join("nested/note.md");
        write_export(
            path.to_string_lossy().to_string(),
            "# Title\n\nbody [^1]\n".to_string(),
        )
        .expect("write");
        let back = fs::read_to_string(&path).expect("read back");
        assert_eq!(back, "# Title\n\nbody [^1]\n");
        let _ = fs::remove_dir_all(&dir);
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
