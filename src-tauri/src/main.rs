#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod checksum;
mod lan_share;
mod local_file;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(lan_share::LanDropState::default())
        .manage(lan_share::LanServiceRegistry::default())
        .on_window_event(|window, event| {
            checksum::handle_window_event(window, event);
            lan_share::handle_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            checksum::checksum_file_info,
            checksum::checksum_create_job,
            checksum::checksum_run_job,
            lan_share::lan_share_interfaces,
            lan_share::lan_share_files_info,
            lan_share::lan_share_accept_drop,
            lan_share::lan_share_start,
            lan_share::lan_share_stop,
            lan_share::lan_share_add_files,
            lan_share::lan_share_remove_files,
            lan_share::lan_share_save_text,
            lan_share::lan_share_remove_texts
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Developer Toolbox");
}
