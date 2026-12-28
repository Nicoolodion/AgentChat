use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agentchat_core::computer::{execute_computer_action, ComputerUseBackend, X11CommandBackend};
use agentchat_core::engine::{
    default_local_system_prompt, run_turn, EngineEvent, EngineHost, EngineToolCall, ModelGateway,
    ModelRequest, ModelResponse, TurnAttachment, TurnInput,
};
use agentchat_core::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionMode, PolicyCeiling, ToolRequest,
};
use agentchat_core::protocol::{
    TranscriptUsage, NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION,
};
use agentchat_core::tools::{LocalToolExecutor, ToolResult, Workspace};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const VERSION: &str = env!("CARGO_PKG_VERSION");
static SHOT_COUNTER: AtomicU64 = AtomicU64::new(1);

// ── Flags ────────────────────────────────────────────────────────────────────

fn parse_flags(args: &[String]) -> Result<(HashMap<String, String>, Vec<String>), String> {
    let mut map = HashMap::new();
    let mut flags = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(rest) = arg.strip_prefix("--") {
            if let Some((key, value)) = rest.split_once('=') {
                map.insert(key.to_string(), value.to_string());
            } else if matches!(rest, "version" | "help" | "print-reasoning" | "quiet") {
                flags.push(rest.to_string());
            } else {
                let Some(value) = args.get(i + 1) else {
                    return Err(format!("missing value for --{rest}"));
                };
                map.insert(rest.to_string(), value.clone());
                i += 1;
            }
        } else {
            return Err(format!("unexpected argument: {arg}"));
        }
        i += 1;
    }
    Ok((map, flags))
}

fn env_first(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(value) = env::var(name) {
            if !value.trim().is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn sanitize_name(input: &str) -> String {
    input
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

// ── `actions` subcommand: direct backend live testing ───────────────────────

fn save_shot(output: &mut Value, shots_dir: Option<&Path>, index: usize) -> Vec<PathBuf> {
    let mut saved = Vec::new();
    let dir = shots_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| env::temp_dir().join("agentchat-live-shots"));
    let _ = fs::create_dir_all(&dir);

    // A batch can carry several screenshots in `screenshots`; save and strip
    // each one so the CLI output stays readable.
    if let Some(items) = output.get_mut("screenshots").and_then(Value::as_array_mut) {
        for (offset, item) in items.iter_mut().enumerate() {
            let Some(base64) = item
                .get("imageBase64")
                .and_then(Value::as_str)
                .map(str::to_string)
            else {
                continue;
            };
            let mime = item
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("image/png")
                .to_string();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(base64.as_bytes())
                .unwrap_or_default();
            let ext = match mime.as_str() {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                "image/gif" => "gif",
                other => other.rsplit('/').next().unwrap_or("png"),
            };
            let n = SHOT_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = dir.join(format!("{index:02}-batch-{}-{n}.{ext}", offset + 1));
            let _ = fs::write(&path, &bytes);
            if let Some(obj) = item.as_object_mut() {
                obj.remove("imageBase64");
                obj.insert(
                    "savedPath".into(),
                    json!(path.canonicalize().unwrap_or(path.clone()).to_string_lossy()),
                );
            }
            saved.push(path);
        }
    }

    let Some(base64) = output
        .get("imageBase64")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return saved;
    };
    let mime = output
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("image/png")
        .to_string();
    let action = output
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("action")
        .to_string();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.as_bytes())
        .unwrap_or_default();
    let ext = match mime.as_str() {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        other => other.rsplit('/').next().unwrap_or("png"),
    };
    let n = SHOT_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("{index:02}-{}-{n}.{ext}", sanitize_name(&action)));
    let _ = fs::write(&path, &bytes);
    if let Some(obj) = output.as_object_mut() {
        obj.remove("imageBase64");
        obj.insert(
            "savedPath".into(),
            json!(path.canonicalize().unwrap_or(path.clone()).to_string_lossy()),
        );
    }
    saved.push(path);
    saved
}

