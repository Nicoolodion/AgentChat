//! Local agent runtime: blocking inference gateway SSE client, engine host,
//! cloud bridge tools, MCP clients, approvals and cancellation.

use std::collections::HashMap;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use reqwest::blocking::Client as BlockingClient;
use reqwest::Method;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};

use agentchat_core::checkpoint::CheckpointStore;
use agentchat_core::computer::{default_computer_backend, ComputerUseBackend};
use agentchat_core::engine::{
    run_turn, EngineEvent, EngineHost, ModelDelta, ModelGateway, ModelRequest, ModelResponse,
    TurnAttachment, TurnFailure, TurnInput,
};
use agentchat_core::mcp::{McpClient, McpServerConfig};
use agentchat_core::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionMode, PolicyCeiling, ToolRequest,
};
use agentchat_core::protocol::{TranscriptUsage, NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION};
use agentchat_core::store::now_iso;
use agentchat_core::tools::{LocalToolExecutor, ToolResult, Workspace};

const MAX_ATTACHMENT_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_IMAGE_BYTES: usize = 14 * 1024 * 1024;

use crate::api::api_call;
use crate::state::{AppState, RunControl, StoredAuth};

fn blocking_client() -> Result<BlockingClient, String> {
    BlockingClient::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Streaming uploads/downloads/inference can legitimately run for many
/// minutes; only bound connection establishment.
fn blocking_stream_client() -> Result<BlockingClient, String> {
    BlockingClient::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(3600))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

fn trim_base(base: &str) -> String {
    base.trim().trim_end_matches('/').to_string()
}

fn auth_snapshot(state: &AppState) -> Result<StoredAuth, String> {
    state.sync_auth_from_disk();
    state
        .auth
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Sign in to your AgentChat server first.".to_string())
}

fn acquire_refresh_lock_blocking(state: &AppState) -> tokio::sync::MutexGuard<'_, ()> {
    loop {
        match state.refresh_lock.try_lock() {
            Ok(guard) => return guard,
            Err(_) => std::thread::sleep(Duration::from_millis(25)),
        }
    }
}

