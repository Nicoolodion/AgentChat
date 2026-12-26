//! HTTP helpers for the native API: auth, cloud REST proxy, SSE fan-out,
//! attachments and raw file downloads/uploads.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use agentchat_core::protocol::{
    NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION,
};

use crate::state::{platform_name, AppState, StoredAuth, APP_VERSION};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiResponse {
    pub status: u16,
    pub body: Value,
}

pub fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Client for streaming/large transfers: no total-request timeout (SSE
/// connections stay open for minutes), only a bounded connect timeout.
pub fn streaming_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

pub fn trim_base(base: &str) -> String {
    base.trim().trim_end_matches('/').to_string()
}

pub fn validate_native_path(path: &str) -> Result<(), String> {
    if !(path == "/api/native/v1" || path.starts_with("/api/native/v1/")) {
        return Err("Refusing to call a non-native API path".into());
    }
    if path.split('/').any(|segment| segment == "..") {
        return Err("Refusing a native API path with traversal".into());
    }
    Ok(())
}

fn with_protocol(req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    req.header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
        .header("Accept", "application/json")
}

fn auth_snapshot(state: &AppState) -> Result<StoredAuth, String> {
    state.sync_auth_from_disk();
    state
        .auth
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Not signed in".to_string())
}

fn emit_signed_out_if_needed(app: &AppHandle, state: &AppState, reason: &str) {
    if state.auth.lock().unwrap().is_none() {
        let _ = app.emit("auth://signed-out", json!({"reason": reason}));
    }
}

async fn refresh_auth_locked(
    state: &AppState,
    current: StoredAuth,
) -> Result<StoredAuth, String> {
    let url = format!("{}/api/native/v1/auth/refresh", trim_base(&current.base_url));
    let res = with_protocol(http_client()?.post(url).json(&json!({"refreshToken": current.refresh_token})))
        .send()
        .await
        .map_err(|e| format!("refresh request failed: {e}"))?;
    let status = res.status().as_u16();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if status >= 400 {
        let code = body
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(|c| c.as_str())
            .unwrap_or("unauthorized");
        if status == 401
            && (code == "token_revoked" || code == "token_expired" || code == "unauthorized")
        {
            state.save_auth(None)?;
            return Err("Session revoked. Please sign in again.".into());
        }
        return Err(body
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("Token refresh failed")
            .to_string());
    }
    let tokens = body.get("tokens").cloned().unwrap_or(Value::Null);
    let mut next = current;
    if let Some(t) = tokens.get("accessToken").and_then(|v| v.as_str()) {
        next.access_token = t.to_string();
    }
    if let Some(t) = tokens.get("refreshToken").and_then(|v| v.as_str()) {
        next.refresh_token = t.to_string();
    }
    if let Some(t) = tokens.get("accessExpiresAt").and_then(|v| v.as_str()) {
        next.access_expires_at = t.to_string();
    }
    if let Some(t) = tokens.get("refreshExpiresAt").and_then(|v| v.as_str()) {
        next.refresh_expires_at = t.to_string();
    }
    state.save_auth(Some(&next))?;
    Ok(next)
}

/// Forced refresh (auth_refresh command), serialized against all other refreshes.
pub async fn refresh_auth(state: &AppState) -> Result<StoredAuth, String> {
    let _guard = state.refresh_lock.lock().await;
    let current = auth_snapshot(state)?;
    refresh_auth_locked(state, current).await
}

/// Refresh only when the stored access token is (nearly) expired, re-checking
/// after acquiring the lock so concurrent callers do not replay a rotated
/// single-use refresh token.
pub async fn ensure_fresh_auth(state: &AppState) -> Result<StoredAuth, String> {
    let auth = auth_snapshot(state)?;
    if !access_token_expiring(&auth.access_expires_at) {
        return Ok(auth);
    }
    let _guard = state.refresh_lock.lock().await;
    let current = auth_snapshot(state)?;
    if !access_token_expiring(&current.access_expires_at) {
        return Ok(current);
    }
    refresh_auth_locked(state, current).await
}

/// After a 401, reuse a newer token if another request rotated it; otherwise
/// force a serialized refresh.
async fn refresh_after_401(state: &AppState, used_token: &str) -> Result<StoredAuth, String> {
    let _guard = state.refresh_lock.lock().await;
    let current = auth_snapshot(state)?;
    if current.access_token != used_token
        && !access_token_expiring(&current.access_expires_at)
    {
        return Ok(current);
    }
    refresh_auth_locked(state, current).await
}

pub fn access_token_expiring(iso: &str) -> bool {
    // Lightweight ISO-8601 UTC parsing: YYYY-MM-DDTHH:MM:SS(.sss)Z
    let bytes = iso.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    let parse = |a: usize, b: usize| -> i64 {
        std::str::from_utf8(&bytes[a..b])
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0)
    };
    let year = parse(0, 4);
    let month = parse(5, 7);
    let day = parse(8, 10);
    let hour = parse(11, 13);
    let min = parse(14, 16);
    let sec = parse(17, 19);
    let days = days_from_civil(year, month.max(1) as u32, day.max(1) as u32);
    let epoch = days * 86_400 + hour * 3600 + min * 60 + sec;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Refresh 30 seconds early.
    epoch <= now + 30
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp as u64 + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

pub async fn current_auth(state: &AppState) -> Result<StoredAuth, String> {
    ensure_fresh_auth(state).await
}

/// Perform an authenticated native API JSON request, refreshing once on 401.
pub async fn api_call(
    state: &AppState,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<ApiResponse, String> {
    validate_native_path(path)?;
    let mut auth = current_auth(state).await?;
    for attempt in 0..2 {
        let url = format!("{}{}", trim_base(&auth.base_url), path);
        let client = http_client()?;
        let mut req = match method.to_uppercase().as_str() {
            "GET" => client.get(url),
            "POST" => client.post(url),
            "PUT" => client.put(url),
            "PATCH" => client.patch(url),
            "DELETE" => client.delete(url),
            other => return Err(format!("unsupported method {other}")),
        };
        req = with_protocol(req).bearer_auth(&auth.access_token);
        if let Some(b) = &body {
            req = req
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(b).map_err(|e| e.to_string())?);
        }
        let res = req.send().await.map_err(|e| format!("request failed: {e}"))?;
        let status = res.status().as_u16();
        let parsed: Value = res.json().await.unwrap_or(Value::Null);
        if status == 401 && attempt == 0 {
            let code = parsed
                .get("error")
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_str())
                .unwrap_or("");
            if matches!(code, "token_expired" | "token_revoked" | "unauthorized") {
                auth = refresh_after_401(state, &auth.access_token).await?;
                continue;
            }
        }
        return Ok(ApiResponse {
            status,
            body: parsed,
        });
    }
    Err("Request failed after token refresh".into())
}

