mod api;
mod commands;
mod handoff;
mod runtime;
mod state;

use tauri::{Manager, Emitter};

use api::{
    auth_login, auth_logout, auth_refresh, bootstrap_get, cloud_api, cloud_attachment_download,
    cloud_attachment_read, cloud_attachment_upload, cloud_download_file, cloud_sse_cancel,
    cloud_sse_get, cloud_sse_post,
};
use commands::{
    app_info, auth_status, checkpoint_list, checkpoint_restore, cloud_attachment_upload_workspace,
    local_attach_bytes, local_attach_files, local_chat_create, local_chat_delete, local_chat_get,
    local_chat_link_cloud, local_chat_update, local_chats_list, local_cloud_tasks_list,
    local_file_action, local_handoff_list, local_subagent_list, local_workspace_file_read,
    local_workspace_files, log_client, mcp_test, native_events_cursor_get, native_events_cursor_set,
    settings_get, settings_update,
};
use handoff::{local_handoff_pull, local_handoff_push};
use runtime::{local_approve, local_cancel, local_chat_send, local_task_wake};
use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            let state = AppState::init(data_dir).map_err(|e| {
                Box::new(std::io::Error::new(std::io::ErrorKind::Other, e))
                    as Box<dyn std::error::Error>
            })?;
            app.manage(state);

            // Tray icon: show the window or quit without closing a running turn.
            #[cfg(desktop)]
            {
                use tauri::menu::{Menu, MenuItem};
                use tauri::tray::TrayIconBuilder;
                let show = MenuItem::with_id(app, "show", "Show AgentChat", true, None::<&str>)?;
                let new_chat =
                    MenuItem::with_id(app, "new_chat", "New chat", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &new_chat, &quit])?;
                let mut tray = TrayIconBuilder::new()
                    .menu(&menu)
                    .show_menu_on_left_click(true)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.show();
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                        }
                        "new_chat" => {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                            let _ = app.emit("app://new-chat", ());
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    });
                if let Some(icon) = app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                let _ = tray.build(app)?;
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            settings_get,
            settings_update,
            auth_status,
            auth_login,
            auth_refresh,
            auth_logout,
            bootstrap_get,
            cloud_api,
            cloud_sse_post,
            cloud_sse_get,
            cloud_sse_cancel,
            cloud_attachment_upload,
            cloud_attachment_upload_workspace,
            cloud_attachment_read,
            cloud_attachment_download,
            cloud_download_file,
            local_chats_list,
            local_chat_create,
            local_chat_get,
            local_chat_link_cloud,
            local_chat_update,
            local_chat_delete,
            local_attach_files,
            local_attach_bytes,
            local_workspace_files,
            local_workspace_file_read,
            local_file_action,
            local_subagent_list,
            local_chat_send,
            local_approve,
            local_cancel,
            local_task_wake,
            local_handoff_push,
            local_handoff_pull,
            local_handoff_list,
            local_cloud_tasks_list,
            checkpoint_list,
            checkpoint_restore,
            native_events_cursor_get,
            native_events_cursor_set,
            mcp_test,
            log_client,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentChat desktop");
}
