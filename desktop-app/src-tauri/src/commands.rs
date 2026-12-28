use std::io::Write;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::State;

use agentchat_core::checkpoint::{CheckpointInfo, CheckpointStore};
use agentchat_core::mcp::{McpClient, McpServerConfig};
use agentchat_core::permissions::PermissionMode;
use agentchat_core::protocol::NATIVE_PROTOCOL_VERSION;
use agentchat_core::store::{now_iso, LocalChat, LocalMessage};
use agentchat_core::sync::guess_mime;
use agentchat_core::tools::Workspace;

use crate::api::upload_attachments;
use crate::state::{hostname, platform_name, AppState, DesktopSettings, APP_VERSION};

const MAX_ATTACH_BYTES: usize = 25 * 1024 * 1024;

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
    if !matches!(
        settings.ui_style.as_str(),
        "minimal" | "classic" | "glass" | "compact" | "editorial"
    ) {
        settings.ui_style = "minimal".into();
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
    custom_agent_id: Option<String>,
    custom_agent_prompt: Option<String>,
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
    let agent_id = custom_agent_id
        .as_deref()
        .map(|v| if v.trim().is_empty() { None } else { Some(v) });
    let agent_prompt = custom_agent_prompt
        .as_deref()
        .map(|v| if v.trim().is_empty() { None } else { Some(v) });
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
            agent_id,
            agent_prompt,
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

fn sanitize_file_name(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let safe = base.replace(['/', '\\', '\0'], "_");
    let trimmed = safe.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "file".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

fn write_upload_unique(
    workspace: &Workspace,
    raw_name: &str,
    bytes: &[u8],
) -> Result<(String, String), String> {
    let clean = sanitize_file_name(raw_name);
    std::fs::create_dir_all(workspace.root.join("upload")).map_err(|e| e.to_string())?;
    let (stem, ext) = match clean.rfind('.') {
        Some(idx) if idx > 0 => (clean[..idx].to_string(), clean[idx + 1..].to_string()),
        _ => (clean.clone(), String::new()),
    };
    for n in 1..=10_000 {
        let candidate = if n == 1 {
            clean.clone()
        } else if ext.is_empty() {
            format!("{stem}-{n}")
        } else {
            format!("{stem}-{n}.{ext}")
        };
        let rel = format!("upload/{candidate}");
        let target = match workspace.resolve_for_write(&rel) {
            Ok(path) => path,
            Err(e) => return Err(format!("attachment {candidate}: {e}")),
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(mut file) => {
                if let Err(e) = file.write_all(bytes) {
                    drop(file);
                    let _ = std::fs::remove_file(&target);
                    return Err(format!("write attachment: {e}"));
                }
                return Ok((candidate, rel));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("write attachment: {e}")),
        }
    }
    Err("could not allocate a unique attachment name".into())
}

fn attach_files_blocking(
    workspace_dir: PathBuf,
    file_paths: Vec<String>,
) -> Result<Vec<Value>, String> {
    let workspace = Workspace::new(&workspace_dir)?;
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
        let bytes = std::fs::read(src).map_err(|e| format!("read {raw}: {e}"))?;
        let (safe_name, rel) = write_upload_unique(&workspace, &base, &bytes)?;
        out.push(json!({
            "id": format!("local:{}", safe_name),
            "fileName": safe_name,
            "size": bytes.len(),
            "path": rel
        }));
    }
    Ok(out)
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct AttachBytesFile {
    #[serde(rename = "fileName", alias = "file_name")]
    pub file_name: String,
    #[serde(default, rename = "mimeType", alias = "mime_type")]
    pub mime_type: Option<String>,
    #[serde(rename = "dataBase64", alias = "data_base64")]
    pub data_base64: String,
}

#[tauri::command]
pub async fn local_attach_bytes(
    state: State<'_, AppState>,
    chat_id: String,
    files: Vec<AttachBytesFile>,
) -> Result<Vec<Value>, String> {
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    let workspace_dir = state.workspace_dir(&chat_id);
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<Value>, String> {
        let workspace = Workspace::new(&workspace_dir)?;
        let mut out = Vec::new();
        for file in files {
            let _ = file.mime_type.as_deref();
            let encoded = file.data_base64;
            let payload = match encoded.find(',') {
                Some(idx) => &encoded[idx + 1..],
                None => encoded.as_str(),
            };
            let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(cleaned.as_bytes())
                .map_err(|e| format!("attachment {}: invalid base64: {e}", file.file_name))?;
            if bytes.len() > MAX_ATTACH_BYTES {
                return Err(format!(
                    "attachment {} is too large ({} bytes > {} bytes)",
                    file.file_name,
                    bytes.len(),
                    MAX_ATTACH_BYTES
                ));
            }
            let (safe_name, rel) = write_upload_unique(&workspace, &file.file_name, &bytes)?;
            out.push(json!({
                "id": format!("local:{}", safe_name),
                "fileName": safe_name,
                "path": rel,
                "size": bytes.len()
            }));
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("attach task failed: {e}"))?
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

fn preview_mime_for(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "md" | "mdx" => "text/markdown",
        "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" | "aac" => "audio/mp4",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" => "text/javascript",
        "py" => "text/x-python",
        "css" => "text/css",
        "sh" | "bash" => "text/x-shellscript",
        "yaml" | "yml" => "text/yaml",
        "toml" => "application/toml",
        "ini" | "conf" | "cfg" => "text/plain",
        "sql" => "application/sql",
        _ => "",
    };
    if !mime.is_empty() {
        return mime.to_string();
    }
    guess_mime(path).unwrap_or_else(|| "application/octet-stream".to_string())
}

const MAX_PREVIEW_BYTES: usize = 64 * 1024 * 1024;

#[tauri::command]
pub async fn local_workspace_file_read(
    state: State<'_, AppState>,
    chat_id: String,
    path: String,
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
        let full = workspace.resolve_existing(&path)?;
        if !full.is_file() {
            return Err(format!("{path} is not a file"));
        }
        let meta = std::fs::metadata(&full).map_err(|e| format!("stat {path}: {e}"))?;
        if meta.len() as usize > MAX_PREVIEW_BYTES {
            return Err(format!(
                "{path} is too large to preview ({} bytes > {} bytes)",
                meta.len(),
                MAX_PREVIEW_BYTES
            ));
        }
        let bytes = std::fs::read(&full).map_err(|e| format!("read {path}: {e}"))?;
        let mime = preview_mime_for(&full);
        let name = full
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        Ok(json!({
            "path": path,
            "name": name,
            "mimeType": mime,
            "size": bytes.len(),
            "base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
        }))
    })
    .await
    .map_err(|e| format!("preview task failed: {e}"))?
}

fn spawn_detached(program: &str, args: &[String]) -> Result<(), String> {
    std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("{program}: {e}"))
}

