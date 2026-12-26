//! Local agent loop: model turns, tool dispatch, permission checks, events.

use std::time::Instant;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::computer::{execute_computer_action, ComputerUseBackend};
use crate::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionMode, PermissionOutcome, ToolCategory, ToolRequest,
};
use crate::protocol::{TranscriptSegment, TranscriptToolCall, TranscriptUsage};
use crate::tools::{
    approval_detail, local_tool_specs, safe_truncate_boundary, tool_request_for,
    LocalToolExecutor, ToolResult,
};

const MAX_HISTORY_IMAGES: usize = 6;
const MAX_HISTORY_IMAGE_BYTES: usize = 12 * 1024 * 1024;
const MAX_LOADED_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

fn image_mime_for_path(path: &str) -> Option<&'static str> {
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

fn load_workspace_image(
    workspace: &crate::tools::Workspace,
    rel: &str,
) -> Result<(String, String, usize), String> {
    let mime = image_mime_for_path(rel)
        .ok_or_else(|| format!("{rel}: unsupported image type (use png, jpeg, webp or gif)"))?;
    let full = workspace.resolve_existing(rel)?;
    if !full.is_file() {
        return Err(format!("{rel}: not a file"));
    }
    let meta = std::fs::metadata(&full).map_err(|e| format!("{rel}: {e}"))?;
    if meta.len() > MAX_LOADED_IMAGE_BYTES {
        return Err(format!(
            "{rel}: image is too large ({} bytes > {} bytes)",
            meta.len(),
            MAX_LOADED_IMAGE_BYTES
        ));
    }
    let bytes = std::fs::read(&full).map_err(|e| format!("{rel}: {e}"))?;
    if bytes.len() as u64 > MAX_LOADED_IMAGE_BYTES {
        return Err(format!("{rel}: image is too large"));
    }
    let bytes_len = bytes.len();
    let data_url = format!(
        "data:{};base64,{}",
        mime,
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    );
    Ok((mime.to_string(), data_url, bytes_len))
}