fn blocking_refresh_locked(
    state: &AppState,
    current: StoredAuth,
) -> Result<StoredAuth, String> {
    let url = format!("{}/api/native/v1/auth/refresh", trim_base(&current.base_url));
    let res = blocking_client()?
        .post(url)
        .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
        .json(&json!({"refreshToken": current.refresh_token}))
        .send()
        .map_err(|e| format!("refresh failed: {e}"))?;
    let status = res.status().as_u16();
    let body: Value = res.json().unwrap_or(Value::Null);
    if status >= 400 {
        let code = body
            .pointer("/error/code")
            .and_then(|v| v.as_str())
            .unwrap_or("unauthorized");
        if status == 401
            && (code == "token_revoked" || code == "token_expired" || code == "unauthorized")
        {
            state.save_auth(None)?;
            return Err("Session revoked. Please sign in again.".into());
        }
        return Err(body
            .pointer("/error/message")
            .and_then(|v| v.as_str())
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

fn blocking_current_auth(state: &AppState) -> Result<StoredAuth, String> {
    let auth = auth_snapshot(state)?;
    if !crate::api::access_token_expiring(&auth.access_expires_at) {
        return Ok(auth);
    }
    let _guard = acquire_refresh_lock_blocking(state);
    let current = auth_snapshot(state)?;
    if !crate::api::access_token_expiring(&current.access_expires_at) {
        return Ok(current);
    }
    blocking_refresh_locked(state, current)
}

fn blocking_refresh_after_401(state: &AppState, used_token: &str) -> Result<StoredAuth, String> {
    let _guard = acquire_refresh_lock_blocking(state);
    let current = auth_snapshot(state)?;
    if current.access_token != used_token
        && !crate::api::access_token_expiring(&current.access_expires_at)
    {
        return Ok(current);
    }
    blocking_refresh_locked(state, current)
}

/// Blocking authenticated JSON call (used inside engine-blocking threads).
pub fn blocking_api(
    state: &AppState,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    crate::api::validate_native_path(path)?;
    let mut auth = blocking_current_auth(state)?;
    for attempt in 0..2 {
        let url = format!("{}{}", trim_base(&auth.base_url), path);
        let client = blocking_client()?;
        let mut req = client.request(method.clone(), url);
        req = req
            .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
            .header("Accept", "application/json")
            .bearer_auth(&auth.access_token);
        if let Some(b) = body {
            req = req
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(b).map_err(|e| e.to_string())?);
        }
        let res = req.send().map_err(|e| format!("request failed: {e}"))?;
        let status = res.status().as_u16();
        let parsed: Value = res.json().unwrap_or(Value::Null);
        if status == 401 && attempt == 0 {
            let code = parsed
                .pointer("/error/code")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if matches!(code, "token_expired" | "token_revoked" | "unauthorized") {
                auth = blocking_refresh_after_401(state, &auth.access_token)?;
                continue;
            }
        }
        if status >= 400 {
            let msg = parsed
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("API request failed");
            return Err(format!("{msg} (status {status})"));
        }
        return Ok(parsed);
    }
    Err("Request failed after token refresh".into())
}

// ── Inference gateway (blocking SSE) ─────────────────────────────────────────

pub struct GatewayModelGateway {
    pub chat_id: String,
    pub state: Arc<AppState>,
    pub abort: Arc<AtomicBool>,
}

fn send_inference_request(
    state: &AppState,
    chat_id: &str,
    abort: &AtomicBool,
    payload: &Value,
) -> Result<reqwest::blocking::Response, String> {
    let mut auth = blocking_current_auth(state)?;
    let mut refreshed = false;
    let mut transport_attempts = 0u32;
    loop {
        if abort.load(Ordering::Relaxed) {
            return Err("Run cancelled by user.".into());
        }
        let url = format!("{}/api/native/v1/inference/chat", trim_base(&auth.base_url));
        let sent = blocking_stream_client()?
            .post(url)
            .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
            .header("Accept", "text/event-stream")
            .header("x-session-id", chat_id)
            .bearer_auth(&auth.access_token)
            .json(payload)
            .send();
        let res = match sent {
            Ok(res) => res,
            Err(e) => {
                if abort.load(Ordering::Relaxed) {
                    return Err("Run cancelled by user.".into());
                }
                transport_attempts += 1;
                if transport_attempts < 3 {
                    std::thread::sleep(Duration::from_millis(400 * u64::from(transport_attempts)));
                    continue;
                }
                return Err(format!(
                    "inference request failed after {transport_attempts} attempts: {e}. Check the server URL/network and that the native API is enabled."
                ));
            }
        };
        let status = res.status().as_u16();
        if status == 401 && !refreshed {
            refreshed = true;
            let body: Value = res.json().unwrap_or(Value::Null);
            let code = body
                .pointer("/error/code")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if matches!(code, "token_expired" | "token_revoked" | "unauthorized") {
                auth = blocking_refresh_after_401(state, &auth.access_token)?;
                continue;
            }
            return Err(body
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("Inference request failed")
                .to_string());
        }
        if status >= 400 {
            let body: Value = res.json().unwrap_or(Value::Null);
            return Err(body
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("Inference request failed")
                .to_string());
        }
        return Ok(res);
    }
}
impl ModelGateway for GatewayModelGateway {
    fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String> {
        let mut stream = |_: ModelDelta| {};
        self.stream(request, &mut stream)
    }

    fn stream(
        &self,
        request: &ModelRequest,
        on_delta: &mut dyn FnMut(ModelDelta),
    ) -> Result<ModelResponse, String> {
        let mut payload = json!({
            "model": request.model,
            "messages": request.messages,
            "stream": true
        });
        if let Some(effort) = &request.reasoning_effort {
            if !effort.trim().is_empty() {
                payload["reasoning_effort"] = json!(effort);
            }
        }
        if !request.tools.is_empty() {
            payload["tools"] = json!(request.tools);
        }
        let res = send_inference_request(&self.state, &self.chat_id, &self.abort, &payload)?;

        let mut reader = std::io::BufReader::new(res);
        let mut event = String::new();
        let mut data_lines: Vec<String> = Vec::new();
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut provider_model: Option<String> = None;
        let mut finish_reason: Option<String> = None;
        let mut usage: Option<TranscriptUsage> = None;
        let mut tool_calls: Vec<agentchat_core::engine::EngineToolCall> = Vec::new();

        let handle_frame = |event: &str,
                            data: Value,
                            content: &mut String,
                            reasoning: &mut String,
                            provider_model: &mut Option<String>,
                            finish_reason: &mut Option<String>,
                            usage: &mut Option<TranscriptUsage>,
                            tool_calls: &mut Vec<agentchat_core::engine::EngineToolCall>,
                            on_delta: &mut dyn FnMut(ModelDelta)|
         -> Result<(), String> {
            match event {
                "start" => {}
                "content_delta" => {
                    if let Some(text) = data.get("text").and_then(|v| v.as_str()) {
                        if !text.is_empty() {
                            content.push_str(text);
                            on_delta(ModelDelta::Content(text.to_string()));
                        }
                    }
                }
                "reasoning_delta" => {
                    if let Some(text) = data.get("text").and_then(|v| v.as_str()) {
                        if !text.is_empty() {
                            reasoning.push_str(text);
                            on_delta(ModelDelta::Reasoning(text.to_string()));
                        }
                    }
                }
                "tool_call_delta" => {
                    on_delta(ModelDelta::ToolCallDelta {
                        index: data.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                        id: data.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        name: data.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        arguments_delta: data
                            .get("argumentsDelta")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                    });
                }
                "tool_call" => {
                    if let Some(name) = data.get("name").and_then(|v| v.as_str()) {
                        tool_calls.push(agentchat_core::engine::EngineToolCall {
                            id: data
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("call")
                                .to_string(),
                            name: name.to_string(),
                            arguments: data
                                .get("arguments")
                                .and_then(|v| v.as_str())
                                .unwrap_or("{}")
                                .to_string(),
                        });
                    }
                }
                "usage" => {
                    let u = TranscriptUsage {
                        prompt_tokens: data.get("promptTokens").and_then(|v| v.as_u64()),
                        completion_tokens: data.get("completionTokens").and_then(|v| v.as_u64()),
                        total_tokens: data.get("totalTokens").and_then(|v| v.as_u64()),
                        cached_tokens: data.get("cachedTokens").and_then(|v| v.as_u64()),
                        energy_joules: data.get("energyJoules").and_then(|v| v.as_f64()),
                        energy_kwh: data.get("energyKwh").and_then(|v| v.as_f64()),
                        energy_duration_seconds: data
                            .get("energyDurationSeconds")
                            .and_then(|v| v.as_f64()),
                        provider_model: data
                            .get("providerModel")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        ttft_ms: data.get("ttftMs").and_then(|v| v.as_u64()),
                        avg_tokens_per_second: data
                            .get("avgTokensPerSecond")
                            .and_then(|v| v.as_f64()),
                    };
                    if let Some(pm) = &u.provider_model {
                        *provider_model = Some(pm.clone());
                    }
                    usage.replace(u);
                }
                "finish" => {
                    if let Some(fr) = data.get("finishReason").and_then(|v| v.as_str()) {
                        *finish_reason = Some(fr.to_string());
                    }
                }
                "error" => {
                    let msg = data
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Inference stream error");
                    return Err(msg.to_string());
                }
                _ => {}
            }
            Ok(())
        };

        loop {
            if self.abort.load(Ordering::Relaxed) {
                return Err("Run cancelled by user.".into());
            }
            let mut line = String::new();
            let n = reader
                .read_line(&mut line)
                .map_err(|e| format!("read inference stream: {e}"))?;
            if n == 0 {
                break;
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                if !data_lines.is_empty() || !event.is_empty() {
                    let raw = data_lines.join("\n");
                    if !raw.is_empty() {
                        let data = serde_json::from_str::<Value>(&raw)
                            .unwrap_or(Value::String(raw.clone()));
                        handle_frame(
                            &event,
                            data,
                            &mut content,
                            &mut reasoning,
                            &mut provider_model,
                            &mut finish_reason,
                            &mut usage,
                            &mut tool_calls,
                            on_delta,
                        )?;
                    }
                    event.clear();
                    data_lines.clear();
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("event:") {
                event = rest.trim().to_string();
            } else if let Some(rest) = trimmed.strip_prefix("data:") {
                data_lines.push(rest.trim_start().to_string());
            }
        }
        // Flush a final frame if the stream ended without a trailing blank line.
        if !data_lines.is_empty() {
            let raw = data_lines.join("\n");
            let data = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw.clone()));
            handle_frame(
                &event,
                data,
                &mut content,
                &mut reasoning,
                &mut provider_model,
                &mut finish_reason,
                &mut usage,
                &mut tool_calls,
                on_delta,
            )?;
        }
        Ok(ModelResponse {
            content,
            reasoning: if reasoning.is_empty() {
                None
            } else {
                Some(reasoning)
            },
            tool_calls,
            finish_reason,
            usage,
        })
    }
}

// ── Engine host ──────────────────────────────────────────────────────────────

pub struct LocalEngineHost {
    pub app: AppHandle,
    pub chat_id: String,
    pub state: Arc<AppState>,
    pub abort: Arc<AtomicBool>,
    pub approvals: Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<ApprovalDecision>>>>,
    pub extra_tools: Vec<Value>,
    pub cloud_catalog: Vec<String>,
    pub mcp_servers: Vec<McpServerConfig>,
    pub gateway: Arc<GatewayModelGateway>,
    pub model: String,
    pub depth: u32,
    pub computer: Arc<dyn ComputerUseBackend>,
    pub subagent_id: Option<String>,
    pub parent_tool_call_id: Option<String>,
    pub subagent_events: Option<Arc<Mutex<Vec<Value>>>>,
}

impl LocalEngineHost {
    fn emit_wrapped(&self, event: &EngineEvent) {
        let mut payload = json!({"chatId": self.chat_id, "event": event});
        if let Some(id) = &self.subagent_id {
            payload["subagentId"] = json!(id);
        }
        if let Some(parent) = &self.parent_tool_call_id {
            payload["parentToolCallId"] = json!(parent);
        }
        if let Some(buffer) = &self.subagent_events {
            if let Ok(mut events) = buffer.lock() {
                if let Ok(value) = serde_json::to_value(event) {
                    events.push(value);
                }
            }
        }
        let _ = self.app.emit("agent://event", payload);
    }
}

impl EngineHost for LocalEngineHost {
    fn emit(&self, event: EngineEvent) {
        // Root events and child-subagent events both reach the renderer; child
        // events carry subagentId/parentToolCallId metadata so the UI can keep
        // them out of the parent bubble and show them in the Subagents modal.
        self.emit_wrapped(&event);
    }

    fn request_approval(&self, tool_call_id: &str, _request: &ToolRequest) -> ApprovalDecision {
        let (tx, rx) = std::sync::mpsc::channel();
        self.approvals
            .lock()
            .unwrap()
            .insert(tool_call_id.to_string(), tx);
        let deadline = Instant::now() + Duration::from_secs(300);
        let decision = loop {
            if self.abort.load(Ordering::Relaxed) {
                break ApprovalDecision::Deny;
            }
            let now = Instant::now();
            if now >= deadline {
                break ApprovalDecision::Deny;
            }
            let remaining = deadline.saturating_duration_since(now);
            match rx.recv_timeout(remaining.min(Duration::from_millis(250))) {
                Ok(d) => break d,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    break ApprovalDecision::Deny
                }
            }
        };
        self.approvals.lock().unwrap().remove(tool_call_id);
        decision
    }

    fn should_abort(&self) -> bool {
        self.abort.load(Ordering::Relaxed)
    }

    fn extra_tools(&self) -> Vec<Value> {
        self.extra_tools.clone()
    }

    fn execute_cloud(&self, tool: &str, args: &Value) -> Result<Value, String> {
        if tool.starts_with("mcp__") {
            // Match by configured server id (longest first) so ids containing
            // "__" still resolve; fall back to the simple split.
            let matched = {
                let map = self.state.mcp.lock().unwrap();
                let mut best: Option<(String, String)> = None;
                for id in map.keys() {
                    let prefix = format!("mcp__{id}__");
                    if let Some(rest) = tool.strip_prefix(&prefix) {
                        if best
                            .as_ref()
                            .map(|(m, _)| id.len() > m.len())
                            .unwrap_or(true)
                        {
                            best = Some((id.clone(), rest.to_string()));
                        }
                    }
                }
                best
            };
            let (server_id, tool_name) = matched.unwrap_or_else(|| {
                let mut parts = tool.splitn(3, "__");
                let _prefix = parts.next();
                (
                    parts.next().unwrap_or("").to_string(),
                    parts.next().unwrap_or("").to_string(),
                )
            });
            let client = self
                .state
                .mcp
                .lock()
                .unwrap()
                .get(&server_id)
                .cloned()
                .ok_or_else(|| format!("MCP server {server_id} is not connected"))?;
            let text = client
                .lock()
                .unwrap()
                .call_tool(&tool_name, args.clone())?;
            return Ok(json!({"result": text}));
        }
        match tool {
            "cloud_stage_files" => {
                let paths = args
                    .get("paths")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let workspace = Workspace::new(self.state.workspace_dir(&self.chat_id))?;
                let auth = blocking_current_auth(&self.state)?;
                let mut uploaded = Vec::new();
                for p in paths {
                    let rel = p.as_str().ok_or("paths must be strings")?.to_string();
                    let full = workspace.resolve_existing(&rel)?;
                    if !full.is_file() {
                        continue;
                    }
                    let bytes = std::fs::read(&full).map_err(|e| e.to_string())?;
                    let url = format!(
                        "{}/api/native/v1/cloud/workspaces/{}/files?path={}",
                        trim_base(&auth.base_url),
                        urlencode_path(&self.chat_id),
                        urlencode_path(&rel)
                    );
                    let res = blocking_stream_client()?
                        .put(url)
                        .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                        .bearer_auth(&auth.access_token)
                        .header("Content-Type", "application/octet-stream")
                        .body(bytes)
                        .send()
                        .map_err(|e| format!("stage upload failed: {e}"))?;
                    let status = res.status().as_u16();
                    let body: Value = res.json().unwrap_or(Value::Null);
                    if status >= 400 {
                        return Err(body
                            .pointer("/error/message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("staging upload failed")
                            .to_string());
                    }
                    uploaded.push(body);
                }
                Ok(json!({"result": json!(uploaded).to_string()}))
            }
            "cloud_download_file" => {
                let mut paths: Vec<String> = args
                    .get("paths")
                    .and_then(|v| v.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                if paths.is_empty() {
                    if let Some(single) = args.get("path").and_then(|v| v.as_str()) {
                        let trimmed = single.trim();
                        if !trimmed.is_empty() {
                            paths.push(trimmed.to_string());
                        }
                    }
                }
                if paths.is_empty() {
                    return Err("missing path or paths".into());
                }
                let auth = blocking_current_auth(&self.state)?;
                let workspace = Workspace::new(self.state.workspace_dir(&self.chat_id))?;
                let dest_arg = args
                    .get("dest")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let mut downloaded = Vec::new();
                for rel in &paths {
                    let url = format!(
                        "{}/api/native/v1/cloud/workspaces/{}/files/download?path={}",
                        trim_base(&auth.base_url),
                        urlencode_path(&self.chat_id),
                        urlencode_path(rel)
                    );
                    let res = blocking_stream_client()?
                        .get(url)
                        .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                        .bearer_auth(&auth.access_token)
                        .send()
                        .map_err(|e| format!("download {rel} failed: {e}"))?;
                    if !res.status().is_success() {
                        return Err(format!(
                            "download {rel} failed ({})",
                            res.status().as_u16()
                        ));
                    }
                    let bytes = res.bytes().map_err(|e| e.to_string())?;
                    let dest_rel = match dest_arg {
                        Some(dest) if paths.len() == 1 => dest.to_string(),
                        Some(dest) => {
                            let base = rel.rsplit('/').next().unwrap_or(rel.as_str());
                            format!("{}/{}", dest.trim_matches('/'), base)
                        }
                        None => rel.clone(),
                    };
                    let dest = workspace.resolve_for_write(&dest_rel)?;
                    if let Some(parent) = dest.parent() {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    let tmp = dest.with_file_name(format!(
                        ".{}.{}.part",
                        dest.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
                        uuid::Uuid::new_v4()
                    ));
                    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
                    if let Err(e) = std::fs::rename(&tmp, &dest) {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(e.to_string());
                    }
                    downloaded.push(json!({
                        "path": rel,
                        "dest": dest_rel,
                        "bytes": bytes.len(),
                    }));
                }
                let summary = if downloaded.len() == 1 {
                    let d = &downloaded[0];
                    format!(
                        "downloaded {} bytes from {} to {}",
                        d["bytes"].as_u64().unwrap_or(0),
                        d["path"].as_str().unwrap_or(""),
                        d["dest"].as_str().unwrap_or("")
                    )
                } else {
                    json!(downloaded).to_string()
                };
                Ok(json!({"result": summary, "downloaded": downloaded}))
            }
            "cloud_list_files" => {
                let auth = blocking_current_auth(&self.state)?;
                let url = format!(
                    "{}/api/native/v1/cloud/workspaces/{}/files",
                    trim_base(&auth.base_url),
                    urlencode_path(&self.chat_id)
                );
                let res = blocking_stream_client()?
                    .get(url)
                    .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                    .bearer_auth(&auth.access_token)
                    .send()
                    .map_err(|e| format!("list failed: {e}"))?;
                let status = res.status().as_u16();
                let body: Value = res.json().unwrap_or(Value::Null);
                if status >= 400 {
                    return Err(body
                        .pointer("/error/message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("list failed")
                        .to_string());
                }
                Ok(json!({"result": body.to_string()}))
            }
            "cloud_delete_file" => {
                let rel = args
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or("missing path")?;
                let auth = blocking_current_auth(&self.state)?;
                let url = format!(
                    "{}/api/native/v1/cloud/workspaces/{}/files?path={}",
                    trim_base(&auth.base_url),
                    urlencode_path(&self.chat_id),
                    urlencode_path(rel)
                );
                let res = blocking_stream_client()?
                    .delete(url)
                    .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                    .bearer_auth(&auth.access_token)
                    .send()
                    .map_err(|e| format!("delete failed: {e}"))?;
                let status = res.status().as_u16();
                let body: Value = res.json().unwrap_or(Value::Null);
                if status >= 400 {
                    return Err(body
                        .pointer("/error/message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("delete failed")
                        .to_string());
                }
                Ok(json!({"result": body.to_string()}))
            }
            "cloud_create_task" => {
                let prompt = args
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .ok_or("missing prompt")?;
                let auth = blocking_current_auth(&self.state)?;
                let url = format!("{}/api/native/v1/cloud/tasks", trim_base(&auth.base_url));
                let mut payload = json!({
                    "parentLocalChatId": self.chat_id,
                    "prompt": prompt,
                    "wakeOnComplete": args.get("wakeOnComplete").and_then(|v| v.as_bool()).unwrap_or(false),
                });
                if let Some(title) = args.get("title").and_then(|v| v.as_str()) {
                    if !title.trim().is_empty() {
                        payload["title"] = json!(title);
                    }
                }
                let res = blocking_stream_client()?
                    .post(url)
                    .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                    .bearer_auth(&auth.access_token)
                    .json(&payload)
                    .send()
                    .map_err(|e| format!("task create failed: {e}"))?;
                let status = res.status().as_u16();
                let body: Value = res.json().unwrap_or(Value::Null);
                if status >= 400 {
                    return Err(body
                        .pointer("/error/message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("task create failed")
                        .to_string());
                }
                if let Some(task) = body.get("task") {
                    let store = self.state.store.lock().unwrap();
                    let now = now_iso();
                    let _ = store.upsert_cloud_task(&agentchat_core::store::LocalCloudTaskRecord {
                        task_id: task.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        parent_local_chat_id: self.chat_id.clone(),
                        title: task.get("title").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        status: task.get("status").and_then(|v| v.as_str()).unwrap_or("queued").to_string(),
                        cloud_chat_id: task.get("cloudChatId").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        created_at: now.clone(),
                        updated_at: now,
                        error: None,
                    });
                }
                Ok(json!({"result": body.to_string()}))
            }
            other => {
                let payload = json!({
                    "localChatId": self.chat_id,
                    "tool": other,
                    "args": args,
                });
                let body = blocking_api(
                    &self.state,
                    Method::POST,
                    "/api/native/v1/cloud/tools/execute",
                    Some(&payload),
                )?;
                let ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                if !ok {
                    let err = body
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("cloud tool failed");
                    return Err(err.to_string());
                }
                Ok(body)
            }
        }
    }

    fn computer_use(&self, args: &Value) -> ToolResult {
        agentchat_core::computer::execute_computer_action(self.computer.as_ref(), args)
    }

    fn spawn_subagent(&self, tool_call_id: &str, prompt: &str) -> Result<String, String> {
        if self.depth >= 2 {
            return Err("Subagent depth limit reached (2).".into());
        }
        let max = self
            .state
            .bootstrap
            .lock()
            .unwrap()
            .policy
            .as_ref()
            .map(|p| p.max_subagent_parallelism)
            .unwrap_or(3);
        if max == 0 {
            return Err("Subagents are disabled by policy.".into());
        }
        let subagent_id = format!("sub-{}", uuid::Uuid::new_v4().simple());
        {
            let store = self.state.store.lock().unwrap();
            let _ = store.create_subagent_run(
                &subagent_id,
                &self.chat_id,
                tool_call_id,
                prompt,
            );
        }
        let events_buffer: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let child_host = LocalEngineHost {
            app: self.app.clone(),
            chat_id: self.chat_id.clone(),
            state: self.state.clone(),
            abort: self.abort.clone(),
            approvals: self.approvals.clone(),
            extra_tools: self.extra_tools.clone(),
            cloud_catalog: self.cloud_catalog.clone(),
            mcp_servers: self.mcp_servers.clone(),
            gateway: self.gateway.clone(),
            model: self.model.clone(),
            depth: self.depth + 1,
            computer: self.computer.clone(),
            subagent_id: Some(subagent_id.clone()),
            parent_tool_call_id: Some(tool_call_id.to_string()),
            subagent_events: Some(events_buffer.clone()),
        };
        let ceiling = self
            .state
            .bootstrap
            .lock()
            .unwrap()
            .policy
            .as_ref()
            .map(PolicyCeiling::from)
            .unwrap_or_default();
        let mut policy = EffectivePolicy::new(PermissionMode::AcceptEdits, ceiling);
        let workspace = Workspace::new(self.state.workspace_dir(&self.chat_id))?;
        let tools = LocalToolExecutor::new(workspace.clone());
        let manifest = build_workspace_manifest(&workspace);
        let outcome = run_turn(
            &TurnInput {
                chat_id: format!("{}#sub", self.chat_id),
                model: self.model.clone(),
                user_message: prompt.to_string(),
                prior_messages: Vec::new(),
                reasoning_effort: None,
                max_iterations: 250,
                system_prompt: None,
                custom_agent_instructions: None,
                workspace_manifest: manifest,
                attachments: Vec::new(),
            },
            &child_host,
            self.gateway.as_ref(),
            &tools,
            &mut policy,
            Some(self.computer.as_ref()),
        );
        let events = events_buffer
            .lock()
            .map(|v| v.clone())
            .unwrap_or_default();
        match outcome {
            Ok(outcome) => {
                {
                    let store = self.state.store.lock().unwrap();
                    let _ = store.finish_subagent_run(
                        &subagent_id,
                        "completed",
                        &events,
                        Some(&outcome.content),
                        None,
                    );
                }
                Ok(outcome.content)
            }
            Err(failure) => {
                {
                    let store = self.state.store.lock().unwrap();
                    let _ = store.finish_subagent_run(
                        &subagent_id,
                        if failure.cancelled { "cancelled" } else { "failed" },
                        &events,
                        None,
                        Some(&failure.message),
                    );
                }
                Err(failure.message)
            }
        }
    }

    fn loaded_images(&self) -> Vec<String> {
        let key = format!("loaded_images:{}", self.chat_id);
        let store = self.state.store.lock().unwrap();
        store
            .kv_get(&key)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default()
    }

    fn save_loaded_images(&self, paths: &[String]) -> Result<(), String> {
        let key = format!("loaded_images:{}", self.chat_id);
        let raw = serde_json::to_string(paths).unwrap_or_else(|_| "[]".to_string());
        let store = self.state.store.lock().unwrap();
        store.kv_set(&key, &raw)
    }
}

pub fn urlencode_path(path: &str) -> String {
    let mut out = String::new();
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

// ── Local chat send / approvals / cancel ─────────────────────────────────────

fn valid_tool_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 80
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn schema_or_empty(parameters: Option<&Value>) -> Value {
    match parameters {
        Some(v) if v.is_object() => v.clone(),
        _ => json!({"type": "object", "properties": {}}),
    }
}

fn build_extra_tools(
    state: &AppState,
    chat_id: &str,
    mixed: bool,
    allow_cloud_tasks: bool,
) -> Vec<Value> {
    let mut defs = Vec::new();
    if mixed {
        if let Ok(catalog) =
            blocking_api(state, Method::GET, "/api/native/v1/cloud/tools", None)
        {
            let enabled = catalog
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if enabled {
                if let Some(tools) = catalog.get("tools").and_then(|v| v.as_array()) {
                    for tool in tools {
                        let Some(name) = tool.get("name").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if !valid_tool_name(name) {
                            continue;
                        }
                        let description = tool
                            .get("description")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let parameters = schema_or_empty(tool.get("parameters"));
                        defs.push(json!({
                            "type": "function",
                            "function": {
                                "name": name,
                                "description": description,
                                "parameters": parameters
                            }
                        }));
                    }
                }
            }
        }
        // Local-side bridge tools for staging files and spawning cloud tasks.
        let summary = json!({
            "type": "string",
            "description": "One short present-tense sentence (max ~100 chars) describing this call for the user; shown in the timeline and approval prompt."
        });
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "cloud_stage_files",
                "description": "Upload local workspace files (relative paths) into the cloud staging workspace so cloud_* tools can read them. Batch all needed paths in one call.",
                "parameters": {"type": "object", "properties": {"paths": {"type": "array", "items": {"type": "string"}}, "summary": summary}, "required": ["paths"]}
            }
        }));
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "cloud_download_file",
                "description": "Download one or more files from the cloud staging workspace into the local workspace. Batch multiple paths in one call with paths (dest is optional; for multiple files dest is treated as a destination directory).",
                "parameters": {"type": "object", "properties": {
                    "paths": {"type": "array", "items": {"type": "string"}},
                    "path": {"type": "string", "description": "Single file path (alias for paths)."},
                    "dest": {"type": "string"},
                    "summary": summary
                }}
            }
        }));
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "cloud_list_files",
                "description": "List files currently in the cloud staging workspace.",
                "parameters": {"type": "object", "properties": {"summary": summary}}
            }
        }));
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "cloud_delete_file",
                "description": "Delete a file from the cloud staging workspace.",
                "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "summary": summary}, "required": ["path"]}
            }
        }));
        if allow_cloud_tasks {
            defs.push(json!({
                "type": "function",
                "function": {
                    "name": "cloud_create_task",
                    "description": "Start a headless cloud task for work that should keep running on the server (e.g. long research or document pipelines). Completion wakes this chat later.",
                    "parameters": {"type": "object", "properties": {"prompt": {"type": "string"}, "title": {"type": "string"}, "wakeOnComplete": {"type": "boolean"}, "summary": summary}, "required": ["prompt"]}
                }
            }));
        }
        let _ = chat_id;
    }
    defs
}

