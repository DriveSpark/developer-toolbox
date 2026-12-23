#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod checksum;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(checksum::handle_window_event)
        .invoke_handler(tauri::generate_handler![
            checksum::checksum_file_info,
            checksum::checksum_create_job,
            checksum::checksum_run_job
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Developer Toolbox");
}
