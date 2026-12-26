//! Bidirectional handoff commands: push a local chat to cloud / pull a cloud
//! chat back to the desktop, streaming files with SHA-256 verification.

use std::path::PathBuf;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use agentchat_core::protocol::{
    CreateHandoffResponse, HandoffCommitResponse, HandoffManifest, Transcript, TranscriptFileRef,
    TranscriptToolCall,
};
use agentchat_core::store::{now_iso, LocalHandoffRecord, LocalStore};
use agentchat_core::sync::{import_handoff_files, scan_workspace, sha256_file};
use agentchat_core::tools::Workspace;

use crate::api::{api_call, current_auth, streaming_http_client, trim_base, ApiResponse};
use crate::runtime::urlencode_path;
use crate::state::AppState;

fn error_message(res: &ApiResponse) -> String {
    res.body
        .pointer("/error/message")
        .and_then(|v| v.as_str())
        .unwrap_or("Handoff request failed")
        .to_string()
}

fn empty_transcript() -> Transcript {
    Transcript {
        version: 1,
        chat_id: None,
        title: None,
        model: None,
        mode: None,
        files: None,
        messages: vec![],
        exported_at: now_iso(),
        metadata: None,
    }
}

fn emit_handoff(app: &AppHandle, payload: Value) {
    let _ = app.emit("handoff://updated", payload);
}

fn save_handoff(
    store: &LocalStore,
    id: &str,
    direction: &str,
    local_chat_id: &str,
    cloud_chat_id: Option<&str>,
    status: &str,
    idempotency_key: &str,
    manifest: &HandoffManifest,
    auto_continue: bool,
    resume_instruction: Option<&str>,
    error: Option<&str>,
    created_at: &str,
) {
    let record = LocalHandoffRecord {
        id: id.to_string(),
        direction: direction.to_string(),
        local_chat_id: local_chat_id.to_string(),
        chat_id: cloud_chat_id.map(|s| s.to_string()),
        status: status.to_string(),
        idempotency_key: idempotency_key.to_string(),
        manifest: manifest.clone(),
        auto_continue,
        resume_instruction: resume_instruction.map(|s| s.to_string()),
        error: error.map(|s| s.to_string()),
        created_at: created_at.to_string(),
        updated_at: now_iso(),
    };
    let _ = store.save_handoff(&record);
}

async fn abort_server_handoff(state: &AppState, handoff_id: &str) {
    let _ = api_call(
        state,
        "POST",
        &format!("/api/native/v1/handoffs/{handoff_id}/abort"),
        Some(json!({})),
    )
    .await;
}

