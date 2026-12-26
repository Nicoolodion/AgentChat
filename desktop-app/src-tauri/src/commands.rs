use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::State;

use agentchat_core::checkpoint::CheckpointStore;
use agentchat_core::mcp::{McpClient, McpServerConfig};
use agentchat_core::permissions::PermissionMode;
use agentchat_core::protocol::NATIVE_PROTOCOL_VERSION;
use agentchat_core::store::{now_iso, LocalChat, LocalMessage};
use agentchat_core::tools::Workspace;

use crate::state::{hostname, platform_name, AppState, DesktopSettings, APP_VERSION};

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(json!({
        "version": APP_VERSION,
        "platform": platform_name(),
        "dataDir": state.data_dir.to_string_lossy(),
        "protocolVersion": NATIVE_PROTOCOL_VERSION
    }))
}

#[tauri::command]
pub fn settings_get(state: State<'_, AppState>) -> Result<DesktopSettings, String> {
    Ok(state.settings_snapshot())
}

#[tauri::command]
pub fn settings_update(
    state: State<'_, AppState>,
    mut settings: DesktopSettings,
) -> Result<DesktopSettings, String> {
    if settings.install_id.trim().is_empty() {
        settings.install_id = uuid::Uuid::new_v4().to_string();
    }
    if settings.device_name.trim().is_empty() {
        settings.device_name = hostname();
    }
    settings.device_name = settings.device_name.trim().chars().take(80).collect();
    if !matches!(settings.theme.as_str(), "light" | "system") {
        settings.theme = "dark".into();
    }
    let permission_mode = PermissionMode::parse(&settings.permission_mode);
    settings.permission_mode = permission_mode.as_str().into();
    if !matches!(
        settings.reasoning_effort.as_str(),
        "low" | "medium" | "high" | "max"
    ) {
        settings.reasoning_effort = "medium".into();
    }
    if !matches!(settings.default_mode.as_str(), "mixed" | "cloud") {
        settings.default_mode = "local".into();
    }
    settings.default_model = settings.default_model.trim().to_string();
    settings.base_url = settings.base_url.trim().trim_end_matches('/').to_string();
    let old_base = state.settings.lock().unwrap().base_url.clone();
    state.persist_settings(&settings)?;
    // Stored tokens belong to the previous server; require a fresh sign-in.
    let auth_base = state.auth.lock().unwrap().as_ref().map(|a| a.base_url.clone());
    if let Some(auth_base) = auth_base {
        if auth_base != settings.base_url || old_base != settings.base_url {
            state.save_auth(None)?;
        }
    }
    Ok(settings)
}

#[tauri::command]
pub fn auth_status(state: State<'_, AppState>) -> Result<Value, String> {
    let auth = state.auth.lock().unwrap().clone();
    let cached = state.bootstrap.lock().unwrap().clone();
    Ok(json!({
        "loggedIn": auth.is_some(),
        "auth": auth,
        "cachedBootstrap": cached,
        "baseUrl": state.settings_snapshot().base_url
    }))
}

#[tauri::command]
pub fn local_chats_list(state: State<'_, AppState>) -> Result<Vec<LocalChat>, String> {
    state.store.lock().unwrap().list_chats(false)
}

#[tauri::command]
pub fn local_chat_create(
    state: State<'_, AppState>,
    title: Option<String>,
    model: Option<String>,
    mode: Option<String>,
) -> Result<LocalChat, String> {
    let settings = state.settings_snapshot();
    let cached = state.bootstrap.lock().unwrap().clone();
    let model = model
        .filter(|m| !m.trim().is_empty())
        .or_else(|| cached.default_model.clone())
        .or_else(|| {
            if settings.default_model.trim().is_empty() {
                None
            } else {
                Some(settings.default_model.clone())
            }
        })
        .unwrap_or_default();
    let requested_mode = mode.unwrap_or_else(|| settings.default_mode.clone());
    let mode = match requested_mode.as_str() {
        "mixed" | "cloud" => requested_mode.clone(),
        _ => "local".into(),
    };
    let title = title.unwrap_or_else(|| "New chat".into());
    let store = state.store.lock().unwrap();
    let chat = store.create_chat(&title, &model, &mode, &settings.permission_mode)?;
    let workspace = state.workspace_dir(&chat.id);
    let _ = Workspace::new(&workspace);
    Ok(chat)
}