fn run_actions(flags_map: &HashMap<String, String>) -> Result<i32, String> {
    let raw = if let Some(path) = flags_map.get("file") {
        fs::read_to_string(path).map_err(|e| format!("read action file {path}: {e}"))?
    } else if let Some(json) = flags_map.get("json") {
        json.clone()
    } else {
        let mut buffer = String::new();
        std::io::stdin()
            .read_to_string(&mut buffer)
            .map_err(|e| format!("read actions from stdin: {e}"))?;
        buffer
    };
    let value: Value = serde_json::from_str(raw.trim()).map_err(|e| format!("invalid JSON: {e}"))?;
    let shots_dir = flags_map.get("shots-dir").map(PathBuf::from);
    let stop_on_error = flags_map
        .get("stop-on-error")
        .map(|v| v != "0" && v != "false")
        .unwrap_or(true);
    let actions: Vec<Value> = match value {
        Value::Array(items) => items,
        other => vec![other],
    };
    if actions.is_empty() {
        return Err("no actions provided".into());
    }
    let backend = X11CommandBackend;
    let mut failures = 0u32;
    for (index, action) in actions.iter().enumerate() {
        let started = Instant::now();
        let result = execute_computer_action(&backend, action);
        let mut output: Value = serde_json::from_str(&result.output)
            .unwrap_or_else(|_| json!({"text": result.output}));
        for path in save_shot(&mut output, shots_dir.as_deref(), index + 1) {
            eprintln!("[shot] {}", path.display());
        }
        let summary = json!({
            "index": index + 1,
            "action": action.get("action").cloned().unwrap_or(Value::String("batch".into())),
            "ok": result.ok,
            "durationMs": started.elapsed().as_millis() as u64,
            "error": result.error,
            "recoveryHint": result.recovery_hint,
            "output": output,
        });
        println!("{}", summary);
        if !result.ok {
            failures += 1;
            if stop_on_error {
                break;
            }
        }
    }
    Ok(if failures > 0 { 1 } else { 0 })
}

// ── Native desktop auth + SSE inference gateway ──────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAuth {
    base_url: String,
    access_token: String,
    refresh_token: String,
    #[serde(default)]
    access_expires_at: String,
    #[serde(default)]
    refresh_expires_at: String,
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    is_admin: bool,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    install_id: String,
    #[serde(default)]
    device_name: String,
    #[serde(default)]
    app_version: String,
}

fn default_auth_path() -> PathBuf {
    if let Some(path) = env_first(&["AGENTCHAT_DESKTOP_AUTH"]) {
        return PathBuf::from(path);
    }
    let home = env::var("HOME").unwrap_or_else(|_| ".".into());
    let data_dir = env::var("XDG_DATA_HOME").unwrap_or_else(|_| format!("{home}/.local/share"));
    PathBuf::from(data_dir)
        .join("com.agentchat.desktop")
        .join("auth.json")
}

fn trim_base(url: &str) -> &str {
    url.trim_end_matches('/')
}

struct NativeGateway {
    client: reqwest::blocking::Client,
    auth_path: PathBuf,
    auth: Arc<Mutex<StoredAuth>>,
    session_id: String,
}