/// Stream a local file to the server's handoff upload endpoint.
async fn upload_handoff_files(
    state: &AppState,
    handoff_id: &str,
    workspace_root: &PathBuf,
    manifest: &HandoffManifest,
) -> Result<(), String> {
    let auth = current_auth(state).await?;
    let base = trim_base(&auth.base_url);
    for file in &manifest.files {
        let rel = Workspace::safe_relative(&file.path)?;
        let src = workspace_root.join(&rel);
        let handle = tokio::fs::File::open(&src)
            .await
            .map_err(|e| format!("open {}: {e}", file.path))?;
        let stream = tokio_util::io::ReaderStream::new(handle);
        let body = reqwest::Body::wrap_stream(stream);
        let mut url = format!(
            "{base}/api/native/v1/handoffs/{handoff_id}/files?path={}",
            urlencode_path(&file.path)
        );
        if let Some(sha) = &file.sha256 {
            url.push_str(&format!("&sha256={sha}"));
        }
        let res = streaming_http_client()?
            .put(url)
            .header("x-agentchat-protocol", "1")
            .header("Content-Type", "application/octet-stream")
            .bearer_auth(&auth.access_token)
            .body(body)
            .send()
            .await
            .map_err(|e| format!("upload {}: {e}", file.path))?;
        let status = res.status().as_u16();
        if status >= 400 {
            let body: Value = res.json().await.unwrap_or(Value::Null);
            let msg = body
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("upload failed");
            return Err(format!("{msg} (status {status})"));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn local_handoff_push(
    app: AppHandle,
    state: State<'_, AppState>,
    chat_id: String,
    auto_continue: Option<bool>,
    resume_instruction: Option<String>,
) -> Result<Value, String> {
    if state.runs.lock().unwrap().contains_key(&chat_id) {
        return Err("A local run is active for this chat. Stop it before pushing.".into());
    }
    let chat = {
        let store = state.store.lock().unwrap();
        store
            .get_chat(&chat_id)?
            .ok_or_else(|| "Chat not found".to_string())?
    };
    let workspace = Workspace::new(state.workspace_dir(&chat_id))?;
    let manifest = scan_workspace(&workspace, 5000, 2 * 1024 * 1024 * 1024)?;
    let file_refs: Vec<TranscriptFileRef> = manifest
        .files
        .iter()
        .map(|f| TranscriptFileRef {
            path: f.path.clone(),
            kind: Some(
                if f.path.starts_with("output/") {
                    "output".into()
                } else if f.path.starts_with("temp/") {
                    "temp".into()
                } else {
                    "upload".into()
                },
            ),
            size: Some(f.size),
            mime_type: f.mime_type.clone(),
            sha256: f.sha256.clone(),
            missing: None,
        })
        .collect();
    let transcript = {
        let store = state.store.lock().unwrap();
        store.chat_transcript(&chat_id, file_refs)?
    };
    let idempotency_key = uuid::Uuid::new_v4().to_string();
    let auto = auto_continue.unwrap_or(false);
    let mut payload = json!({
        "direction": "to_cloud",
        "localChatId": chat_id,
        "idempotencyKey": idempotency_key,
        "manifest": manifest,
        "transcript": transcript,
        "autoContinue": auto,
        "title": chat.title,
        "model": chat.model,
    });
    if let Some(instruction) = &resume_instruction {
        if !instruction.trim().is_empty() {
            payload["resumeInstruction"] = json!(instruction);
        }
    }
    let res = api_call(&state, "POST", "/api/native/v1/handoffs", Some(payload)).await?;
    if res.status >= 400 {
        return Err(error_message(&res));
    }
    let created: CreateHandoffResponse = serde_json::from_value(res.body.clone())
        .map_err(|e| format!("decode handoff response: {e}"))?;
    let created_at = created.handoff.created_at.clone();
    {
        let store = state.store.lock().unwrap();
        save_handoff(
            &store,
            &created.handoff.id,
            "to_cloud",
            &chat_id,
            created.handoff.chat_id.as_deref(),
            "uploading",
            &idempotency_key,
            &manifest,
            auto,
            resume_instruction.as_deref(),
            None,
            &created_at,
        );
    }
    emit_handoff(&app, json!({"handoff": created.handoff, "chatId": chat_id}));

    if let Err(err) = upload_handoff_files(
        &state,
        &created.handoff.id,
        &workspace.root,
        &manifest,
    )
    .await
    {
        abort_server_handoff(&state, &created.handoff.id).await;
        {
            let store = state.store.lock().unwrap();
            save_handoff(
                &store,
                &created.handoff.id,
                "to_cloud",
                &chat_id,
                None,
                "aborted",
                &idempotency_key,
                &manifest,
                auto,
                resume_instruction.as_deref(),
                Some(&err),
                &created_at,
            );
        }
        emit_handoff(
            &app,
            json!({"handoffId": created.handoff.id, "status": "aborted", "error": err}),
        );
        return Err(err);
    }

    let commit_body = json!({});
    let committed = api_call(
        &state,
        "POST",
        &format!("/api/native/v1/handoffs/{}/commit", created.handoff.id),
        Some(commit_body),
    )
    .await?;
    if committed.status >= 400 {
        let err = error_message(&committed);
        abort_server_handoff(&state, &created.handoff.id).await;
        {
            let store = state.store.lock().unwrap();
            save_handoff(
                &store,
                &created.handoff.id,
                "to_cloud",
                &chat_id,
                None,
                "aborted",
                &idempotency_key,
                &manifest,
                auto,
                resume_instruction.as_deref(),
                Some(&err),
                &created_at,
            );
        }
        emit_handoff(
            &app,
            json!({"handoffId": created.handoff.id, "status": "aborted", "error": err}),
        );
        return Err(err);
    }
    let commit_response: HandoffCommitResponse = serde_json::from_value(committed.body.clone())
        .map_err(|e| format!("decode handoff commit: {e}"))?;
    let cloud_chat_id = commit_response.chat_id;
    {
        let store = state.store.lock().unwrap();
        store.update_chat(
            &chat_id,
            None,
            None,
            Some("cloud"),
            Some("migrating"),
            Some(cloud_chat_id.as_deref()),
            None,
            None,
            None,
            None,
        )?;
        save_handoff(
            &store,
            &created.handoff.id,
            "to_cloud",
            &chat_id,
            cloud_chat_id.as_deref(),
            "completed",
            &idempotency_key,
            &manifest,
            auto,
            resume_instruction.as_deref(),
            None,
            &created_at,
        );
    }
    emit_handoff(
        &app,
        json!({"handoffId": created.handoff.id, "status": "completed", "chatId": chat_id, "cloudChatId": cloud_chat_id}),
    );
    Ok(json!({"ok": true, "handoffId": created.handoff.id, "cloudChatId": cloud_chat_id}))
}

/// Download the files of a to_desktop handoff into the local handoff staging dir.
async fn download_handoff_files(
    state: &AppState,
    handoff_id: &str,
    manifest: &HandoffManifest,
) -> Result<PathBuf, String> {
    let auth = current_auth(state).await?;
    let base = trim_base(&auth.base_url);
    let staging_root = state.handoff_dir(handoff_id).join("files");
    tokio::fs::create_dir_all(&staging_root)
        .await
        .map_err(|e| format!("create staging: {e}"))?;
    for file in &manifest.files {
        let rel = Workspace::safe_relative(&file.path)?;
        let url = format!(
            "{base}/api/native/v1/handoffs/{handoff_id}/files?path={}",
            urlencode_path(&file.path)
        );
        let res = streaming_http_client()?
            .get(url)
            .header("x-agentchat-protocol", "1")
            .bearer_auth(&auth.access_token)
            .send()
            .await
            .map_err(|e| format!("download {}: {e}", file.path))?;
        if !res.status().is_success() {
            return Err(format!(
                "download {} failed ({})",
                file.path,
                res.status().as_u16()
            ));
        }
        let target = staging_root.join(&rel);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| e.to_string())?;
        }
        let tmp = target.with_file_name(format!(
            ".{}.{}.part",
            target.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
            uuid::Uuid::new_v4()
        ));
        let mut out = tokio::fs::File::create(&tmp)
            .await
            .map_err(|e| format!("create {}: {e}", tmp.display()))?;
        use tokio::io::AsyncWriteExt;
        let mut written: u64 = 0;
        let mut stream = res.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("stream {}: {e}", file.path))?;
            written += bytes.len() as u64;
            out.write_all(&bytes).await.map_err(|e| e.to_string())?;
        }
        out.flush().await.map_err(|e| e.to_string())?;
        drop(out);
        if written != file.size {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(format!(
                "downloaded size mismatch for {} ({} != {})",
                file.path, written, file.size
            ));
        }
        if let Some(expected) = &file.sha256 {
            let (_, actual) = sha256_file(&tmp)?;
            if expected.to_lowercase() != actual {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(format!("downloaded sha256 mismatch for {}", file.path));
            }
        }
        tokio::fs::rename(&tmp, &target)
            .await
            .map_err(|e| format!("finalize {}: {e}", file.path))?;
    }
    Ok(staging_root)
}