#[tauri::command]
pub fn local_chat_get(state: State<'_, AppState>, chat_id: String) -> Result<Value, String> {
    let store = state.store.lock().unwrap();
    let chat = store
        .get_chat(&chat_id)?
        .ok_or_else(|| "Chat not found".to_string())?;
    let messages: Vec<LocalMessage> = store.list_messages(&chat_id)?;
    let handoffs = store.list_handoffs(Some(&chat_id))?;
    let checkpoints = CheckpointStore::new(state.data_dir.join("checkpoints"))
        .map(|c| c.list(&chat_id).unwrap_or_default())
        .unwrap_or_default();
    Ok(json!({
        "chat": chat,
        "messages": messages,
        "handoffs": handoffs,
        "checkpoints": checkpoints
    }))
}

#[tauri::command]
pub fn local_chat_update(
    state: State<'_, AppState>,
    chat_id: String,
    title: Option<String>,
    model: Option<String>,
    mode: Option<String>,
    permission_mode: Option<String>,
    reasoning_effort: Option<String>,
) -> Result<LocalChat, String> {
    let permission = permission_mode.as_deref().map(|p| PermissionMode::parse(p).as_str());
    let mode = match mode {
        Some(m) => match m.as_str() {
            "local" | "mixed" | "cloud" => Some(m.clone()),
            _ => return Err("Invalid chat mode.".into()),
        },
        None => None,
    };
    let effort = match reasoning_effort {
        Some(e) => match e.as_str() {
            "low" | "medium" | "high" | "max" => Some(e.clone()),
            _ => return Err("Invalid reasoning effort.".into()),
        },
        None => None,
    };
    let store = state.store.lock().unwrap();
    store
        .update_chat(
            &chat_id,
            title.as_deref(),
            model.as_deref(),
            mode.as_deref(),
            None,
            None,
            permission,
            effort.as_deref().map(Some),
        )?
        .ok_or_else(|| "Chat not found".to_string())
}

#[tauri::command]
pub fn local_chat_link_cloud(
    state: State<'_, AppState>,
    chat_id: String,
    cloud_chat_id: Option<String>,
    owner_state: Option<String>,
) -> Result<LocalChat, String> {
    let store = state.store.lock().unwrap();
    store
        .update_chat(
            &chat_id,
            None,
            None,
            None,
            owner_state.as_deref(),
            Some(cloud_chat_id.as_deref()),
            None,
            None,
        )?
        .ok_or_else(|| "Chat not found".to_string())
}

#[tauri::command]
pub fn local_chat_delete(state: State<'_, AppState>, chat_id: String) -> Result<(), String> {
    if state.runs.lock().unwrap().contains_key(&chat_id) {
        return Err("A local run is active for this chat. Stop it before deleting.".into());
    }
    let deleted = state.store.lock().unwrap().delete_chat(&chat_id)?;
    if deleted {
        let workspace = state.workspace_dir(&chat_id);
        let _ = std::fs::remove_dir_all(workspace);
        let checkpoints = state.data_dir.join("checkpoints").join(&chat_id);
        let _ = std::fs::remove_dir_all(checkpoints);
    }
    Ok(())
}

fn attach_files_blocking(
    workspace_dir: PathBuf,
    file_paths: Vec<String>,
) -> Result<Vec<Value>, String> {
    let workspace = Workspace::new(&workspace_dir)?;
    std::fs::create_dir_all(workspace.root.join("upload")).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for raw in file_paths {
        let src = Path::new(&raw);
        if !src.is_file() {
            continue;
        }
        let base = src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let safe_name = base.replace(['/', '\\', '\0'], "_");
        let rel = format!("upload/{safe_name}");
        let target = workspace
            .resolve_for_write(&rel)
            .map_err(|e| format!("attachment {safe_name}: {e}"))?;
        let bytes = std::fs::read(src).map_err(|e| format!("read {raw}: {e}"))?;
        std::fs::write(&target, &bytes).map_err(|e| format!("write attachment: {e}"))?;
        out.push(json!({
            "id": format!("local:{}", safe_name),
            "fileName": safe_name,
            "size": bytes.len(),
            "path": rel
        }));
    }
    Ok(out)
}