#[tauri::command]
pub fn local_file_action(
    state: State<'_, AppState>,
    chat_id: String,
    path: String,
    action: String,
) -> Result<(), String> {
    {
        let store = state.store.lock().unwrap();
        if store.get_chat(&chat_id)?.is_none() {
            return Err("Chat not found".into());
        }
    }
    let workspace = Workspace::new(state.workspace_dir(&chat_id))?;
    let full = workspace.resolve_existing(&path)?;
    let full_str = full.to_string_lossy().to_string();
    match action.as_str() {
        "open" => {
            #[cfg(target_os = "macos")]
            {
                return spawn_detached("open", &[full_str]);
            }
            #[cfg(target_os = "windows")]
            {
                return spawn_detached(
                    "cmd",
                    &[
                        "/C".to_string(),
                        "start".to_string(),
                        String::new(),
                        full_str.clone(),
                    ],
                );
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                spawn_detached("xdg-open", &[full_str])
            }
        }
        "reveal" => {
            #[cfg(target_os = "macos")]
            {
                return spawn_detached("open", &["-R".to_string(), full_str]);
            }
            #[cfg(target_os = "windows")]
            {
                return spawn_detached("explorer", &[format!("/select,{full_str}")]);
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                for program in ["dolphin", "nautilus", "nemo"] {
                    let flag = "--select";
                    if spawn_detached(program, &[flag.into(), full_str.clone()]).is_ok() {
                        return Ok(());
                    }
                }
                let parent = full
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or(full_str);
                spawn_detached("xdg-open", &[parent])
            }
        }
        other => Err(format!("unsupported file action: {other}")),
    }
}

