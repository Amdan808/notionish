mod store;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      store::workspace_path,
      store::list_pages,
      store::load_page,
      store::save_page,
      store::delete_page,
      store::reveal_workspace,
      store::search_pages,
      store::write_export,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