impl NativeGateway {
    fn load(auth_path: PathBuf, session_id: String) -> Result<Self, String> {
        let raw = fs::read_to_string(&auth_path).map_err(|e| {
            format!(
                "cannot read desktop auth at {}: {e}. Sign in to the desktop app first or pass --auth-file.",
                auth_path.display()
            )
        })?;
        let auth: StoredAuth =
            serde_json::from_str(&raw).map_err(|e| format!("invalid auth.json: {e}"))?;
        if auth.base_url.trim().is_empty() || auth.access_token.trim().is_empty() {
            return Err("auth.json is missing baseUrl/accessToken".into());
        }
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(600))
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("build HTTP client: {e}"))?;
        Ok(Self {
            client,
            auth_path,
            auth: Arc::new(Mutex::new(auth)),
            session_id,
        })
    }

    fn snapshot(&self) -> StoredAuth {
        self.auth.lock().unwrap().clone()
    }

    fn refresh(&self) -> Result<StoredAuth, String> {
        let mut guard = self.auth.lock().unwrap();
        // Another process (the desktop app) may have rotated the single-use
        // refresh token already; use the newest token from disk before calling
        // refresh, otherwise the server treats this as replay and revokes the
        // whole device.
        let disk_auth = fs::read_to_string(&self.auth_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoredAuth>(&raw).ok())
            .filter(|a| !a.refresh_token.trim().is_empty() && !a.base_url.trim().is_empty());
        let current = match disk_auth {
            Some(latest) if latest.refresh_token != guard.refresh_token => {
                let access_changed = latest.access_token != guard.access_token;
                *guard = latest.clone();
                if access_changed {
                    return Ok(latest);
                }
                latest
            }
            Some(latest) => {
                *guard = latest.clone();
                latest
            }
            None => guard.clone(),
        };
        let url = format!("{}/api/native/v1/auth/refresh", trim_base(&current.base_url));
        let res = self
            .client
            .post(url)
            .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
            .json(&json!({"refreshToken": current.refresh_token}))
            .send()
            .map_err(|e| format!("token refresh failed: {e}"))?;
        let status = res.status().as_u16();
        let body: Value = res.json().unwrap_or(Value::Null);
        if status >= 400 {
            return Err(body
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .unwrap_or("Token refresh failed")
                .to_string());
        }
        let tokens = body.get("tokens").cloned().unwrap_or(Value::Null);
        let mut next = current;
        if let Some(v) = tokens.get("accessToken").and_then(Value::as_str) {
            next.access_token = v.to_string();
        }
        if let Some(v) = tokens.get("refreshToken").and_then(Value::as_str) {
            next.refresh_token = v.to_string();
        }
        if let Some(v) = tokens.get("accessExpiresAt").and_then(Value::as_str) {
            next.access_expires_at = v.to_string();
        }
        if let Some(v) = tokens.get("refreshExpiresAt").and_then(Value::as_str) {
            next.refresh_expires_at = v.to_string();
        }
        let json_text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        let tmp = self.auth_path.with_file_name(format!(
            ".auth.{}.tmp",
            std::process::id()
        ));
        if fs::write(&tmp, json_text).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
            }
            let _ = fs::rename(&tmp, &self.auth_path);
        }
        *guard = next.clone();
        Ok(next)
    }

    fn auth_error_code(body: &Value) -> &str {
        body.pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or("")
    }

    fn request_stream(&self, payload: &Value) -> Result<reqwest::blocking::Response, String> {
        let mut refreshed = false;
        let mut transport_attempts = 0u32;
        loop {
            let auth = self.snapshot();
            let url = format!("{}/api/native/v1/inference/chat", trim_base(&auth.base_url));
            let sent = self
                .client
                .post(url)
                .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                .header("Accept", "text/event-stream")
                .header("x-session-id", &self.session_id)
                .bearer_auth(&auth.access_token)
                .json(payload)
                .send();
            let res = match sent {
                Ok(res) => res,
                Err(e) => {
                    transport_attempts += 1;
                    if transport_attempts < 3 {
                        thread::sleep(Duration::from_millis(400 * u64::from(transport_attempts)));
                        continue;
                    }
                    return Err(format!("inference request failed after {transport_attempts} attempts: {e}"));
                }
            };
            let status = res.status().as_u16();
            if status == 401 && !refreshed {
                let body: Value = res.json().unwrap_or(Value::Null);
                if matches!(
                    Self::auth_error_code(&body),
                    "token_expired" | "token_revoked" | "unauthorized"
                ) {
                    refreshed = true;
                    self.refresh()?;
                    continue;
                }
                return Err(body
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Inference request failed")
                    .to_string());
            }
            if status >= 400 {
                let body: Value = res.json().unwrap_or(Value::Null);
                return Err(format!(
                    "{} (status {status})",
                    body.pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Inference request failed")
                ));
            }
            return Ok(res);
        }
    }

    fn get_json(&self, path: &str) -> Result<Value, String> {
        let mut refreshed = false;
        loop {
            let auth = self.snapshot();
            let url = format!("{}{}", trim_base(&auth.base_url), path);
            let res = self
                .client
                .get(url)
                .header(NATIVE_PROTOCOL_HEADER, NATIVE_PROTOCOL_VERSION.to_string())
                .header("Accept", "application/json")
                .bearer_auth(&auth.access_token)
                .send()
                .map_err(|e| format!("request failed: {e}"))?;
            let status = res.status().as_u16();
            let parsed: Value = res.json().unwrap_or(Value::Null);
            if status == 401 && !refreshed {
                if matches!(
                    Self::auth_error_code(&parsed),
                    "token_expired" | "token_revoked" | "unauthorized"
                ) {
                    refreshed = true;
                    self.refresh()?;
                    continue;
                }
            }
            if status >= 400 {
                return Err(parsed
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("API request failed")
                    .to_string());
            }
            return Ok(parsed);
        }
    }
}