#[tauri::command]
pub async fn local_attach_files(
    state: State<'_, AppState>,
    chat_id: String,
    file_paths: Vec<String>,
) -> Result<Vec<Value>, String> {
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    let workspace_dir = state.workspace_dir(&chat_id);
    tauri::async_runtime::spawn_blocking(move || attach_files_blocking(workspace_dir, file_paths))
        .await
        .map_err(|e| format!("attach task failed: {e}"))?
}

#[tauri::command]
pub async fn local_workspace_files(
    state: State<'_, AppState>,
    chat_id: String,
) -> Result<Value, String> {
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    let workspace_dir = state.workspace_dir(&chat_id);
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let workspace = Workspace::new(workspace_dir)?;
        let manifest = agentchat_core::sync::scan_workspace(
            &workspace,
            5000,
            2 * 1024 * 1024 * 1024,
        )?;
        Ok(json!(manifest))
    })
    .await
    .map_err(|e| format!("workspace scan failed: {e}"))?
}

#[tauri::command]
pub fn checkpoint_list(state: State<'_, AppState>, chat_id: String) -> Result<Vec<String>, String> {
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    let store = CheckpointStore::new(state.data_dir.join("checkpoints"))?;
    store.list(&chat_id)
}

#[tauri::command]
pub async fn checkpoint_restore(
    state: State<'_, AppState>,
    chat_id: String,
    checkpoint: String,
) -> Result<Value, String> {
    if state.runs.lock().unwrap().contains_key(&chat_id) {
        return Err("A local run is active for this chat. Stop it before restoring.".into());
    }
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    if !checkpoint.starts_with(&format!("{chat_id}/")) {
        return Err("Checkpoint does not belong to this chat.".into());
    }
    let cp_dir = state.data_dir.join("checkpoints");
    let workspace_dir = state.workspace_dir(&chat_id);
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let store = CheckpointStore::new(cp_dir)?;
        let workspace = Workspace::new(workspace_dir)?;
        store.restore(&workspace, &checkpoint)?;
        Ok(json!({"ok": true}))
    })
    .await
    .map_err(|e| format!("checkpoint restore failed: {e}"))?
}

#[tauri::command]
pub fn local_handoff_list(
    state: State<'_, AppState>,
    chat_id: Option<String>,
) -> Result<Vec<Value>, String> {
    let store = state.store.lock().unwrap();
    let records = store.list_handoffs(chat_id.as_deref())?;
    Ok(records
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "direction": r.direction,
                "localChatId": r.local_chat_id,
                "chatId": r.chat_id,
                "status": r.status,
                "autoContinue": r.auto_continue,
                "error": r.error,
                "createdAt": r.created_at,
                "updatedAt": r.updated_at
            })
        })
        .collect())
}

#[tauri::command]
pub fn local_cloud_tasks_list(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let store = state.store.lock().unwrap();
    Ok(store
        .list_cloud_tasks()?
        .into_iter()
        .map(|t| {
            json!({
                "taskId": t.task_id,
                "parentLocalChatId": t.parent_local_chat_id,
                "title": t.title,
                "status": t.status,
                "cloudChatId": t.cloud_chat_id,
                "createdAt": t.created_at,
                "updatedAt": t.updated_at,
                "error": t.error
            })
        })
        .collect())
}

#[tauri::command]
pub fn native_events_cursor_get(state: State<'_, AppState>) -> Result<i64, String> {
    state.store.lock().unwrap().event_cursor("native_events")
}

#[tauri::command]
pub fn native_events_cursor_set(
    state: State<'_, AppState>,
    cursor: i64,
) -> Result<(), String> {
    state.store.lock().unwrap().set_event_cursor("native_events", cursor)
}

#[tauri::command]
pub async fn mcp_test(server: McpServerConfig) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let client = McpClient::connect(&server)?;
        Ok(client
            .tools
            .iter()
            .map(|t| t.qualified_name.clone())
            .collect())
    })
    .await
    .map_err(|e| format!("mcp test failed: {e}"))?
}

#[tauri::command]
pub fn log_client(level: String, message: String, state: State<'_, AppState>) -> Result<(), String> {
    let path = state.data_dir.join("logs").join("renderer.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let line = format!("{} [{}] {}\n", now_iso(), level, message);
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    file.write_all(line.as_bytes()).map_err(|e| e.to_string())
}