fn build_workspace_manifest(workspace: &Workspace) -> Option<String> {
    let mut out = String::from(
        "Workspace directories (use these relative paths only): upload/ (user-provided files), \
output/ (deliverables), temp/ (scratch).",
    );
    let mut listed_any = false;
    for dir_name in ["upload", "output", "temp"] {
        let dir = workspace.root.join(dir_name);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        let mut lines = Vec::new();
        for entry in items {
            let path = entry.path();
            if path.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                lines.push(format!(
                    "- {dir_name}/{} ({size} bytes)",
                    entry.file_name().to_string_lossy()
                ));
            } else if path.is_dir() {
                lines.push(format!(
                    "- {dir_name}/{}/",
                    entry.file_name().to_string_lossy()
                ));
            }
            if lines.len() >= 100 {
                lines.push("- …".into());
                break;
            }
        }
        if !lines.is_empty() {
            listed_any = true;
            out.push_str(&format!("\n{dir_name}/:\n{}", lines.join("\n")));
        }
    }
    if !listed_any {
        out.push_str("\nNo files are currently present in upload/, output/ or temp/.");
    }
    Some(out)
}

fn attachment_image_mime(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else {
        None
    }
}

fn is_supported_image_mime(mime: &str) -> bool {
    matches!(
        mime.to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    )
}