fn image_paths_from_args(args: &Value) -> Vec<String> {
    if let Some(items) = args.get("paths").and_then(|v| v.as_array()) {
        let mut out = Vec::new();
        for item in items {
            if let Some(s) = item.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
        }
        return out;
    }
    if let Some(s) = args.get("path").and_then(|v| v.as_str()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return vec![trimmed.to_string()];
        }
    }
    Vec::new()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineToolCall {
    pub id: String,
    pub name: String,
    /// JSON string exactly as returned by the model
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelRequest {
    pub chat_id: String,
    pub model: String,
    pub messages: Vec<Value>,
    pub tools: Vec<Value>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ModelResponse {
    pub content: String,
    pub reasoning: Option<String>,
    pub tool_calls: Vec<EngineToolCall>,
    pub finish_reason: Option<String>,
    pub usage: Option<TranscriptUsage>,
}

#[derive(Debug, Clone)]
pub enum ModelDelta {
    Content(String),
    Reasoning(String),
    ToolCallDelta {
        index: usize,
        id: Option<String>,
        name: Option<String>,
        arguments_delta: Option<String>,
    },
}

pub trait ModelGateway: Send + Sync {
    fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String>;

    /// Streaming variant: callers emit deltas as they arrive. The default
    /// emits the complete result at once so non-streaming fakes stay simple.
    fn stream(
        &self,
        request: &ModelRequest,
        on_delta: &mut dyn FnMut(ModelDelta),
    ) -> Result<ModelResponse, String> {
        let response = self.complete(request)?;
        if let Some(reasoning) = &response.reasoning {
            if !reasoning.is_empty() {
                on_delta(ModelDelta::Reasoning(reasoning.clone()));
            }
        }
        if !response.content.is_empty() {
            on_delta(ModelDelta::Content(response.content.clone()));
        }
        Ok(response)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum EngineEvent {
    Status { status: String, #[serde(default)] step: Option<String> },
    Content { text: String },
    Reasoning { text: String },
    ToolStart { tool_call_id: String, tool_name: String, arguments: Value },
    ToolOutput { tool_call_id: String, output: String },
    ToolDone { tool_call_id: String, tool_name: String, ok: bool, duration_ms: u64, #[serde(default)] error: Option<String> },
    ApprovalRequest {
        tool_call_id: String,
        tool_name: String,
        description: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default)]
        arguments: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Artifact { name: String, size: u64, path: String },
    Error { message: String },
    Done { content: String, #[serde(default)] reasoning: Option<String>, tool_calls: u32, duration_ms: u64 },
}

pub trait EngineHost: Send + Sync {
    fn emit(&self, event: EngineEvent);
    fn request_approval(&self, tool_call_id: &str, request: &ToolRequest) -> ApprovalDecision;
    fn execute_cloud(&self, tool: &str, args: &Value) -> Result<Value, String>;
    fn computer_use(&self, args: &Value) -> ToolResult;
    fn spawn_subagent(&self, tool_call_id: &str, prompt: &str) -> Result<String, String>;
    /// Workspace-relative paths of images the user/model explicitly loaded into
    /// the main conversation context for this chat.
    fn loaded_images(&self) -> Vec<String> {
        Vec::new()
    }
    /// Persist the loaded-image list for this chat.
    fn save_loaded_images(&self, _paths: &[String]) -> Result<(), String> {
        Ok(())
    }
    /// Extra tool specs offered to the model beyond local tools (e.g. cloud_*
    /// and mcp__* tools). Each spec is OpenAI function-tool JSON.
    fn extra_tools(&self) -> Vec<Value> {
        Vec::new()
    }
    /// Abort flag polled by the loop between steps.
    fn should_abort(&self) -> bool {
        false
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TurnAttachment {
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TurnInput {
    pub chat_id: String,
    pub model: String,
    pub user_message: String,
    pub prior_messages: Vec<Value>,
    pub reasoning_effort: Option<String>,
    pub max_iterations: usize,
    pub system_prompt: Option<String>,
    pub workspace_manifest: Option<String>,
    pub attachments: Vec<TurnAttachment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnOutcome {
    pub content: String,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub content_segments: Vec<TranscriptSegment>,
    #[serde(default)]
    pub reasoning_segments: Vec<TranscriptSegment>,
    #[serde(default)]
    pub tool_calls: Vec<TranscriptToolCall>,
    #[serde(default)]
    pub usage: Option<TranscriptUsage>,
    #[serde(default)]
    pub finish_reason: Option<String>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TurnFailure {
    pub message: String,
    pub cancelled: bool,
    pub partial: TurnOutcome,
}

impl std::fmt::Display for TurnFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for TurnFailure {}

fn tool_definition(name: &str, description: &str, parameters: Value) -> Value {
    json!({
        "type": "function",
        "function": {"name": name, "description": description, "parameters": parameters}
    })
}

pub fn local_tool_definitions() -> Vec<Value> {
    local_tool_specs()
        .into_iter()
        .map(|s| tool_definition(&s.name, &s.description, s.parameters))
        .collect()
}

fn normalize_arguments(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    serde_json::from_str(trimmed).unwrap_or_else(|_| json!({"_raw": trimmed}))
}

fn tool_value_to_text(value: &Value) -> String {
    match value.get("result") {
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
        None => value.to_string(),
    }
}

/// Approximate character cost of one message for compaction.
///
/// Inline `image_url` data URLs are counted as a small fixed budget instead of
/// their raw multi-megabyte base64 length. Images are pruned separately by
/// count/byte budget (`build_prior_messages` and the server-side image policy);
/// counting base64 here compacted away the entire text history on every
/// image turn.
fn message_budget_size(message: &Value) -> usize {
    fn payload_size(value: &Value) -> usize {
        match value {
            Value::String(text) => text.len(),
            Value::Array(items) => items.iter().map(payload_size).sum(),
            Value::Object(map) => map
                .iter()
                .map(|(key, value)| {
                    if key == "image_url" || key == "input_image" {
                        2_000
                    } else {
                        key.len() + payload_size(value)
                    }
                })
                .sum(),
            _ => value.to_string().len(),
        }
    }
    let content = message.get("content").map(payload_size).unwrap_or(0);
    let tool_calls = message
        .get("tool_calls")
        .map(|v| v.to_string().len())
        .unwrap_or(0);
    content + tool_calls + 64
}

/// Basic context compaction: keep the leading system message and the newest
/// messages while dropping the oldest non-system messages when the total
/// estimated character count exceeds `max_chars`. Image data is accounted for
/// with a fixed cost (see `message_budget_size`) so it does not evict text.
pub fn compact_messages(messages: &mut Vec<Value>, max_chars: usize) {
    let total: usize = messages.iter().map(message_budget_size).sum();
    if total <= max_chars || messages.len() <= 4 {
        return;
    }
    let removed = messages.len();
    while messages.len() > 4 {
        let projected: usize = messages.iter().map(message_budget_size).sum();
        if projected <= max_chars {
            break;
        }
        // Never drop the leading system message; drop the oldest non-system.
        let idx = messages
            .iter()
            .position(|m| m.get("role").and_then(|r| r.as_str()) != Some("system"))
            .unwrap_or(0);
        messages.remove(idx);
    }
    let dropped = removed - messages.len();
    if dropped > 0 {
        let insert_at = messages
            .iter()
            .position(|m| m.get("role").and_then(|r| r.as_str()) != Some("system"))
            .unwrap_or(0);
        messages.insert(
            insert_at,
            json!({"role": "system", "content": format!("[{dropped} earlier messages compacted away]")}),
        );
    }
}

fn append_segment(segments: &mut Vec<TranscriptSegment>, current: &mut String, tool_index: u32) {
    if !current.trim().is_empty() {
        segments.push(TranscriptSegment {
            text: current.clone(),
            before_tool_index: tool_index as i64,
        });
        current.clear();
    }
}

fn missing_suffix<'a>(streamed: &str, final_text: &'a str) -> Option<&'a str> {
    if final_text == streamed {
        return None;
    }
    if streamed.is_empty() {
        return Some(final_text);
    }
    match final_text.strip_prefix(streamed) {
        Some(rest) if !rest.is_empty() => Some(rest),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn make_outcome(
    started: &Instant,
    all_content: &str,
    all_reasoning: &str,
    content_segments: &mut Vec<TranscriptSegment>,
    reasoning_segments: &mut Vec<TranscriptSegment>,
    current_content_seg: &mut String,
    current_reasoning_seg: &mut String,
    tool_index: u32,
    tool_calls: &[TranscriptToolCall],
    usage: &Option<TranscriptUsage>,
    finish_reason: &Option<String>,
) -> TurnOutcome {
    append_segment(content_segments, current_content_seg, tool_index);
    append_segment(reasoning_segments, current_reasoning_seg, tool_index);
    TurnOutcome {
        content: all_content.to_string(),
        reasoning: if all_reasoning.is_empty() {
            None
        } else {
            Some(all_reasoning.to_string())
        },
        content_segments: content_segments.clone(),
        reasoning_segments: reasoning_segments.clone(),
        tool_calls: tool_calls.to_vec(),
        usage: usage.clone(),
        finish_reason: finish_reason.clone(),
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

pub fn summarize_preamble(content: &str) -> Option<String> {
    let line = content
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    let normalized = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return None;
    }
    let mut out: String = normalized.chars().take(240).collect();
    if normalized.chars().count() > 240 {
        out.push('…');
    }
    Some(out)
}

pub fn fallback_approval_summary(tool_name: &str, args: &Value) -> String {
    match tool_name {
        "shell" => "Run a shell command in the workspace.".into(),
        "file_read" => "Read a file from the workspace.".into(),
        "file_write" => "Write a file in the workspace.".into(),
        "file_edit" => "Edit a file in the workspace.".into(),
        "file_delete" => "Delete a file or folder in the workspace.".into(),
        "file_list" => "List files in the workspace.".into(),
        "file_search" => "Search workspace files.".into(),
        "computer_use" => {
            if args.get("actions").is_some() {
                return "Run a batch of computer actions.".into();
            }
            match args.get("action").and_then(|v| v.as_str()).unwrap_or("") {
                "screenshot" => "Take a screenshot of the screen.".into(),
                "click" | "double_click" | "right_click" => "Click the mouse on the screen.".into(),
                "move" | "move_relative" => "Move the mouse pointer.".into(),
                "drag" => "Drag the mouse on the screen.".into(),
                "type" => "Type text on the screen.".into(),
                "key" | "key_down" | "key_up" => "Send a key press.".into(),
                "scroll" => "Scroll the screen.".into(),
                "wait" => "Wait for the screen to settle.".into(),
                "clipboard_set" | "clipboard_get" | "paste" => "Use the clipboard.".into(),
                "launch" => "Open an application on the desktop.".into(),
                _ => "Use computer control.".into(),
            }
        },
        "spawn_subagent" => "Run a focused subagent.".into(),
        _ if tool_name.starts_with("cloud_") => format!("Run the cloud tool {tool_name}."),
        _ if tool_name.starts_with("mcp__") => format!("Run the MCP tool {tool_name}."),
        _ => format!("Run the {tool_name} tool."),
    }
}

fn is_image_mime(mime: &str) -> bool {
    matches!(
        mime.to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    )
}

#[derive(Debug, Clone)]
struct AttachmentRef {
    name: String,
    path: String,
    mime_type: String,
    size: u64,
}

fn parse_attachment_refs(tool_payload: &str) -> Vec<AttachmentRef> {
    #[derive(Deserialize)]
    struct Payload {
        #[serde(default)]
        attachments: Vec<RawRef>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RawRef {
        #[serde(default)]
        name: String,
        #[serde(default)]
        path: String,
        #[serde(default, alias = "mime_type")]
        mime_type: String,
        #[serde(default)]
        size: u64,
    }
    let Ok(payload) = serde_json::from_str::<Payload>(tool_payload) else {
        return Vec::new();
    };
    payload
        .attachments
        .into_iter()
        .map(|r| AttachmentRef {
            name: if r.name.is_empty() {
                r.path
                    .rsplit('/')
                    .next()
                    .unwrap_or("attachment")
                    .to_string()
            } else {
                r.name
            },
            path: r.path,
            mime_type: r.mime_type,
            size: r.size,
        })
        .collect()
}

struct PlannedPriorMessage {
    role: String,
    content: String,
    refs: Vec<AttachmentRef>,
    /// Indexed by attachment position: Some(data_url) means include; None for
    /// non-images / omitted images.
    images: Vec<Option<String>>,
    omitted: Vec<bool>,
}

fn build_prior_messages(
    prior_messages: &[Value],
    tools: &LocalToolExecutor,
    current_images: usize,
    current_image_bytes: usize,
) -> Vec<Value> {
    let mut planned: Vec<PlannedPriorMessage> = prior_messages
        .iter()
        .map(|m| {
            let role = m
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("user")
                .to_string();
            let content = m
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let refs = if role == "user" {
                m.get("tool_payload")
                    .and_then(|v| v.as_str())
                    .map(parse_attachment_refs)
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let len = refs.len();
            PlannedPriorMessage {
                role,
                content,
                refs,
                images: vec![None; len],
                omitted: vec![false; len],
            }
        })
        .collect();

    // Decide which historical images fit in the recent-image budget, walking
    // newest -> oldest so older images are replaced with a text placeholder.
    let mut image_count = current_images;
    let mut image_bytes = current_image_bytes;
    for msg in planned.iter_mut().rev() {
        if msg.refs.is_empty() {
            continue;
        }
        for idx in (0..msg.refs.len()).rev() {
            let att = &msg.refs[idx];
            if !is_image_mime(&att.mime_type) {
                continue;
            }
            if image_count >= MAX_HISTORY_IMAGES {
                msg.omitted[idx] = true;
                continue;
            }
            let Ok(full) = tools.workspace.resolve_existing(&att.path) else {
                msg.omitted[idx] = true;
                continue;
            };
            if !full.is_file() {
                msg.omitted[idx] = true;
                continue;
            }
            let meta_size = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(att.size);
            if image_bytes.saturating_add(meta_size as usize) > MAX_HISTORY_IMAGE_BYTES {
                msg.omitted[idx] = true;
                continue;
            }
            let Ok(bytes) = std::fs::read(&full) else {
                msg.omitted[idx] = true;
                continue;
            };
            if image_bytes.saturating_add(bytes.len()) > MAX_HISTORY_IMAGE_BYTES {
                msg.omitted[idx] = true;
                continue;
            }
            let data_url = format!(
                "data:{};base64,{}",
                att.mime_type,
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            );
            image_count += 1;
            image_bytes += bytes.len();
            msg.images[idx] = Some(data_url);
        }
    }

    planned
        .into_iter()
        .map(|msg| {
            if msg.role != "user" || msg.refs.is_empty() {
                return json!({"role": msg.role, "content": msg.content});
            }
            let mut text = msg.content;
            for (idx, att) in msg.refs.iter().enumerate() {
                if msg.omitted[idx] {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(&format!("[Earlier attached image omitted: {}]", att.name));
                }
            }
            let mut parts = Vec::new();
            let has_images = msg.images.iter().any(|i| i.is_some());
            if !has_images {
                return json!({"role": msg.role, "content": text});
            }
            if !text.is_empty() {
                parts.push(json!({"type": "text", "text": text}));
            }
            for image in &msg.images {
                if let Some(url) = image {
                    parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
                }
            }
            json!({"role": msg.role, "content": parts})
        })
        .collect()
}

/// Run one user turn through the agent loop. Emits EngineEvents through `host`
/// and returns the final assistant message projection.
#[allow(clippy::too_many_arguments)]
pub fn run_turn(
    input: &TurnInput,
    host: &dyn EngineHost,
    gateway: &dyn ModelGateway,
    tools: &LocalToolExecutor,
    policy: &mut EffectivePolicy,
    computer: Option<&dyn ComputerUseBackend>,
) -> Result<TurnOutcome, TurnFailure> {
    let started = Instant::now();
    host.emit(EngineEvent::Status {
        status: "thinking".into(),
        step: None,
    });

    let mut messages: Vec<Value> = Vec::new();
    let mut system_prompt = input
        .system_prompt
        .clone()
        .unwrap_or_else(default_local_system_prompt);
    if input.system_prompt.is_none()
        && policy.effective_mode() == PermissionMode::FullAccess
    {
        system_prompt.push_str(
            "\n\nFull access is enabled for this chat: approvals are automatic, including shell and computer control. Still be careful with destructive, shell, computer-control and external actions; perform only what the user asked for, prefer reversible steps, and never surprise the user with side effects.",
        );
    }
    let system_content = match &input.workspace_manifest {
        Some(manifest) if !manifest.trim().is_empty() => {
            format!("{system_prompt}\n\n{}", manifest.trim())
        }
        _ => system_prompt,
    };
    messages.push(json!({"role": "system", "content": system_content}));

    let current_images: Vec<&TurnAttachment> = input
        .attachments
        .iter()
        .filter(|a| a.data_url.is_some() && is_image_mime(&a.mime_type))
        .collect();
    let current_image_bytes: usize = current_images
        .iter()
        .map(|a| a.size as usize)
        .sum();
    let mut loaded_paths = host.loaded_images();
    let mut loaded_parts: Vec<Value> = Vec::new();
    let mut loaded_count = 0usize;
    let mut loaded_bytes = 0usize;
    let mut visible_loaded: Vec<String> = Vec::new();
    for path in &loaded_paths {
        if loaded_count >= MAX_HISTORY_IMAGES {
            break;
        }
        match load_workspace_image(&tools.workspace, path) {
            Ok((_mime, data_url, bytes_len)) => {
                if loaded_bytes.saturating_add(bytes_len) > MAX_HISTORY_IMAGE_BYTES {
                    break;
                }
                loaded_bytes += bytes_len;
                loaded_count += 1;
                visible_loaded.push(path.clone());
                loaded_parts.push(json!({
                    "type": "image_url",
                    "image_url": {"url": data_url}
                }));
            }
            Err(_) => {}
        }
    }
    if visible_loaded.len() != loaded_paths.len() {
        let cleaned: Vec<String> = loaded_paths
            .iter()
            .filter(|p| visible_loaded.contains(p))
            .cloned()
            .collect();
        if cleaned.len() != loaded_paths.len() {
            let _ = host.save_loaded_images(&cleaned);
            loaded_paths = cleaned;
        }
    }
    let prior = build_prior_messages(
        &input.prior_messages,
        tools,
        current_images.len() + loaded_count,
        current_image_bytes + loaded_bytes,
    );
    messages.extend(prior);
    if !loaded_parts.is_empty() {
        let mut parts = vec![json!({
            "type": "text",
            "text": format!(
                "[Loaded images in this chat, currently visible to you: {}]",
                visible_loaded.join(", ")
            )
        })];
        parts.extend(loaded_parts);
        messages.push(json!({"role": "user", "content": parts}));
    }

    let current_content = if current_images.is_empty() {
        json!(input.user_message)
    } else {
        let mut parts = vec![json!({"type": "text", "text": input.user_message})];
        for att in &current_images {
            if let Some(url) = &att.data_url {
                parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
            }
        }
        Value::Array(parts)
    };
    messages.push(json!({"role": "user", "content": current_content}));
    compact_messages(&mut messages, 180_000);

    let mut tool_defs = local_tool_definitions();
    tool_defs.extend(host.extra_tools());
    let max_iterations = if input.max_iterations == 0 {
        250
    } else {
        input.max_iterations
    };

    let mut all_content = String::new();
    let mut all_reasoning = String::new();
    let mut content_segments: Vec<TranscriptSegment> = Vec::new();
    let mut reasoning_segments: Vec<TranscriptSegment> = Vec::new();
    let mut current_content_seg = String::new();
    let mut current_reasoning_seg = String::new();
    let mut transcript_tool_calls: Vec<TranscriptToolCall> = Vec::new();
    let mut total_tool_calls: u32 = 0;
    let mut usage: Option<TranscriptUsage> = None;
    let mut finish_reason: Option<String> = None;

    macro_rules! fail_turn {
        ($message:expr, $cancelled:expr) => {{
            let message: String = $message;
            host.emit(EngineEvent::Error {
                message: message.clone(),
            });
            let partial = make_outcome(
                &started,
                &all_content,
                &all_reasoning,
                &mut content_segments,
                &mut reasoning_segments,
                &mut current_content_seg,
                &mut current_reasoning_seg,
                total_tool_calls,
                &transcript_tool_calls,
                &usage,
                &finish_reason,
            );
            return Err(TurnFailure {
                message,
                cancelled: $cancelled,
                partial,
            });
        }};
    }

    let mut wrap_up_warned = false;
    let mut urgent_warned = false;
    let soft_budget_enabled = max_iterations >= 30;
    for iteration in 0..max_iterations {
        if host.should_abort() {
            fail_turn!("Run cancelled by user.".to_string(), true);
        }
        if iteration > 0 {
            host.emit(EngineEvent::Status {
                status: "thinking".into(),
                step: None,
            });
        }
        if soft_budget_enabled {
            let remaining = max_iterations.saturating_sub(iteration);
            if !wrap_up_warned && remaining <= 30 {
                messages.push(json!({
                    "role": "user",
                    "content": format!(
                        "[System notice: This run has {remaining} model turns left out of {max_iterations}. Start converging now: stop exploring, keep tool usage minimal, and move toward giving the user your final answer soon.]"
                    )
                }));
                wrap_up_warned = true;
            }
            if !urgent_warned && remaining <= 8 {
                messages.push(json!({
                    "role": "user",
                    "content": format!(
                        "[System notice: Only {remaining} model turns remain. Do not start new work. Finish up now and give the user your final answer, summarizing what is completed and anything left unfinished.]"
                    )
                }));
                urgent_warned = true;
            }
        }
        let request = ModelRequest {
            chat_id: input.chat_id.clone(),
            model: input.model.clone(),
            messages: messages.clone(),
            tools: tool_defs.clone(),
            reasoning_effort: input.reasoning_effort.clone(),
        };
        let mut iter_content = String::new();
        let mut iter_reasoning = String::new();
        let stream_result = {
            let mut on_delta = |delta: ModelDelta| match delta {
                ModelDelta::Content(text) => {
                    if !text.is_empty() {
                        iter_content.push_str(&text);
                        all_content.push_str(&text);
                        current_content_seg.push_str(&text);
                        host.emit(EngineEvent::Content { text });
                    }
                }
                ModelDelta::Reasoning(text) => {
                    if !text.is_empty() {
                        iter_reasoning.push_str(&text);
                        all_reasoning.push_str(&text);
                        current_reasoning_seg.push_str(&text);
                        host.emit(EngineEvent::Reasoning { text });
                    }
                }
                ModelDelta::ToolCallDelta { .. } => {}
            };
            gateway.stream(&request, &mut on_delta)
        };
        let response = match stream_result {
            Ok(r) => r,
            Err(e) => {
                let cancelled = host.should_abort() || e.to_ascii_lowercase().contains("cancelled");
                fail_turn!(e, cancelled);
            }
        };
        if host.should_abort() {
            fail_turn!("Run cancelled by user.".to_string(), true);
        }
        if !response.content.is_empty() {
            if let Some(suffix) = missing_suffix(&iter_content, &response.content) {
                all_content.push_str(suffix);
                current_content_seg.push_str(suffix);
                host.emit(EngineEvent::Content {
                    text: suffix.to_string(),
                });
            }
        }
        if let Some(reasoning) = &response.reasoning {
            if !reasoning.is_empty() {
                if let Some(suffix) = missing_suffix(&iter_reasoning, reasoning) {
                    all_reasoning.push_str(suffix);
                    current_reasoning_seg.push_str(suffix);
                    host.emit(EngineEvent::Reasoning {
                        text: suffix.to_string(),
                    });
                }
            }
        }
        if let Some(u) = response.usage.clone() {
            merge_usage(&mut usage, &u);
        }
        if response.finish_reason.is_some() {
            finish_reason = response.finish_reason.clone();
        }
        let assistant_content = if response.content.is_empty() {
            iter_content.clone()
        } else {
            response.content.clone()
        };

        if response.tool_calls.is_empty() {
            append_segment(
                &mut content_segments,
                &mut current_content_seg,
                total_tool_calls,
            );
            append_segment(
                &mut reasoning_segments,
                &mut current_reasoning_seg,
                total_tool_calls,
            );
            let duration_ms = started.elapsed().as_millis() as u64;
            host.emit(EngineEvent::Done {
                content: all_content.clone(),
                reasoning: if all_reasoning.is_empty() {
                    None
                } else {
                    Some(all_reasoning.clone())
                },
                tool_calls: total_tool_calls,
                duration_ms,
            });
            return Ok(TurnOutcome {
                content: all_content,
                reasoning: if all_reasoning.is_empty() {
                    None
                } else {
                    Some(all_reasoning)
                },
                content_segments,
                reasoning_segments,
                tool_calls: transcript_tool_calls,
                usage,
                finish_reason,
                duration_ms,
            });
        }

        // Flush current channel text at the tool boundary.
        append_segment(&mut content_segments, &mut current_content_seg, total_tool_calls);
        append_segment(&mut reasoning_segments, &mut current_reasoning_seg, total_tool_calls);

        let assistant_tool_calls: Vec<Value> = response
            .tool_calls
            .iter()
            .map(|tc| {
                json!({
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": tc.arguments}
                })
            })
            .collect();
        messages.push(json!({
            "role": "assistant",
            "content": assistant_content.clone(),
            "tool_calls": assistant_tool_calls
        }));

        let mut followup_user_messages: Vec<Value> = Vec::new();
        for call in &response.tool_calls {
            if host.should_abort() {
                fail_turn!("Run cancelled by user.".to_string(), true);
            }
            total_tool_calls += 1;
            let args = normalize_arguments(&call.arguments);
            host.emit(EngineEvent::ToolStart {
                tool_call_id: call.id.clone(),
                tool_name: call.name.clone(),
                arguments: args.clone(),
            });
            let started_tool = Instant::now();

            let request_info = tool_request_for(&call.name).unwrap_or(ToolRequest {
                tool_name: call.name.clone(),
                category: ToolCategory::Cloud,
                description: format!("Unknown tool {}", call.name),
                read_only: false,
                side_effects: true,
            });

            if call.name == "spawn_subagent" && !policy.ceiling.allow_subagents {
                let msg = "Subagents are disabled by the administrator policy.".to_string();
                messages.push(json!({"role": "tool", "tool_call_id": call.id, "content": msg}));
                host.emit(EngineEvent::ToolDone {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    ok: false,
                    duration_ms: started_tool.elapsed().as_millis() as u64,
                    error: Some(msg),
                });
                transcript_tool_calls.push(TranscriptToolCall {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    status: "error".into(),
                    arguments: Some(args),
                    error: Some("disabled by policy".into()),
                    duration_ms: Some(started_tool.elapsed().as_millis() as u64),
                    ..Default::default()
                });
                continue;
            }

            let outcome = policy.check(&request_info);
            let decision = match outcome {
                PermissionOutcome::Allowed => ApprovalDecision::AllowOnce,
                PermissionOutcome::Denied { reason } => {
                    // Denied requests never run; surface as a tool error so the
                    // model can adapt instead of failing the whole turn.
                    let msg = format!("Permission denied: {reason}");
                    messages.push(json!({"role": "tool", "tool_call_id": call.id, "content": msg.clone()}));
                    host.emit(EngineEvent::ToolDone {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        ok: false,
                        duration_ms: started_tool.elapsed().as_millis() as u64,
                        error: Some(msg.clone()),
                    });
                    transcript_tool_calls.push(TranscriptToolCall {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        status: "error".into(),
                        arguments: Some(args),
                        error: Some(msg),
                        duration_ms: Some(started_tool.elapsed().as_millis() as u64),
                        ..Default::default()
                    });
                    continue;
                }
                PermissionOutcome::NeedsApproval { reason } => {
                    let detail = approval_detail(&call.name, &args);
                    let summary = args
                        .get("summary")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| {
                            let clamped: String = s.chars().take(240).collect();
                            if s.chars().count() > 240 { format!("{clamped}…") } else { clamped }
                        })
                        .or_else(|| summarize_preamble(&assistant_content))
                        .unwrap_or_else(|| fallback_approval_summary(&call.name, &args));
                    host.emit(EngineEvent::ApprovalRequest {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        description: request_info.description.clone(),
                        summary: Some(summary),
                        detail: Some(detail),
                        arguments: args.clone(),
                        reason: Some(reason),
                    });
                    host.request_approval(&call.id, &request_info)
                }
            };

            if decision == ApprovalDecision::Deny {
                let msg = "User denied this tool call.".to_string();
                messages.push(json!({"role": "tool", "tool_call_id": call.id, "content": msg.clone()}));
                host.emit(EngineEvent::ToolDone {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    ok: false,
                    duration_ms: started_tool.elapsed().as_millis() as u64,
                    error: Some(msg.clone()),
                });
                transcript_tool_calls.push(TranscriptToolCall {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    status: "error".into(),
                    arguments: Some(args),
                    error: Some(msg),
                    duration_ms: Some(started_tool.elapsed().as_millis() as u64),
                    ..Default::default()
                });
                continue;
            }
            if decision == ApprovalDecision::AllowSession {
                policy.allow_for_session(&request_info.tool_name);
            }
            if request_info.category == ToolCategory::ComputerUse
                && matches!(decision, ApprovalDecision::AllowOnce | ApprovalDecision::AllowSession)
            {
                policy.grant_computer_use();
            }

            let mut followup_image: Option<Value> = None;
            let mut result: ToolResult = if call.name == "image_load" || call.name == "image_analyze" {
                let requested = image_paths_from_args(&args);
                if requested.is_empty() {
                    ToolResult::err(
                        format!("{} requires 'paths' (array) or 'path'", call.name),
                        None,
                    )
                } else {
                    let mut loaded_now: Vec<String> = Vec::new();
                    let mut errors: Vec<String> = Vec::new();
                    let mut parts: Vec<Value> = Vec::new();
                    for path in &requested {
                        match load_workspace_image(&tools.workspace, path) {
                            Ok((mime, data_url, _bytes)) => {
                                if loaded_paths.iter().any(|p| p == path) {
                                    loaded_paths.retain(|p| p != path);
                                }
                                loaded_paths.push(path.clone());
                                if loaded_paths.len() > MAX_HISTORY_IMAGES {
                                    let drop = loaded_paths.len() - MAX_HISTORY_IMAGES;
                                    loaded_paths.drain(0..drop);
                                }
                                loaded_now.push(path.clone());
                                parts.push(json!({
                                    "type": "image_url",
                                    "image_url": {"url": data_url}
                                }));
                                let _ = mime;
                            }
                            Err(e) => errors.push(e),
                        }
                    }
                    if loaded_now.is_empty() {
                        ToolResult::err(
                            format!("{} failed: {}", call.name, errors.join("; ")),
                            None,
                        )
                    } else {
                        if let Err(e) = host.save_loaded_images(&loaded_paths) {
                            errors.push(format!("could not persist loaded images: {e}"));
                        }
                        if !parts.is_empty() {
                            let mut msg_parts = vec![json!({
                                "type": "text",
                                "text": format!(
                                    "[image_load] Loaded image(s) now visible to you: {}. Loaded set: {}",
                                    loaded_now.join(", "),
                                    loaded_paths.join(", ")
                                )
                            })];
                            msg_parts.extend(parts);
                            followup_image = Some(json!({"role": "user", "content": msg_parts}));
                        }
                        let mut out = json!({
                            "loaded": loaded_now.clone(),
                            "total_loaded": loaded_paths.clone(),
                        });
                        if !errors.is_empty() {
                            out["warnings"] = json!(errors);
                        }
                        ToolResult::ok(out.to_string())
                    }
                }
            } else if call.name == "image_unload" {
                let requested = image_paths_from_args(&args);
                let all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
                if all {
                    let removed = loaded_paths.clone();
                    loaded_paths.clear();
                    let _ = host.save_loaded_images(&loaded_paths);
                    let out = json!({"unloaded": removed, "total_loaded": loaded_paths.clone()});
                    if !removed.is_empty() {
                        followup_image = Some(json!({
                            "role": "user",
                            "content": format!("[image_unload] Removed from your context: {}", removed.join(", "))
                        }));
                    }
                    ToolResult::ok(out.to_string())
                } else if requested.is_empty() {
                    ToolResult::err("image_unload requires 'paths', 'path', or all=true", None)
                } else {
                    let mut removed: Vec<String> = Vec::new();
                    for path in &requested {
                        if loaded_paths.iter().any(|p| p == path) {
                            loaded_paths.retain(|p| p != path);
                            removed.push(path.clone());
                        }
                    }
                    let _ = host.save_loaded_images(&loaded_paths);
                    let out = json!({"unloaded": removed, "total_loaded": loaded_paths.clone()});
                    if !removed.is_empty() {
                        followup_image = Some(json!({
                            "role": "user",
                            "content": format!("[image_unload] Removed from your context: {}", removed.join(", "))
                        }));
                    }
                    ToolResult::ok(out.to_string())
                }
            } else if call.name == "computer_use" {
                match computer {
                    Some(backend) => execute_computer_action(backend, &args),
                    None => ToolResult::err("computer use backend is not available", None),
                }
            } else if call.name == "spawn_subagent" {
                let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
                match host.spawn_subagent(&call.id, prompt) {
                    Ok(out) => ToolResult::ok(out),
                    Err(e) => ToolResult::err(e, None),
                }
            } else if call.name.starts_with("cloud_") {
                match host.execute_cloud(&call.name, &args) {
                    Ok(value) => ToolResult::ok(tool_value_to_text(&value)),
                    Err(e) => ToolResult::err(e, None),
                }
            } else if call.name.starts_with("mcp__") {
                match host.execute_cloud(&call.name, &args) {
                    Ok(value) => ToolResult::ok(tool_value_to_text(&value)),
                    Err(e) => ToolResult::err(e, None),
                }
            } else {
                let abort_check = || host.should_abort();
                tools.execute_with_abort(&call.name, &args, &abort_check)
            };

            if call.name == "computer_use" && result.ok {
                if let Ok(value) = serde_json::from_str::<Value>(&result.output) {
                    if let Some(b64) = value.get("imageBase64").and_then(|v| v.as_str()) {
                        let mime = value
                            .get("mimeType")
                            .and_then(|v| v.as_str())
                            .unwrap_or("image/png")
                            .to_string();
                        let safe_id: String = call
                            .id
                            .chars()
                            .map(|c| {
                                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                                    c
                                } else {
                                    '_'
                                }
                            })
                            .collect();
                        let safe_id = if safe_id.is_empty() {
                            "capture".to_string()
                        } else {
                            safe_id
                        };
                        let rel = format!("temp/computer-screenshot-{safe_id}.png");
                        let mut saved_path: Option<String> = None;
                        let mut save_error: Option<String> = None;
                        match base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) {
                            Ok(bytes) => match tools.workspace.resolve_for_write(&rel) {
                                Ok(path) => {
                                    if let Some(parent) = path.parent() {
                                        let _ = std::fs::create_dir_all(parent);
                                    }
                                    match std::fs::write(&path, &bytes) {
                                        Ok(()) => saved_path = Some(rel.clone()),
                                        Err(e) => {
                                            save_error =
                                                Some(format!("save screenshot failed: {e}"))
                                        }
                                    }
                                }
                                Err(e) => save_error = Some(e),
                            },
                            Err(e) => save_error = Some(format!("decode screenshot failed: {e}")),
                        }
                        let mut compact = json!({
                            "action": value.get("action").cloned().unwrap_or(json!("screenshot")),
                            "mimeType": mime,
                            "width": value.get("width").cloned().unwrap_or(Value::Null),
                            "height": value.get("height").cloned().unwrap_or(Value::Null),
                            "saved": saved_path.is_some(),
                        });
                        if let Some(path) = &saved_path {
                            compact["path"] = json!(path);
                        }
                        if let Some(err) = &save_error {
                            compact["saveError"] = json!(err);
                        }
                        if let Some(results) = value.get("results") {
                            compact["results"] = results.clone();
                        }
                        result.output = compact.to_string();
                        if let Some(path) = saved_path {
                            followup_image = Some(json!({
                                "role": "user",
                                "content": [
                                    {"type": "text", "text": format!("Screenshot captured from computer_use and saved at {path}.")},
                                    {"type": "image_url", "image_url": {"url": format!("data:{mime};base64,{b64}")}}
                                ]
                            }));
                        }
                    }
                }
            }

            let duration_ms = started_tool.elapsed().as_millis() as u64;
            let content_for_model = if result.ok {
                if result.output.len() > 24_000 {
                    let end = safe_truncate_boundary(&result.output, 24_000);
                    format!("{}… [truncated]", &result.output[..end])
                } else {
                    result.output.clone()
                }
            } else {
                let err = result
                    .error
                    .clone()
                    .unwrap_or_else(|| "tool failed".into());
                match &result.recovery_hint {
                    Some(hint) if !hint.trim().is_empty() => {
                        format!("Error: {err}\nHint: {hint}")
                    }
                    _ => format!("Error: {err}"),
                }
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call.id,
                "name": call.name,
                "content": content_for_model
            }));
            if let Some(image_message) = followup_image {
                followup_user_messages.push(image_message);
            }
            host.emit(EngineEvent::ToolOutput {
                tool_call_id: call.id.clone(),
                output: result.output.clone(),
            });
            host.emit(EngineEvent::ToolDone {
                tool_call_id: call.id.clone(),
                tool_name: call.name.clone(),
                ok: result.ok,
                duration_ms,
                error: result.error.clone(),
            });
            transcript_tool_calls.push(TranscriptToolCall {
                tool_call_id: call.id.clone(),
                tool_name: call.name.clone(),
                status: if result.ok { "success".into() } else { "error".into() },
                arguments: Some(args),
                output: Some(result.output.clone()),
                error: result.error.clone(),
                duration_ms: Some(duration_ms),
                ..Default::default()
            });
            if host.should_abort() {
                fail_turn!("Run cancelled by user.".to_string(), true);
            }
        }
        messages.extend(followup_user_messages);

        if host.should_abort() {
            fail_turn!("Run cancelled by user.".to_string(), true);
        }

    }

    // Step budget exhausted: do not hard-fail and discard the work. Give the
    // model one final tools-disabled turn so it can deliver a useful answer.
    if host.should_abort() {
        fail_turn!("Run cancelled by user.".to_string(), true);
    }
    messages.push(json!({
        "role": "user",
        "content": format!(
            "[System notice: The step budget for this run ({max_iterations} model turns) is reached. Do not call any tools. Write your final answer to the user now: summarize what you completed, what files you produced, and anything left unfinished.]"
        )
    }));
    host.emit(EngineEvent::Status {
        status: "thinking".into(),
        step: None,
    });
    let final_request = ModelRequest {
        chat_id: input.chat_id.clone(),
        model: input.model.clone(),
        messages: messages.clone(),
        tools: Vec::new(),
        reasoning_effort: input.reasoning_effort.clone(),
    };
    let mut iter_content = String::new();
    let mut iter_reasoning = String::new();
    let stream_result = {
        let mut on_delta = |delta: ModelDelta| match delta {
            ModelDelta::Content(text) => {
                if !text.is_empty() {
                    iter_content.push_str(&text);
                    all_content.push_str(&text);
                    current_content_seg.push_str(&text);
                    host.emit(EngineEvent::Content { text });
                }
            }
            ModelDelta::Reasoning(text) => {
                if !text.is_empty() {
                    iter_reasoning.push_str(&text);
                    all_reasoning.push_str(&text);
                    current_reasoning_seg.push_str(&text);
                    host.emit(EngineEvent::Reasoning { text });
                }
            }
            ModelDelta::ToolCallDelta { .. } => {}
        };
        gateway.stream(&final_request, &mut on_delta)
    };
    let response = match stream_result {
        Ok(r) => r,
        Err(e) => {
            let cancelled = host.should_abort() || e.to_ascii_lowercase().contains("cancelled");
            fail_turn!(e, cancelled);
        }
    };
    if host.should_abort() {
        fail_turn!("Run cancelled by user.".to_string(), true);
    }
    if !response.content.is_empty() {
        if let Some(suffix) = missing_suffix(&iter_content, &response.content) {
            all_content.push_str(suffix);
            current_content_seg.push_str(suffix);
            host.emit(EngineEvent::Content {
                text: suffix.to_string(),
            });
        }
    }
    if let Some(reasoning) = &response.reasoning {
        if !reasoning.is_empty() {
            if let Some(suffix) = missing_suffix(&iter_reasoning, reasoning) {
                all_reasoning.push_str(suffix);
                current_reasoning_seg.push_str(suffix);
                host.emit(EngineEvent::Reasoning {
                    text: suffix.to_string(),
                });
            }
        }
    }
    if let Some(u) = response.usage.clone() {
        merge_usage(&mut usage, &u);
    }
    if response.finish_reason.is_some() {
        finish_reason = response.finish_reason.clone();
    }
    append_segment(
        &mut content_segments,
        &mut current_content_seg,
        total_tool_calls,
    );
    append_segment(
        &mut reasoning_segments,
        &mut current_reasoning_seg,
        total_tool_calls,
    );
    if all_content.trim().is_empty() {
        let note = "Step budget reached before a final answer was produced. The work so far is in the tool calls above.";
        all_content.push_str(note);
        current_content_seg.push_str(note);
        host.emit(EngineEvent::Content {
            text: note.to_string(),
        });
    }
    let duration_ms = started.elapsed().as_millis() as u64;
    host.emit(EngineEvent::Done {
        content: all_content.clone(),
        reasoning: if all_reasoning.is_empty() {
            None
        } else {
            Some(all_reasoning.clone())
        },
        tool_calls: total_tool_calls,
        duration_ms,
    });
    Ok(TurnOutcome {
        content: all_content,
        reasoning: if all_reasoning.is_empty() {
            None
        } else {
            Some(all_reasoning)
        },
        content_segments,
        reasoning_segments,
        tool_calls: transcript_tool_calls,
        usage,
        finish_reason,
        duration_ms,
    })
}

fn merge_usage(total: &mut Option<TranscriptUsage>, next: &TranscriptUsage) {
    let t = total.get_or_insert_with(TranscriptUsage::default);
    for (slot, value) in [
        (&mut t.prompt_tokens, next.prompt_tokens),
        (&mut t.completion_tokens, next.completion_tokens),
        (&mut t.total_tokens, next.total_tokens),
        (&mut t.cached_tokens, next.cached_tokens),
    ] {
        if let Some(v) = value {
            *slot = Some(slot.unwrap_or(0) + v);
        }
    }
    if let Some(v) = next.energy_joules {
        t.energy_joules = Some(t.energy_joules.unwrap_or(0.0) + v);
    }
    if let Some(v) = next.energy_kwh {
        t.energy_kwh = Some(t.energy_kwh.unwrap_or(0.0) + v);
    }
    if let Some(v) = next.energy_duration_seconds {
        t.energy_duration_seconds = Some(t.energy_duration_seconds.unwrap_or(0.0) + v);
    }
    if next.provider_model.is_some() {
        t.provider_model = next.provider_model.clone();
    }
    if next.ttft_ms.is_some() {
        t.ttft_ms = next.ttft_ms;
    }
    if next.avg_tokens_per_second.is_some() {
        t.avg_tokens_per_second = next.avg_tokens_per_second;
    }
}

pub fn default_local_system_prompt() -> String {
    "You are AgentChat running locally on the user's desktop. The chat workspace root is your \
current working directory; treat it as a logical workspace root labeled `workspace`. Always use \
relative POSIX paths such as upload/, output/ and temp/ in tools and in your answers, and never \
print or rely on absolute host filesystem paths. Put user-provided files in upload/, scratch \
work in temp/, and final deliverables in output/. You can load workspace images directly into \
your own context with image_load (or image_analyze, an alias that loads images for the main model) and remove them with image_unload; in mixed mode \
cloud_image_analyze is also available for a separate fresh-eye analysis (stage local files with \
cloud_stage_files first; cloud_* tools only see the cloud staging workspace). For every tool call, \
include the optional `summary` argument: one short present-tense sentence (max ~100 chars) \
describing what the action does for the user; it is shown in the timeline and approval prompt. \
When referring to workspace files, use workspace-relative markdown links/images, e.g. \
[report.pdf](output/report.pdf) or ![caption](output/photo.jpg). Write naturally and avoid overusing em dashes; prefer commas, parentheses or plain hyphens. \
Keep outputs concise."
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::summarize_preamble;

    #[test]
    fn compaction_keeps_text_history_when_messages_contain_large_images() {
        let make = |role: &str, text: &str| {
            serde_json::json!({"role": role, "content": text})
        };
        let image = serde_json::json!({
            "role": "user",
            "content": [
                {"type": "text", "text": "look at this"},
                {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{}", "A".repeat(4_000_000))}}
            ]
        });
        let mut messages = vec![
            make("system", "system"),
            make("user", "old user message"),
            make("assistant", "old assistant answer"),
            image,
            make("assistant", "current reply"),
        ];
        super::compact_messages(&mut messages, 180_000);
        assert_eq!(messages.len(), 5, "image payload should not compact history");
        assert!(messages.iter().any(|m| m["content"] == "old user message"));
    }

    #[test]
    fn preamble_summary_uses_last_non_empty_line_and_clamps() {
        assert_eq!(
            summarize_preamble("First line.\n\nLast line here.  \n"),
            Some("Last line here.".to_string())
        );
        assert_eq!(summarize_preamble("   \n\n "), None);
        let long = "a".repeat(300);
        let summary = summarize_preamble(&long).unwrap();
        assert_eq!(summary.chars().count(), 241);
        assert!(summary.ends_with('…'));
    }
}