fn emit_sse(app: &AppHandle, request_id: &str, event: &str, data: Value) {
    let _ = app.emit(
        "cloud://sse",
        json!({"requestId": request_id, "type": event, "data": data}),
    );
}

fn parse_sse_frames(buffer: &mut Vec<u8>, mut on_frame: impl FnMut(String, Value)) {
    loop {
        let Some(pos) = find_double_newline(buffer) else {
            return;
        };
        let frame_bytes: Vec<u8> = buffer.drain(..pos + 2).collect();
        let frame = String::from_utf8_lossy(&frame_bytes[..pos]).to_string();
        let mut event = "message".to_string();
        let mut data_lines: Vec<String> = Vec::new();
        for line in frame.lines() {
            let line = line.trim_end_matches('\r');
            if line.starts_with(':') || line.is_empty() {
                continue;
            }
            if let Some(rest) = line.strip_prefix("event:") {
                event = rest.trim().to_string();
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start().to_string());
            }
        }
        if data_lines.is_empty() {
            continue;
        }
        let raw = data_lines.join("\n");
        let data = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw));
        on_frame(event, data);
    }
}

fn find_double_newline(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\n\n")
}

/// Generic streaming SSE consumer for cloud-mode and events-inbox endpoints.
async fn run_sse(
    app: AppHandle,
    state: &AppState,
    request_id: String,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<(), String> {
    validate_native_path(path)?;
    let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    state
        .sse_cancels
        .lock()
        .unwrap()
        .insert(request_id.clone(), cancel_flag.clone());
    let mut auth = match current_auth(state).await {
        Ok(a) => a,
        Err(e) => {
            emit_sse(&app, &request_id, "__error", json!({"message": e}));
            emit_signed_out_if_needed(&app, state, &e);
            state.sse_cancels.lock().unwrap().remove(&request_id);
            emit_sse(&app, &request_id, "__end", json!({}));
            return Ok(());
        }
    };
    let empty = json!({});
    let body_bytes = if method == "GET" {
        None
    } else {
        Some(
            serde_json::to_vec(body.as_ref().unwrap_or(&empty))
                .map_err(|e| e.to_string())?,
        )
    };
    let client = streaming_http_client()?;
    let mut attempt = 0;
    let res = loop {
        if cancel_flag.load(Ordering::Relaxed) {
            state.sse_cancels.lock().unwrap().remove(&request_id);
            emit_sse(&app, &request_id, "__end", json!({}));
            return Ok(());
        }
        let url = format!("{}{}", trim_base(&auth.base_url), path);
        let mut req = if method == "GET" {
            client.get(url)
        } else {
            client
                .post(url)
                .header("Content-Type", "application/json")
                .body(body_bytes.clone().unwrap_or_default())
        };
        req = with_protocol(req)
            .bearer_auth(&auth.access_token)
            .header("Accept", "text/event-stream");
        let res = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                emit_sse(
                    &app,
                    &request_id,
                    "__error",
                    json!({"message": format!("request failed: {e}")}),
                );
                state.sse_cancels.lock().unwrap().remove(&request_id);
                emit_sse(&app, &request_id, "__end", json!({}));
                return Ok(());
            }
        };
        let status = res.status().as_u16();
        if status == 401 && attempt == 0 {
            let parsed: Value = res.json().await.unwrap_or(Value::Null);
            let code = parsed
                .pointer("/error/code")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if matches!(code, "token_expired" | "token_revoked" | "unauthorized") {
                attempt = 1;
                match refresh_after_401(state, &auth.access_token).await {
                    Ok(next) => {
                        auth = next;
                        continue;
                    }
                    Err(e) => {
                        emit_sse(&app, &request_id, "__error", json!({"message": e}));
                        emit_signed_out_if_needed(&app, state, &e);
                        state.sse_cancels.lock().unwrap().remove(&request_id);
                        emit_sse(&app, &request_id, "__end", json!({}));
                        return Ok(());
                    }
                }
            }
            emit_sse(
                &app,
                &request_id,
                "__error",
                json!({"status": status, "error": parsed}),
            );
            state.sse_cancels.lock().unwrap().remove(&request_id);
            emit_sse(&app, &request_id, "__end", json!({}));
            return Ok(());
        }
        break res;
    };
    let status = res.status().as_u16();
    if status >= 400 {
        let parsed: Value = res.json().await.unwrap_or(Value::Null);
        emit_sse(
            &app,
            &request_id,
            "__error",
            json!({"status": status, "error": parsed}),
        );
        state.sse_cancels.lock().unwrap().remove(&request_id);
        emit_sse(&app, &request_id, "__end", json!({}));
        return Ok(());
    }
    let mut stream = res.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(item) = stream.next().await {
        if cancel_flag.load(Ordering::Relaxed) {
            break;
        }
        match item {
            Ok(bytes) => {
                buffer.extend_from_slice(&bytes);
                parse_sse_frames(&mut buffer, |event, data| {
                    emit_sse(&app, &request_id, &event, data);
                });
            }
            Err(e) => {
                emit_sse(&app, &request_id, "__error", json!({"message": format!("stream error: {e}")}));
                break;
            }
        }
    }
    state.sse_cancels.lock().unwrap().remove(&request_id);
    emit_sse(&app, &request_id, "__end", json!({}));
    Ok(())
}