fn load_local_attachments(
    workspace: &Workspace,
    attachments: &[String],
) -> (Vec<TurnAttachment>, Vec<Value>) {
    let mut turn_attachments = Vec::new();
    let mut refs = Vec::new();
    let mut total_image_bytes = 0usize;
    for rel in attachments {
        let Ok(full) = workspace.resolve_existing(rel) else {
            continue;
        };
        if !full.is_file() {
            continue;
        }
        let size = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        let name = full
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment")
            .to_string();
        let mime = attachment_image_mime(rel)
            .map(|m| m.to_string())
            .or_else(|| agentchat_core::sync::guess_mime(&full))
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let mut data_url = None;
        if is_supported_image_mime(&mime)
            && size <= MAX_ATTACHMENT_IMAGE_BYTES
            && total_image_bytes.saturating_add(size as usize) <= MAX_ATTACHMENT_TOTAL_IMAGE_BYTES
        {
            if let Ok(bytes) = std::fs::read(&full) {
                data_url = Some(format!(
                    "data:{mime};base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&bytes)
                ));
                total_image_bytes += bytes.len();
            }
        }
        refs.push(json!({
            "name": name.clone(),
            "path": rel.clone(),
            "mimeType": mime.clone(),
            "size": size,
        }));
        turn_attachments.push(TurnAttachment {
            name,
            path: rel.clone(),
            mime_type: mime,
            size,
            data_url,
        });
    }
    (turn_attachments, refs)
}