fn handle_sse_frame(
    event: &str,
    data: Value,
    content: &mut String,
    reasoning: &mut String,
    finish_reason: &mut Option<String>,
    usage: &mut Option<TranscriptUsage>,
    tool_calls: &mut Vec<EngineToolCall>,
) -> Result<(), String> {
    match event {
        "content_delta" => {
            if let Some(text) = data.get("text").and_then(Value::as_str) {
                content.push_str(text);
            }
        }
        "reasoning_delta" => {
            if let Some(text) = data.get("text").and_then(Value::as_str) {
                reasoning.push_str(text);
            }
        }
        "tool_call" => {
            if let Some(name) = data.get("name").and_then(Value::as_str) {
                tool_calls.push(EngineToolCall {
                    id: data
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("call")
                        .to_string(),
                    name: name.to_string(),
                    arguments: data
                        .get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("{}")
                        .to_string(),
                });
            }
        }
        "usage" => {
            *usage = Some(TranscriptUsage {
                prompt_tokens: data.get("promptTokens").and_then(Value::as_u64),
                completion_tokens: data.get("completionTokens").and_then(Value::as_u64),
                total_tokens: data.get("totalTokens").and_then(Value::as_u64),
                cached_tokens: data.get("cachedTokens").and_then(Value::as_u64),
                energy_joules: data.get("energyJoules").and_then(Value::as_f64),
                energy_kwh: data.get("energyKwh").and_then(Value::as_f64),
                energy_duration_seconds: data.get("energyDurationSeconds").and_then(Value::as_f64),
                provider_model: data
                    .get("providerModel")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                ttft_ms: data.get("ttftMs").and_then(Value::as_u64),
                avg_tokens_per_second: data
                    .get("avgTokensPerSecond")
                    .and_then(Value::as_f64),
            });
        }
        "finish" => {
            if let Some(fr) = data.get("finishReason").and_then(Value::as_str) {
                *finish_reason = Some(fr.to_string());
            }
        }
        "start" | "tool_call_delta" => {}
        "error" => {
            return Err(data
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Inference stream error")
                .to_string());
        }
        _ => {}
    }
    Ok(())
}

impl ModelGateway for NativeGateway {
    fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String> {
        let mut sink = |_: agentchat_core::engine::ModelDelta| {};
        self.stream(request, &mut sink)
    }

    fn stream(
        &self,
        request: &ModelRequest,
        _on_delta: &mut dyn FnMut(agentchat_core::engine::ModelDelta),
    ) -> Result<ModelResponse, String> {
        let mut payload = json!({
            "model": request.model,
            "messages": request.messages,
            "stream": true
        });
        if let Some(effort) = request.reasoning_effort.as_deref().map(str::trim) {
            if !effort.is_empty() {
                payload["reasoning_effort"] = json!(effort);
            }
        }
        if !request.tools.is_empty() {
            payload["tools"] = json!(request.tools);
        }
        let res = self.request_stream(&payload)?;
        let mut reader = BufReader::new(res);
        let mut event = String::new();
        let mut data_lines: Vec<String> = Vec::new();
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut finish_reason: Option<String> = None;
        let mut usage: Option<TranscriptUsage> = None;
        let mut tool_calls: Vec<EngineToolCall> = Vec::new();
        let mut flush_frame = |event: &str, data_lines: &mut Vec<String>| -> Result<(), String> {
            if data_lines.is_empty() && event.is_empty() {
                return Ok(());
            }
            let raw = data_lines.join("\n");
            let data = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw.clone()));
            handle_sse_frame(
                event,
                data,
                &mut content,
                &mut reasoning,
                &mut finish_reason,
                &mut usage,
                &mut tool_calls,
            )
        };
        loop {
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
                    flush_frame(&event, &mut data_lines)?;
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
        if !data_lines.is_empty() {
            flush_frame(&event, &mut data_lines)?;
        }
        Ok(ModelResponse {
            content,
            reasoning: if reasoning.is_empty() { None } else { Some(reasoning) },
            tool_calls,
            finish_reason,
            usage,
        })
    }
}