#[tauri::command]
pub fn local_subagent_list(
    state: State<'_, AppState>,
    chat_id: String,
) -> Result<Vec<agentchat_core::store::LocalSubagentRun>, String> {
    let store = state.store.lock().unwrap();
    if store.get_chat(&chat_id)?.is_none() {
        return Err("Chat not found".into());
    }
    store.list_subagent_runs(&chat_id)
}

#[tauri::command]
pub fn checkpoint_list(
    state: State<'_, AppState>,
    chat_id: String,
) -> Result<Vec<CheckpointInfo>, String> {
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
    let local_store = state.store.clone();
    let restore_chat_id = chat_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let store = CheckpointStore::new(cp_dir)?;
        let workspace = Workspace::new(workspace_dir)?;
        let restored = store.restore(&workspace, &checkpoint)?;
        let mut messages_restored = false;
        let mut message_count = 0usize;
        if let Some(messages) = &restored.messages {
            let guard = local_store.lock().unwrap();
            guard.replace_messages(&restore_chat_id, messages)?;
            messages_restored = true;
            message_count = messages.len();
        }
        Ok(json!({
            "ok": true,
            "messagesRestored": messages_restored,
            "messageCount": message_count,
            "legacy": restored.legacy
        }))
    })
    .await
    .map_err(|e| format!("checkpoint restore failed: {e}"))?
}

#[tauri::command]
pub async fn cloud_attachment_upload_workspace(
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
    let workspace = Workspace::new(state.workspace_dir(&chat_id))?;
    let mut files = Vec::new();
    for rel in file_paths {
        let full = workspace.resolve_existing(&rel)?;
        if !full.is_file() {
            return Err(format!("{rel} is not a file"));
        }
        let bytes = tokio::fs::read(&full)
            .await
            .map_err(|e| format!("read {rel}: {e}"))?;
        let file_name = full
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let mime = guess_mime(&full).unwrap_or_else(|| "application/octet-stream".to_string());
        files.push((file_name, mime, bytes));
    }
    upload_attachments(&state, files).await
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_upload_unique_never_overwrites_existing_names() {
        let dir = std::env::temp_dir().join(format!(
            "agentchat-attach-test-{}",
            uuid::Uuid::new_v4()
        ));
        let ws = Workspace::new(&dir).unwrap();
        let (name1, path1) = write_upload_unique(&ws, "photo.png", b"one").unwrap();
        let (name2, path2) = write_upload_unique(&ws, "photo.png", b"two").unwrap();
        let (name3, path3) = write_upload_unique(&ws, "photo.png", b"three").unwrap();
        assert_eq!(name1, "photo.png");
        assert_eq!(path1, "upload/photo.png");
        assert_eq!(name2, "photo-2.png");
        assert_eq!(path2, "upload/photo-2.png");
        assert_eq!(name3, "photo-3.png");
        assert_eq!(path3, "upload/photo-3.png");
        assert_eq!(std::fs::read(dir.join("upload/photo.png")).unwrap(), b"one");
        assert_eq!(std::fs::read(dir.join("upload/photo-2.png")).unwrap(), b"two");
        assert_eq!(std::fs::read(dir.join("upload/photo-3.png")).unwrap(), b"three");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_file_name_strips_paths_and_controls() {
        assert_eq!(sanitize_file_name("../evil.txt"), "evil.txt");
        assert_eq!(sanitize_file_name("a\\b.png"), "a_b.png");
        assert_eq!(sanitize_file_name(".."), "file");
        assert_eq!(sanitize_file_name(""), "file");
    }
}