fn is_placeholder_title(title: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty() || trimmed == "New chat"
}

fn maybe_generate_title(
    state: &AppState,
    chat_id: &str,
    prompt: &str,
    assistant_content: &str,
    attachment_refs: &[Value],
    hidden_prompt: bool,
) -> Option<String> {
    if hidden_prompt {
        return None;
    }
    let settings = state.settings_snapshot();
    if !settings.auto_title {
        return None;
    }
    {
        let store = state.store.lock().unwrap();
        let chat = store.get_chat(chat_id).ok().flatten()?;
        if !is_placeholder_title(&chat.title) {
            return None;
        }
    }
    let user_message = if attachment_refs.is_empty() {
        prompt.to_string()
    } else {
        let names: Vec<String> = attachment_refs
            .iter()
            .filter_map(|a| a.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .collect();
        if names.is_empty() {
            prompt.to_string()
        } else {
            format!("{prompt}\n\nAttached files: {}", names.join(", "))
        }
    };
    let user_message = user_message.chars().take(20_000).collect::<String>();
    let assistant_message = assistant_content
        .trim()
        .chars()
        .take(40_000)
        .collect::<String>();
    let mut title: Option<String> = None;
    if !user_message.trim().is_empty() && !assistant_message.is_empty() {
        let mut body = json!({
            "userMessage": user_message,
            "assistantMessage": assistant_message,
        });
        let title_model = state
            .bootstrap
            .lock()
            .unwrap()
            .title_model
            .clone()
            .filter(|m| !m.trim().is_empty());
        if let Some(model) = title_model {
            body["model"] = json!(model);
        }
        if let Ok(resp) = blocking_api(
            state,
            Method::POST,
            "/api/native/v1/inference/title",
            Some(&body),
        ) {
            if let Some(generated) = resp.get("title").and_then(|v| v.as_str()) {
                let generated = generated.trim();
                if !generated.is_empty() {
                    title = Some(generated.chars().take(80).collect());
                }
            }
        }
    }
    if title.is_none() {
        let fallback: String = prompt.trim().chars().take(60).collect();
        if !fallback.is_empty() {
            title = Some(fallback);
        }
    }
    let title = title?;
    let store = state.store.lock().unwrap();
    let chat = store.get_chat(chat_id).ok().flatten()?;
    if !is_placeholder_title(&chat.title) {
        return None;
    }
    store
        .update_chat(chat_id, Some(&title), None, None, None, None, None, None, None, None)
        .ok()
        .flatten()
        .map(|c| c.title)
}

fn connect_mcp_servers(
    state: &Arc<AppState>,
    servers: &[McpServerConfig],
) -> (Vec<Value>, Vec<String>) {
    let mut defs = Vec::new();
    let mut errors = Vec::new();
    for server in servers {
        if !server.enabled {
            continue;
        }
        match McpClient::connect(server) {
            Ok(client) => {
                for tool in &client.tools {
                    if !valid_tool_name(&tool.qualified_name) {
                        errors.push(format!(
                            "{}: tool {} has an invalid gateway name",
                            server.id, tool.qualified_name
                        ));
                        continue;
                    }
                    defs.push(json!({
                        "type": "function",
                        "function": {
                            "name": tool.qualified_name,
                            "description": tool.description,
                            "parameters": schema_or_empty(Some(&tool.input_schema))
                        }
                    }));
                }
                state
                    .mcp
                    .lock()
                    .unwrap()
                    .insert(server.id.clone(), Arc::new(Mutex::new(client)));
            }
            Err(e) => errors.push(format!("{}: {e}", server.id)),
        }
    }
    (defs, errors)
}

fn run_local_turn_blocking(
    app: AppHandle,
    state: Arc<AppState>,
    chat_id: String,
    prompt: String,
    hidden_prompt: bool,
    attachments: Vec<String>,
    abort: Arc<AtomicBool>,
    approvals: Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<ApprovalDecision>>>>,
) -> Result<Value, String> {
    let settings = state.settings_snapshot();
    let chat = {
        let store = state.store.lock().unwrap();
        store
            .get_chat(&chat_id)?
            .ok_or_else(|| "Chat not found".to_string())?
    };
    if chat.owner_state != "local" {
        return Err("This chat is currently on the cloud. Pull it back to this desktop to continue locally.".into());
    }
    let ceiling = state
        .bootstrap
        .lock()
        .unwrap()
        .policy
        .as_ref()
        .map(PolicyCeiling::from)
        .unwrap_or_default();
    let allow_cloud_tasks = ceiling.allow_cloud_tasks;
    let allow_mcp = ceiling.allow_mcp;
    let model = if chat.model.trim().is_empty() {
        let cached_default = state
            .bootstrap
            .lock()
            .unwrap()
            .default_model
            .clone()
            .filter(|m| !m.trim().is_empty());
        cached_default.unwrap_or_else(|| settings.default_model.clone())
    } else {
        chat.model.clone()
    };
    if model.trim().is_empty() {
        return Err(
            "No model is selected for this chat. Choose a model or set a default model in settings."
                .into(),
        );
    }
    let _ = blocking_current_auth(&state)?;
    let workspace_dir = state.workspace_dir(&chat_id);
    let workspace = Workspace::new(&workspace_dir)?;
    let tools = LocalToolExecutor::new(workspace.clone());
    let (turn_attachments, attachment_refs) = load_local_attachments(&workspace, &attachments);
    let tool_payload = if attachment_refs.is_empty() {
        None
    } else {
        Some(json!({ "attachments": attachment_refs }).to_string())
    };
    let checkpoints = CheckpointStore::new(state.data_dir.join("checkpoints"))?;
    let checkpoint_messages = {
        let store = state.store.lock().unwrap();
        store.list_messages(&chat_id)?
    };
    let checkpoint = checkpoints
        .create(&chat_id, &workspace, &checkpoint_messages)
        .ok();
    let _ = app.emit(
        "agent://event",
        json!({"chatId": chat_id, "event": {"type": "status", "status": "thinking"}, "checkpoint": checkpoint}),
    );

    // Persist the user message first so history survives a failed run. Woken
    // cloud-task notes are persisted hidden (not rendered as a user bubble but
    // still part of local history).
    {
        let store = state.store.lock().unwrap();
        store.append_message(
            &chat_id,
            "user",
            &prompt,
            None,
            &[],
            &[],
            tool_payload.as_deref(),
            &[],
            None,
            hidden_prompt,
        )?;
    }

    let gateway = Arc::new(GatewayModelGateway {
        chat_id: chat_id.clone(),
        state: state.clone(),
        abort: abort.clone(),
    });

    let mixed = chat.mode == "mixed";
    let mut extra_tools = build_extra_tools(&state, &chat_id, mixed, allow_cloud_tasks);
    if allow_mcp {
        let (mcp_defs, mcp_errors) = connect_mcp_servers(&state, &settings.mcp_servers);
        extra_tools.extend(mcp_defs);
        if !mcp_errors.is_empty() {
            let _ = app.emit("mcp://error", json!({"errors": mcp_errors}));
        }
    }

    let host = LocalEngineHost {
        app: app.clone(),
        chat_id: chat_id.clone(),
        state: state.clone(),
        abort: abort.clone(),
        approvals: approvals.clone(),
        extra_tools,
        cloud_catalog: Vec::new(),
        mcp_servers: Vec::new(),
        gateway: gateway.clone(),
        model: model.clone(),
        depth: 0,
        computer: default_computer_backend(),
        subagent_id: None,
        parent_tool_call_id: None,
        subagent_events: None,
    };

    let reasoning_effort = chat
        .reasoning_effort
        .as_deref()
        .filter(|e| matches!(*e, "low" | "medium" | "high" | "max"))
        .map(|e| e.to_string())
        .unwrap_or_else(|| settings.reasoning_effort.clone());
    let mut policy = EffectivePolicy::new(PermissionMode::parse(&chat.permission_mode), ceiling);
    if settings.computer_use_consent {
        policy.grant_computer_use();
    }

    let prior_messages: Vec<Value> = {
        let store = state.store.lock().unwrap();
        let mut msgs = store.list_messages(&chat_id)?;
        // Drop the last persisted user message (it is the current user_message).
        if let Some(last) = msgs.iter().rposition(|m| m.role == "user") {
            msgs.remove(last);
        }
        msgs.into_iter()
            .filter(|m| m.role == "user" || m.role == "assistant")
            .map(|m| {
                let mut value = json!({"role": m.role, "content": m.content});
                if let Some(payload) = m.tool_payload {
                    if !payload.trim().is_empty() {
                        value["tool_payload"] = json!(payload);
                    }
                }
                value
            })
            .collect::<Vec<Value>>()
    };

    let manifest = build_workspace_manifest(&workspace);
    let result = run_turn(
        &TurnInput {
            chat_id: chat_id.clone(),
            model: model.clone(),
            user_message: prompt.clone(),
            prior_messages,
            reasoning_effort: Some(reasoning_effort),
            max_iterations: 250,
            system_prompt: None,
            custom_agent_instructions: chat.custom_agent_prompt.clone(),
            workspace_manifest: manifest,
            attachments: turn_attachments,
        },
        &host,
        gateway.as_ref(),
        &tools,
        &mut policy,
        Some(host.computer.as_ref()),
    );

    let _ = app.emit(
        "mcp://disconnect",
        json!({"servers": settings.mcp_servers.iter().map(|s| s.id.clone()).collect::<Vec<_>>()}),
    );
    state.mcp.lock().unwrap().clear();

    let title = match &result {
        Ok(outcome) => maybe_generate_title(
            &state,
            &chat_id,
            &prompt,
            &outcome.content,
            &attachment_refs,
            hidden_prompt,
        ),
        Err(failure) if failure.cancelled && !failure.partial.content.trim().is_empty() => {
            maybe_generate_title(
                &state,
                &chat_id,
                &prompt,
                &failure.partial.content,
                &attachment_refs,
                hidden_prompt,
            )
        }
        Err(_) => None,
    };

    match result {
        Ok(outcome) => {
            let tool_calls = outcome.tool_calls.clone();
            {
                let store = state.store.lock().unwrap();
                store.append_message(
                    &chat_id,
                    "assistant",
                    &outcome.content,
                    outcome.reasoning.as_deref(),
                    &outcome.reasoning_segments,
                    &outcome.content_segments,
                    None,
                    &tool_calls,
                    outcome.usage.as_ref(),
                    false,
                )?;
            }
            let _ = app.emit(
                "agent://complete",
                json!({
                    "chatId": chat_id,
                    "ok": true,
                    "content": outcome.content,
                    "reasoning": outcome.reasoning,
                    "toolCalls": tool_calls,
                    "usage": outcome.usage,
                    "durationMs": outcome.duration_ms,
                    "title": title
                }),
            );
            Ok(json!({"ok": true, "content": outcome.content, "title": title}))
        }
        Err(failure) => {
            let TurnFailure {
                message,
                cancelled,
                partial,
            } = failure;
            let has_reasoning = partial
                .reasoning
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || !partial.reasoning_segments.is_empty();
            let has_content =
                !partial.content.trim().is_empty() || !partial.content_segments.is_empty();
            if has_content || has_reasoning || !partial.tool_calls.is_empty() {
                let store = state.store.lock().unwrap();
                store.append_message(
                    &chat_id,
                    "assistant",
                    &partial.content,
                    partial.reasoning.as_deref(),
                    &partial.reasoning_segments,
                    &partial.content_segments,
                    None,
                    &partial.tool_calls,
                    partial.usage.as_ref(),
                    false,
                )?;
            }
            let _ = app.emit(
                "agent://complete",
                json!({
                    "chatId": chat_id,
                    "ok": false,
                    "error": message,
                    "cancelled": cancelled,
                    "content": partial.content,
                    "reasoning": partial.reasoning,
                    "toolCalls": partial.tool_calls,
                    "usage": partial.usage,
                    "durationMs": partial.duration_ms,
                    "title": title
                }),
            );
            Ok(json!({
                "ok": false,
                "error": message,
                "cancelled": cancelled,
                "title": title
            }))
        }
    }
}

fn app_state_from(state: &AppState) -> Arc<AppState> {
    Arc::new(AppState {
        data_dir: state.data_dir.clone(),
        store: state.store.clone(),
        settings: state.settings.clone(),
        auth: state.auth.clone(),
        auth_mtime: state.auth_mtime.clone(),
        bootstrap: state.bootstrap.clone(),
        runs: state.runs.clone(),
        sse_cancels: state.sse_cancels.clone(),
        mcp: state.mcp.clone(),
        refresh_lock: state.refresh_lock.clone(),
    })
}

fn cleanup_run(
    runs: &Arc<Mutex<HashMap<String, RunControl>>>,
    chat_id: &str,
    abort: &Arc<AtomicBool>,
) {
    let mut guard = runs.lock().unwrap();
    if let Some(control) = guard.get(chat_id) {
        if Arc::ptr_eq(&control.abort, abort) {
            guard.remove(chat_id);
        }
    }
}

#[tauri::command]
pub async fn local_chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    chat_id: String,
    prompt: String,
    attachments: Option<Vec<String>>,
) -> Result<Value, String> {
    if prompt.trim().is_empty() {
        return Err("Message cannot be empty.".into());
    }
    let abort = Arc::new(AtomicBool::new(false));
    let approvals: Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<ApprovalDecision>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    {
        let mut runs = state.runs.lock().unwrap();
        if runs.contains_key(&chat_id) {
            return Err("A run is already active for this chat.".into());
        }
        runs.insert(
            chat_id.clone(),
            RunControl {
                abort: abort.clone(),
                approvals: approvals.clone(),
            },
        );
    }
    let app_state = app_state_from(&state);
    let runs_cleanup = state.runs.clone();
    let cleanup_chat = chat_id.clone();
    let cleanup_abort = abort.clone();
    let attachments = attachments.unwrap_or_default();
    let joined = tauri::async_runtime::spawn_blocking(
        move || -> Result<Value, String> {
            run_local_turn_blocking(
                app,
                app_state,
                chat_id,
                prompt,
                false,
                attachments,
                abort,
                approvals,
            )
        },
    )
    .await;
    cleanup_run(&runs_cleanup, &cleanup_chat, &cleanup_abort);
    joined.map_err(|e| format!("run task failed: {e}"))?
}