#[tauri::command]
pub async fn cloud_sse_post(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    path: String,
    body: Value,
) -> Result<(), String> {
    run_sse(app, &state, request_id, "POST", &path, Some(body)).await
}

#[tauri::command]
pub async fn cloud_sse_get(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    path: String,
) -> Result<(), String> {
    run_sse(app, &state, request_id, "GET", &path, None).await
}

#[tauri::command]
pub fn cloud_sse_cancel(state: State<'_, AppState>, request_id: String) -> Result<(), String> {
    if let Some(flag) = state.sse_cancels.lock().unwrap().get(&request_id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn cloud_api(
    app: AppHandle,
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<ApiResponse, String> {
    match api_call(&state, &method, &path, body).await {
        Ok(res) => Ok(res),
        Err(e) => {
            emit_signed_out_if_needed(&app, &state, &e);
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn auth_login(
    state: State<'_, AppState>,
    base_url: String,
    username: String,
    password: String,
) -> Result<StoredAuth, String> {
    let base = trim_base(&base_url);
    if base.is_empty() {
        return Err("Server URL is required.".into());
    }
    let mut settings = state.settings_snapshot();
    if settings.device_name.trim().is_empty() {
        settings.device_name = crate::state::hostname();
    }
    settings.device_name = settings.device_name.trim().chars().take(80).collect();
    let payload = json!({
        "username": username,
        "password": password,
        "installId": settings.install_id,
        "deviceName": settings.device_name,
        "platform": platform_name(),
        "appVersion": APP_VERSION,
    });
    let url = format!("{base}/api/native/v1/auth/login");
    let res = with_protocol(http_client()?.post(url).json(&payload))
        .send()
        .await
        .map_err(|e| format!("login request failed: {e}"))?;
    let status = res.status().as_u16();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if status >= 400 {
        let msg = body
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("Login failed");
        return Err(msg.to_string());
    }
    let tokens = body.get("tokens").cloned().unwrap_or(Value::Null);
    let stored = StoredAuth {
        base_url: base,
        access_token: tokens
            .get("accessToken")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        refresh_token: tokens
            .get("refreshToken")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        access_expires_at: tokens
            .get("accessExpiresAt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        refresh_expires_at: tokens
            .get("refreshExpiresAt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        user_id: body
            .pointer("/user/id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        username: body
            .pointer("/user/username")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        is_admin: body
            .pointer("/user/isAdmin")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        device_id: body
            .pointer("/device/id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        install_id: settings.install_id.clone(),
        device_name: settings.device_name.clone(),
        app_version: APP_VERSION.into(),
    };
    let mut next_settings = settings;
    next_settings.base_url = trim_base(&base_url);
    state.persist_settings(&next_settings)?;
    state.save_auth(Some(&stored))?;
    Ok(stored)
}

#[tauri::command]
pub async fn auth_refresh(state: State<'_, AppState>) -> Result<StoredAuth, String> {
    let next = refresh_auth(&state).await?;
    Ok(next)
}

#[tauri::command]
pub async fn auth_logout(state: State<'_, AppState>) -> Result<(), String> {
    let auth = state.auth.lock().unwrap().clone();
    if let Some(a) = auth {
        let url = format!("{}/api/native/v1/auth/logout", trim_base(&a.base_url));
        let _ = with_protocol(http_client()?.post(url).bearer_auth(&a.access_token))
            .send()
            .await;
    }
    state.save_auth(None)?;
    Ok(())
}

#[tauri::command]
pub async fn bootstrap_get(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let res = match api_call(&state, "GET", "/api/native/v1/bootstrap", None).await {
        Ok(r) => r,
        Err(e) => {
            emit_signed_out_if_needed(&app, &state, &e);
            return Err(e);
        }
    };
    if res.status >= 400 {
        let msg = res
            .body
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("Bootstrap failed");
        return Err(msg.to_string());
    }
    let policy: Option<agentchat_core::protocol::DesktopPolicy> =
        serde_json::from_value(res.body.get("policy").cloned().unwrap_or(Value::Null)).ok();
    let capabilities: Option<agentchat_core::protocol::NativeCapabilities> =
        serde_json::from_value(res.body.get("capabilities").cloned().unwrap_or(Value::Null)).ok();
    let cached = crate::state::CachedBootstrap {
        policy,
        capabilities,
        default_model: res
            .body
            .get("defaultModel")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        title_model: res
            .body
            .get("titleModel")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        allowed_modes: res
            .body
            .pointer("/native/allowedModes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            }),
        min_app_version: res
            .body
            .get("minAppVersion")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    };
    let _ = state.save_bootstrap(cached);
    Ok(res.body)
}

pub async fn upload_attachments(
    state: &AppState,
    files: Vec<(String, String, Vec<u8>)>,
) -> Result<Vec<Value>, String> {
    let auth = current_auth(state).await?;
    let mut form = reqwest::multipart::Form::new();
    for (file_name, mime, bytes) in files {
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(file_name)
            .mime_str(&mime)
            .map_err(|e| format!("attachment mime: {e}"))?;
        form = form.part("files", part);
    }
    let url = format!(
        "{}/api/native/v1/attachments",
        trim_base(&auth.base_url)
    );
    let res = with_protocol(
        streaming_http_client()?
            .post(url)
            .bearer_auth(&auth.access_token)
            .multipart(form),
    )
    .send()
    .await
    .map_err(|e| format!("upload failed: {e}"))?;
    let status = res.status().as_u16();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if status >= 400 {
        return Err(body
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("Attachment upload failed")
            .to_string());
    }
    Ok(body
        .get("attachments")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
pub async fn cloud_attachment_upload(
    state: State<'_, AppState>,
    file_paths: Vec<String>,
) -> Result<Vec<Value>, String> {
    let mut files = Vec::new();
    for path in file_paths {
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|e| format!("read {path}: {e}"))?;
        let file_name = std::path::Path::new(&path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let mime = agentchat_core::sync::guess_mime(std::path::Path::new(&path))
            .unwrap_or_else(|| "application/octet-stream".to_string());
        files.push((file_name, mime, bytes));
    }
    upload_attachments(&state, files).await
}

#[tauri::command]
pub async fn cloud_attachment_read(
    state: State<'_, AppState>,
    attachment_id: String,
) -> Result<Value, String> {
    if attachment_id.is_empty()
        || !attachment_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Invalid attachment id".into());
    }
    let auth = current_auth(&state).await?;
    let url = format!(
        "{}{}",
        trim_base(&auth.base_url),
        format!("/api/native/v1/attachments/{attachment_id}/download")
    );
    let res = with_protocol(streaming_http_client()?.get(url).bearer_auth(&auth.access_token))
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("download failed ({})", res.status().as_u16()));
    }
    let mime = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or(v).trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let bytes = res.bytes().await.map_err(|e| format!("read attachment: {e}"))?;
    Ok(json!({
        "id": attachment_id,
        "mimeType": mime,
        "size": bytes.len(),
        "base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
    }))
}

#[tauri::command]
pub async fn cloud_attachment_download(
    state: State<'_, AppState>,
    attachment_id: String,
    dest_path: String,
) -> Result<String, String> {
    if attachment_id.is_empty()
        || !attachment_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Invalid attachment id".into());
    }
    let auth = current_auth(&state).await?;
    let url = format!(
        "{}/api/native/v1/attachments/{}/download",
        trim_base(&auth.base_url),
        attachment_id
    );
    let res = with_protocol(streaming_http_client()?.get(url).bearer_auth(&auth.access_token))
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("download failed ({})", res.status().as_u16()));
    }
    stream_response_to_file(res, &dest_path).await?;
    Ok(dest_path)
}

/// Download any authenticated native-API file path (artifact/workspace file).
#[tauri::command]
pub async fn cloud_download_file(
    state: State<'_, AppState>,
    path: String,
    dest_path: String,
) -> Result<String, String> {
    validate_native_path(&path)?;
    let auth = current_auth(&state).await?;
    let url = format!("{}{}", trim_base(&auth.base_url), path);
    let res = with_protocol(streaming_http_client()?.get(url).bearer_auth(&auth.access_token))
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("download failed ({})", res.status().as_u16()));
    }
    stream_response_to_file(res, &dest_path).await?;
    Ok(dest_path)
}

async fn stream_response_to_file(
    res: reqwest::Response,
    dest_path: &str,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let path = std::path::Path::new(dest_path);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("mkdir: {e}"))?;
    }
    let tmp = format!("{dest_path}.part-{}", uuid::Uuid::new_v4());
    let mut file = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| format!("write temp: {e}"))?;
    let mut stream = res.bytes_stream();
    while let Some(item) = stream.next().await {
        match item {
            Ok(bytes) => {
                if let Err(e) = file.write_all(&bytes).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(format!("write download: {e}"));
                }
            }
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(format!("download stream failed: {e}"));
            }
        }
    }
    if let Err(e) = file.flush().await {
        drop(file);
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(format!("download flush: {e}"));
    }
    drop(file);
    if let Err(e) = tokio::fs::rename(&tmp, path).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(format!("rename: {e}"));
    }
    Ok(())
}