// ── Live engine host ─────────────────────────────────────────────────────────

struct LiveHost {
    gateway: Arc<NativeGateway>,
    computer: Arc<dyn ComputerUseBackend>,
    workspace_root: PathBuf,
    session_id: String,
    model: String,
    max_iterations: usize,
    abort: Arc<AtomicBool>,
    depth: u32,
    quiet: bool,
    print_reasoning: bool,
}

fn compact_output(output: &str) -> String {
    if let Ok(mut value) = serde_json::from_str::<Value>(output) {
        if let Some(obj) = value.as_object_mut() {
            if let Some(img) = obj.remove("imageBase64") {
                obj.insert(
                    "imageBase64".into(),
                    json!(format!("<{} chars>", img.as_str().map(str::len).unwrap_or(0))),
                );
            }
        }
        let text = value.to_string();
        return text.chars().take(800).collect();
    }
    output.chars().take(800).collect()
}

impl EngineHost for LiveHost {
    fn emit(&self, event: EngineEvent) {
        if self.quiet {
            return;
        }
        match event {
            EngineEvent::ToolStart { tool_name, arguments, .. } => {
                let args = arguments.to_string();
                eprintln!("[tool] {tool_name} {}", args.chars().take(400).collect::<String>());
            }
            EngineEvent::ToolOutput { output, .. } => {
                eprintln!("[output] {}", compact_output(&output));
            }
            EngineEvent::ToolDone { tool_name, ok, duration_ms, error, .. } => {
                if ok {
                    eprintln!("[done] {tool_name} ({duration_ms} ms)");
                } else {
                    eprintln!(
                        "[FAILED] {tool_name} ({duration_ms} ms): {}",
                        error.unwrap_or_default()
                    );
                }
            }
            EngineEvent::Reasoning { text } if self.print_reasoning => {
                eprint!("{text}");
                let _ = std::io::stderr().flush();
            }
            EngineEvent::Content { text } if self.print_reasoning => {
                eprint!("{text}");
                let _ = std::io::stderr().flush();
            }
            EngineEvent::Error { message } => eprintln!("[error] {message}"),
            EngineEvent::Status { status, .. } => {
                if matches!(status.as_str(), "compacting" | "summarizing") {
                    eprintln!("[status] {status}");
                }
            }
            _ => {}
        }
    }

    fn request_approval(&self, _tool_call_id: &str, _request: &ToolRequest) -> ApprovalDecision {
        ApprovalDecision::AllowSession
    }

    fn execute_cloud(&self, _tool: &str, _args: &Value) -> Result<Value, String> {
        Err("Cloud tools are unavailable in the live local harness.".into())
    }

    fn computer_use(&self, args: &Value) -> ToolResult {
        execute_computer_action(self.computer.as_ref(), args)
    }