/// Woken by a cloud-task completion event: fetch the result, persist a hidden
/// note in the parent local chat and start a local continuation turn.
#[tauri::command]
pub async fn local_task_wake(
    app: AppHandle,
    state: State<'_, AppState>,
    chat_id: String,
    task_id: String,
    wake_on_complete: bool,
) -> Result<Value, String> {
    if task_id.is_empty()
        || task_id
            .chars()
            .any(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
    {
        return Err("Invalid task id".into());
    }
    {
        let store = state.store.lock().unwrap();
        let chat = store
            .get_chat(&chat_id)?
            .ok_or_else(|| "Chat not found".to_string())?;
        if !matches!(chat.mode.as_str(), "local" | "mixed") {
            return Err("Task wake is only available for local or mixed chats.".into());
        }
        if chat.owner_state != "local" {
            return Err("Chat is not owned locally.".into());
        }
        if store.is_chat_archived(&chat_id)? {
            return Err("Chat is archived.".into());
        }
        let tasks = store.list_cloud_tasks().unwrap_or_default();
        if let Some(task) = tasks.into_iter().find(|t| t.task_id == task_id) {
            if task.parent_local_chat_id != chat_id {
                return Err("Cloud task does not belong to this chat.".into());
            }
        }
    }
    let wake_key = format!("task_wake:{task_id}");
    {
        let store = state.store.lock().unwrap();
        if store.kv_get(&wake_key)?.is_some() {
            return Ok(json!({"woken": false, "alreadyConsumed": true}));
        }
    }
    if state.runs.lock().unwrap().contains_key(&chat_id) {
        return Err("A local run is already active for this chat.".into());
    }
    let res = api_call(
        &state,
        "GET",
        &format!("/api/native/v1/cloud/tasks/{task_id}/result"),
        None,
    )
    .await?;
    if res.status >= 400 {
        return Err(res
            .body
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .unwrap_or("Could not load cloud task result")
            .to_string());
    }
    let content = res
        .body
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let artifacts = res
        .body
        .get("artifacts")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let artifact_names: Vec<String> = artifacts
        .iter()
        .filter_map(|a| a.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    if !wake_on_complete {
        let claimed = {
            let store = state.store.lock().unwrap();
            store.consume_kv(&wake_key, &now_iso())?
        };
        if !claimed {
            return Ok(json!({"woken": false, "alreadyConsumed": true}));
        }
        let _ = app.emit(
            "cloud-task://completed",
            json!({"chatId": chat_id, "taskId": task_id, "result": res.body}),
        );
        return Ok(json!({"woken": false}));
    }
    let prompt = format!(
        "[Cloud task {task_id} completed on the server.\nArtifacts: {}\n\n{}\n]\n\nThe cloud task you delegated has finished. Review the result above, continue the conversation for the user, and use cloud_download_file if you need an artifact locally.",
        if artifact_names.is_empty() { "none".to_string() } else { artifact_names.join(", ") },
        content.chars().take(12000).collect::<String>()
    );
    let abort = Arc::new(AtomicBool::new(false));
    let approvals: Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<ApprovalDecision>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    {
        let mut runs = state.runs.lock().unwrap();
        if runs.contains_key(&chat_id) {
            return Err("A local run is already active for this chat.".into());
        }
        let claimed = {
            let store = state.store.lock().unwrap();
            store.consume_kv(&wake_key, &now_iso())?
        };
        if !claimed {
            return Ok(json!({"woken": false, "alreadyConsumed": true}));
        }
        runs.insert(
            chat_id.clone(),
            RunControl {
                abort: abort.clone(),
                approvals: approvals.clone(),
            },
        );
    }
    let app_state = app_state_from(&state);
    let runs_cleanup = state.runs.clone();
    let cleanup_chat = chat_id.clone();
    let cleanup_abort = abort.clone();
    let result = tauri::async_runtime::spawn_blocking(
        move || -> Result<Value, String> {
            run_local_turn_blocking(
                app,
                app_state,
                chat_id,
                prompt,
                true,
                Vec::new(),
                abort,
                approvals,
            )
        },
    )
    .await;
    cleanup_run(&runs_cleanup, &cleanup_chat, &cleanup_abort);
    result.map_err(|e| format!("wake task failed: {e}"))?
}

#[tauri::command]
pub fn local_approve(
    state: State<'_, AppState>,
    chat_id: String,
    tool_call_id: String,
    decision: String,
) -> Result<(), String> {
    let runs = state.runs.lock().unwrap();
    let Some(control) = runs.get(&chat_id) else {
        return Err("No active run for this chat".into());
    };
    let sender = control
        .approvals
        .lock()
        .unwrap()
        .remove(&tool_call_id)
        .ok_or_else(|| "Approval request not found (already answered or timed out)".to_string())?;
    let d = match decision.as_str() {
        "allow_once" => ApprovalDecision::AllowOnce,
        "allow_session" => ApprovalDecision::AllowSession,
        _ => ApprovalDecision::Deny,
    };
    sender.send(d).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_cancel(state: State<'_, AppState>, chat_id: String) -> Result<(), String> {
    let control = state
        .runs
        .lock()
        .unwrap()
        .get(&chat_id)
        .map(|c| (c.abort.clone(), c.approvals.clone()));
    if let Some((abort, approvals)) = control {
        abort.store(true, Ordering::Relaxed);
        let mut map = approvals.lock().unwrap();
        for (_, tx) in map.drain() {
            let _ = tx.send(ApprovalDecision::Deny);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_loader_builds_data_urls_and_keeps_non_image_refs() {
        let dir = std::env::temp_dir().join(format!(
            "agentchat-runtime-attach-{}",
            uuid::Uuid::new_v4()
        ));
        let ws = Workspace::new(&dir).unwrap();
        std::fs::write(dir.join("upload/pic.png"), b"PNGDATA").unwrap();
        std::fs::write(dir.join("upload/note.txt"), b"hello").unwrap();
        let (turn_attachments, refs) = load_local_attachments(
            &ws,
            &[
                "upload/pic.png".into(),
                "upload/note.txt".into(),
                "../escape.png".into(),
                "upload/missing.png".into(),
            ],
        );
        assert_eq!(turn_attachments.len(), 2);
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["name"], "pic.png");
        assert_eq!(refs[0]["path"], "upload/pic.png");
        assert_eq!(refs[0]["mimeType"], "image/png");
        assert_eq!(refs[0]["size"], 7);
        assert!(turn_attachments[0]
            .data_url
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert_eq!(refs[1]["mimeType"], "text/plain");
        assert!(turn_attachments[1].data_url.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_manifest_lists_relative_paths_and_directories() {
        let dir = std::env::temp_dir().join(format!(
            "agentchat-runtime-manifest-{}",
            uuid::Uuid::new_v4()
        ));
        let ws = Workspace::new(&dir).unwrap();
        std::fs::write(dir.join("upload/a.txt"), b"a").unwrap();
        std::fs::write(dir.join("output/result.txt"), b"r").unwrap();
        let manifest = build_workspace_manifest(&ws).unwrap();
        assert!(manifest.contains("upload/"));
        assert!(manifest.contains("output/"));
        assert!(manifest.contains("temp/"));
        assert!(manifest.contains("- upload/a.txt"));
        assert!(manifest.contains("- output/result.txt"));
        assert!(!manifest.contains(&dir.canonicalize().unwrap().to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn placeholder_title_detection_matches_default_and_blank() {
        assert!(is_placeholder_title("New chat"));
        assert!(is_placeholder_title("  "));
        assert!(!is_placeholder_title("Real title"));
    }
}