#[tauri::command]
pub async fn local_handoff_pull(
    app: AppHandle,
    state: State<'_, AppState>,
    cloud_chat_id: String,
    local_chat_id: Option<String>,
    auto_continue: Option<bool>,
) -> Result<Value, String> {
    // Resolve or create the local target chat.
    let local_id = {
        let store = state.store.lock().unwrap();
        if let Some(id) = local_chat_id.filter(|s| !s.trim().is_empty()) {
            if store.get_chat(&id)?.is_none() {
                return Err("Local chat not found.".into());
            }
            id
        } else {
            let existing = store
                .list_chats(true)?
                .into_iter()
                .find(|c| c.cloud_chat_id.as_deref() == Some(cloud_chat_id.as_str()));
            match existing {
                Some(c) => c.id,
                None => {
                    let settings = state.settings_snapshot();
                    let model = state
                        .bootstrap
                        .lock()
                        .unwrap()
                        .default_model
                        .clone()
                        .unwrap_or(settings.default_model.clone());
                    let created = store.create_chat("Imported from cloud", &model, "cloud", &settings.permission_mode)?;
                    store.update_chat(
                        &created.id,
                        None,
                        None,
                        None,
                        None,
                        Some(Some(&cloud_chat_id)),
                        None,
                        None,
                        None,
                        None,
                    )?;
                    created.id
                }
            }
        }
    };

    let idempotency_key = uuid::Uuid::new_v4().to_string();
    let auto = auto_continue.unwrap_or(false);
    if state.runs.lock().unwrap().contains_key(&local_id) {
        return Err("A local run is active for this chat. Stop it before pulling.".into());
    }
    let payload = json!({
        "direction": "to_desktop",
        "localChatId": local_id,
        "existingChatId": cloud_chat_id,
        "idempotencyKey": idempotency_key,
        "manifest": {"files": [], "totalBytes": 0},
        "transcript": empty_transcript(),
        "autoContinue": auto,
    });
    let res = api_call(&state, "POST", "/api/native/v1/handoffs", Some(payload)).await?;
    if res.status >= 400 {
        return Err(error_message(&res));
    }
    let created: CreateHandoffResponse = serde_json::from_value(res.body.clone())
        .map_err(|e| format!("decode handoff: {e}"))?;
    let manifest = created.handoff.manifest.clone();
    let created_at = created.handoff.created_at.clone();
    let existing_chat = created.existing_chat.clone();
    {
        let store = state.store.lock().unwrap();
        save_handoff(
            &store,
            &created.handoff.id,
            "to_desktop",
            &local_id,
            Some(&cloud_chat_id),
            "uploading",
            &idempotency_key,
            &manifest,
            auto,
            None,
            None,
            &created_at,
        );
    }
    emit_handoff(&app, json!({"handoff": created.handoff, "chatId": local_id}));

    let staging_root = match download_handoff_files(&state, &created.handoff.id, &manifest).await {
        Ok(path) => path,
        Err(err) => {
            abort_server_handoff(&state, &created.handoff.id).await;
            {
                let store = state.store.lock().unwrap();
                save_handoff(
                    &store,
                    &created.handoff.id,
                    "to_desktop",
                    &local_id,
                    Some(&cloud_chat_id),
                    "aborted",
                    &idempotency_key,
                    &manifest,
                    auto,
                    None,
                    Some(&err),
                    &created_at,
                );
            }
            emit_handoff(
                &app,
                json!({"handoffId": created.handoff.id, "status": "aborted", "error": err}),
            );
            return Err(err);
        }
    };

    let commit = api_call(
        &state,
        "POST",
        &format!("/api/native/v1/handoffs/{}/commit", created.handoff.id),
        Some(json!({})),
    )
    .await?;
    if commit.status >= 400 {
        let err = error_message(&commit);
        abort_server_handoff(&state, &created.handoff.id).await;
        {
            let store = state.store.lock().unwrap();
            save_handoff(
                &store,
                &created.handoff.id,
                "to_desktop",
                &local_id,
                Some(&cloud_chat_id),
                "aborted",
                &idempotency_key,
                &manifest,
                auto,
                None,
                Some(&err),
                &created_at,
            );
        }
        emit_handoff(
            &app,
            json!({"handoffId": created.handoff.id, "status": "aborted", "error": err}),
        );
        return Err(err);
    }

    let workspace = Workspace::new(state.workspace_dir(&local_id))?;
    workspace.clear_contents()?;
    let imported = match import_handoff_files(&staging_root, &workspace, &manifest) {
        Ok(files) => files,
        Err(err) => {
            let store = state.store.lock().unwrap();
            save_handoff(
                &store,
                &created.handoff.id,
                "to_desktop",
                &local_id,
                Some(&cloud_chat_id),
                "aborted",
                &idempotency_key,
                &manifest,
                auto,
                None,
                Some(&err),
                &created_at,
            );
            drop(store);
            emit_handoff(
                &app,
                json!({"handoffId": created.handoff.id, "status": "aborted", "error": err}),
            );
            return Err(err);
        }
    };
    let _ = tokio::fs::remove_dir_all(state.handoff_dir(&created.handoff.id)).await;
    let transcript: Option<Transcript> = existing_chat
        .as_ref()
        .and_then(|c| c.get("transcript").cloned())
        .and_then(|v| serde_json::from_value(v).ok());
    let title = existing_chat
        .as_ref()
        .and_then(|c| c.get("title").and_then(|v| v.as_str()))
        .map(|s| s.to_string());
    let model = existing_chat
        .as_ref()
        .and_then(|c| c.get("model").and_then(|v| v.as_str()))
        .map(|s| s.to_string());

    let message_count = {
        let store = state.store.lock().unwrap();
        store.clear_messages(&local_id)?;
        let mut count = 0u32;
        if let Some(t) = &transcript {
            for m in &t.messages {
                if m.hidden == Some(true) || m.role == "tool" {
                    continue;
                }
                let tool_calls: Vec<TranscriptToolCall> = m.tool_calls.clone().unwrap_or_default();
                store.append_message(
                    &local_id,
                    &m.role,
                    &m.content,
                    m.reasoning.as_deref(),
                    m.reasoning_segments.as_deref().unwrap_or(&[]),
                    m.content_segments.as_deref().unwrap_or(&[]),
                    m.tool_payload.as_deref(),
                    &tool_calls,
                    m.usage.as_ref(),
                    false,
                )?;
                count += 1;
            }
        }
        store.update_chat(
            &local_id,
            title.as_deref(),
            model.as_deref(),
            Some("local"),
            Some("local"),
            Some(Some(&cloud_chat_id)),
            None,
            None,
            None,
            None,
        )?;
        save_handoff(
            &store,
            &created.handoff.id,
            "to_desktop",
            &local_id,
            Some(&cloud_chat_id),
            "completed",
            &idempotency_key,
            &manifest,
            auto,
            None,
            None,
            &created_at,
        );
        count
    };
    emit_handoff(
        &app,
        json!({
            "handoffId": created.handoff.id,
            "status": "completed",
            "chatId": local_id,
            "cloudChatId": cloud_chat_id,
            "messageCount": message_count,
            "importedFiles": imported
        }),
    );
    Ok(json!({
        "ok": true,
        "handoffId": created.handoff.id,
        "localChatId": local_id,
        "messageCount": message_count,
        "importedFiles": imported
    }))
}