    fn spawn_subagent(&self, tool_call_id: &str, prompt: &str) -> Result<String, String> {
        if self.depth >= 2 {
            return Err("Subagent nesting limit reached.".into());
        }
        let workspace = Workspace::new(&self.workspace_root)?;
        let tools = LocalToolExecutor::new(workspace);
        let mut policy = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
        policy.computer_use_granted = true;
        let host = LiveHost {
            gateway: self.gateway.clone(),
            computer: self.computer.clone(),
            workspace_root: self.workspace_root.clone(),
            session_id: format!("{}-sub-{tool_call_id}", self.session_id),
            model: self.model.clone(),
            max_iterations: 40,
            abort: self.abort.clone(),
            depth: self.depth + 1,
            quiet: self.quiet,
            print_reasoning: false,
        };
        let input = TurnInput {
            chat_id: host.session_id.clone(),
            model: self.model.clone(),
            user_message: prompt.to_string(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: host.max_iterations,
            system_prompt: Some(default_local_system_prompt()),
            custom_agent_instructions: None,
            workspace_manifest: None,
            attachments: Vec::new(),
        };
        match run_turn(
            &input,
            &host,
            self.gateway.as_ref(),
            &tools,
            &mut policy,
            Some(self.computer.as_ref()),
        ) {
            Ok(outcome) => Ok(outcome.content),
            Err(failure) => Ok(format!(
                "Subagent failed: {} (partial: {})",
                failure.message, failure.partial.content
            )),
        }
    }

    fn should_abort(&self) -> bool {
        self.abort.load(Ordering::Relaxed)
    }
}

fn run_agent(flags_map: &HashMap<String, String>, flags: &[String]) -> Result<i32, String> {
    let session_id = flags_map
        .get("chat-id")
        .cloned()
        .unwrap_or_else(|| format!("agentchat-live-{}", std::process::id()));
    let auth_path = flags_map
        .get("auth-file")
        .map(PathBuf::from)
        .unwrap_or_else(default_auth_path);
    let gateway = Arc::new(NativeGateway::load(auth_path, session_id.clone())?);

    let model = flags_map
        .get("model")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_LIVE_MODEL"]))
        .or_else(|| {
            gateway
                .get_json("/api/native/v1/models")
                .ok()
                .and_then(|body| {
                    body.get("defaultModel")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            body.get("models")
                                .and_then(Value::as_array)
                                .and_then(|arr| arr.first())
                                .and_then(|m| m.get("id"))
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                })
        })
        .ok_or_else(|| "no model specified and the server catalog returned none; pass --model".to_string())?;
    let reasoning_effort = flags_map
        .get("reasoning-effort")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_REASONING_EFFORT"]));
    let max_iterations = flags_map
        .get("max-iterations")
        .map(|s| s.parse::<usize>().map_err(|_| format!("invalid max-iterations: {s}")))
        .transpose()?
        .unwrap_or(120)
        .clamp(1, 500);
    let max_seconds = flags_map
        .get("max-seconds")
        .map(|s| s.parse::<u64>().map_err(|_| format!("invalid max-seconds: {s}")))
        .transpose()?
        .unwrap_or(300)
        .clamp(5, 3600);
    let workspace_root = if let Some(dir) = flags_map.get("workspace") {
        PathBuf::from(dir)
    } else {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        env::temp_dir().join(format!("agentchat-live-{secs}-{}", std::process::id()))
    };
    fs::create_dir_all(&workspace_root)
        .map_err(|e| format!("create workspace {}: {e}", workspace_root.display()))?;

    let instruction = if let Some(text) = flags_map.get("instruction") {
        text.clone()
    } else if let Some(path) = flags_map.get("instruction-file") {
        fs::read_to_string(path).map_err(|e| format!("read instruction file {path}: {e}"))?
    } else {
        let mut buffer = String::new();
        std::io::stdin()
            .read_to_string(&mut buffer)
            .map_err(|e| format!("read instruction from stdin: {e}"))?;
        buffer
    };
    let instruction = instruction.trim().to_string();
    if instruction.is_empty() {
        return Err("empty instruction".into());
    }

    let workspace = Workspace::new(&workspace_root)?;
    let tools = LocalToolExecutor::new(workspace);
    let abort = Arc::new(AtomicBool::new(false));
    {
        let abort = abort.clone();
        let deadline = Instant::now() + Duration::from_secs(max_seconds);
        thread::spawn(move || {
            while Instant::now() < deadline {
                if abort.load(Ordering::Relaxed) {
                    return;
                }
                thread::sleep(Duration::from_millis(200));
            }
            abort.store(true, Ordering::Relaxed);
        });
    }
    let host = LiveHost {
        gateway: gateway.clone(),
        computer: Arc::new(X11CommandBackend),
        workspace_root: workspace_root.clone(),
        session_id: session_id.clone(),
        model: model.clone(),
        max_iterations,
        abort: abort.clone(),
        depth: 0,
        quiet: flags.iter().any(|f| f == "quiet"),
        print_reasoning: flags.iter().any(|f| f == "print-reasoning"),
    };
    let mut policy = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
    policy.computer_use_granted = true;
    let input = TurnInput {
        chat_id: session_id,
        model: model.clone(),
        user_message: instruction,
        prior_messages: vec![],
        reasoning_effort,
        max_iterations,
        system_prompt: None,
        custom_agent_instructions: None,
        workspace_manifest: None,
        attachments: Vec::<TurnAttachment>::new(),
    };
    eprintln!(
        "[live] model={model} workspace={} max_iterations={max_iterations} max_seconds={max_seconds}",
        workspace_root.display()
    );
    let started = Instant::now();
    let result = run_turn(
        &input,
        &host,
        gateway.as_ref(),
        &tools,
        &mut policy,
        Some(host.computer.as_ref()),
    );
    let workspace_shots: Vec<String> = fs::read_dir(workspace_root.join("temp"))
        .ok()
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    if name.starts_with("computer-screenshot-") {
                        Some(e.path().to_string_lossy().to_string())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    match result {
        Ok(outcome) => {
            if let Some(path) = flags_map.get("transcript") {
                let text = serde_json::to_string_pretty(&outcome).map_err(|e| e.to_string())?;
                fs::write(path, text).map_err(|e| format!("write transcript: {e}"))?;
            }
            eprintln!(
                "[live] done in {} ms, {} tool call(s), workspace={}",
                started.elapsed().as_millis(),
                outcome.tool_calls.len(),
                workspace_root.display()
            );
            for shot in &workspace_shots {
                eprintln!("[shot] {shot}");
            }
            println!("{}", outcome.content);
            Ok(0)
        }
        Err(failure) => {
            if let Some(path) = flags_map.get("transcript") {
                if let Ok(text) = serde_json::to_string_pretty(&failure.partial) {
                    let _ = fs::write(path, text);
                }
            }
            eprintln!(
                "[live] FAILED after {} ms: {}{}",
                started.elapsed().as_millis(),
                failure.message,
                if abort.load(Ordering::Relaxed) {
                    " (timeout/abort flag set)"
                } else {
                    ""
                }
            );
            for shot in &workspace_shots {
                eprintln!("[shot] {shot}");
            }
            if !failure.partial.content.is_empty() {
                println!("{}", failure.partial.content);
            }
            Ok(1)
        }
    }
}

fn print_help() {
    println!(
        "agentchat-live {VERSION}\n\n\
Developer live-test harness for AgentChat (run on the real desktop).\n\n\
Subcommands:\n  \
actions [--json JSON | --file FILE] [--shots-dir DIR] [--stop-on-error 0|1]\n      \
Execute computer_use action JSON directly against the local backend.\n      \
Prints one JSON result per action and saves screenshots to DIR.\n  \
agent [--instruction TEXT | --instruction-file FILE] [options]\n      \
Run the real local engine turn (model + tools + computer_use) via the desktop auth/native API.\n      \
Options: --model ID, --reasoning-effort L, --max-iterations N, --max-seconds N,\n      \
--workspace DIR, --transcript FILE, --auth-file PATH, --chat-id ID,\n      \
--print-reasoning, --quiet. Prints final answer to stdout, events/screenshots to stderr.\n\n\
Examples:\n  \
scripts/computer-live.sh actions --json '[{{\"action\":\"screen_size\"}},{{\"action\":\"windows\"}},{{\"action\":\"screenshot\"}}]' --shots-dir temp/live-shots\n  \
scripts/computer-live.sh agent --instruction 'Open a new tab, type example.com and press Enter.' --max-seconds 120\n"
    );
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(subcommand) = args.first().map(String::as_str) else {
        print_help();
        std::process::exit(2);
    };
    if subcommand == "--help" || subcommand == "help" || subcommand == "-h" {
        print_help();
        return;
    }
    if subcommand == "--version" || subcommand == "version" {
        println!("agentchat-live {VERSION}");
        return;
    }
    let rest = &args[1..];
    let outcome = match subcommand {
        "actions" => parse_flags(rest).and_then(|(flags_map, _flags)| run_actions(&flags_map)),
        "agent" => parse_flags(rest).and_then(|(flags_map, flags)| run_agent(&flags_map, &flags)),
        other => Err(format!("unknown subcommand: {other}")),
    };
    match outcome {
        Ok(code) => std::process::exit(code),
        Err(message) => {
            eprintln!("agentchat-live error: {message}");
            std::process::exit(2);
        }
    }
}
