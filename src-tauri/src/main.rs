// No console window next to the app in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod signin;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        // Must be the first plugin. A second start brings the open window
        // forward: two processes must never edit the same local notes.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(signin::SignIn::default())
        .invoke_handler(tauri::generate_handler![signin::sign_in_listen, signin::sign_in_wait])
        .run(tauri::generate_context!())
        .expect("error while running Notes");
}
