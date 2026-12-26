//! Local agent loop: model turns, tool dispatch, permission checks, events.

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::computer::{execute_computer_action, ComputerUseBackend};
use crate::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionOutcome, ToolCategory, ToolRequest,
};
use crate::protocol::{TranscriptSegment, TranscriptToolCall, TranscriptUsage};
use crate::tools::{local_tool_specs, safe_truncate_boundary, tool_request_for, LocalToolExecutor, ToolResult};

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
    ApprovalRequest { tool_call_id: String, tool_name: String, description: String },
    Artifact { name: String, size: u64, path: String },
    Error { message: String },
    Done { content: String, #[serde(default)] reasoning: Option<String>, tool_calls: u32, duration_ms: u64 },
}

pub trait EngineHost: Send + Sync {
    fn emit(&self, event: EngineEvent);
    fn request_approval(&self, tool_call_id: &str, request: &ToolRequest) -> ApprovalDecision;
    fn execute_cloud(&self, tool: &str, args: &Value) -> Result<Value, String>;
    fn computer_use(&self, args: &Value) -> ToolResult;
    fn spawn_subagent(&self, prompt: &str) -> Result<String, String>;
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

/// Basic context compaction: keep the leading system message and the newest
/// messages that fit within a character budget.
pub fn compact_messages(messages: &mut Vec<Value>, max_chars: usize) {
    let total: usize = messages.iter().map(|m| m.to_string().len()).sum();
    if total <= max_chars || messages.len() <= 4 {
        return;
    }
    let removed = messages.len();
    while messages.len() > 4 {
        let projected: usize = messages.iter().map(|m| m.to_string().len()).sum();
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
) -> Result<TurnOutcome, String> {
    let started = Instant::now();
    host.emit(EngineEvent::Status {
        status: "thinking".into(),
        step: None,
    });

    let mut messages: Vec<Value> = Vec::new();
    let system_prompt = input
        .system_prompt
        .clone()
        .unwrap_or_else(default_local_system_prompt);
    messages.push(json!({"role": "system", "content": system_prompt}));
    messages.extend(input.prior_messages.iter().cloned());
    if let Some(manifest) = &input.workspace_manifest {
        if !manifest.trim().is_empty() {
            messages.push(json!({"role": "system", "content": manifest}));
        }
    }
    messages.push(json!({"role": "user", "content": input.user_message}));
    compact_messages(&mut messages, 180_000);

    let mut tool_defs = local_tool_definitions();
    tool_defs.extend(host.extra_tools());
    let max_iterations = if input.max_iterations == 0 {
        12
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

    for iteration in 0..max_iterations {
        if host.should_abort() {
            let msg = "Run cancelled by user.".to_string();
            host.emit(EngineEvent::Error { message: msg.clone() });
            return Err(msg);
        }
        if iteration > 0 {
            host.emit(EngineEvent::Status {
                status: "thinking".into(),
                step: None,
            });
        }
        let request = ModelRequest {
            chat_id: input.chat_id.clone(),
            model: input.model.clone(),
            messages: messages.clone(),
            tools: tool_defs.clone(),
            reasoning_effort: input.reasoning_effort.clone(),
        };
        let response = match gateway.stream(&request, &mut |delta| match delta {
            ModelDelta::Content(text) => {
                if !text.is_empty() {
                    host.emit(EngineEvent::Content { text });
                }
            }
            ModelDelta::Reasoning(text) => {
                if !text.is_empty() {
                    host.emit(EngineEvent::Reasoning { text });
                }
            }
            ModelDelta::ToolCallDelta { .. } => {}
        }) {
            Ok(r) => r,
            Err(e) => {
                host.emit(EngineEvent::Error { message: e.clone() });
                return Err(e);
            }
        };
        if host.should_abort() {
            let msg = "Run cancelled by user.".to_string();
            host.emit(EngineEvent::Error { message: msg.clone() });
            return Err(msg);
        }
        if let Some(u) = response.usage.clone() {
            merge_usage(&mut usage, &u);
        }
        if response.finish_reason.is_some() {
            finish_reason = response.finish_reason.clone();
        }
        if let Some(reasoning) = &response.reasoning {
            if !reasoning.is_empty() {
                all_reasoning.push_str(reasoning);
                current_reasoning_seg.push_str(reasoning);
            }
        }
        if !response.content.is_empty() {
            all_content.push_str(&response.content);
            current_content_seg.push_str(&response.content);
        }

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
            "content": response.content.clone(),
            "tool_calls": assistant_tool_calls
        }));

        for call in &response.tool_calls {
            if host.should_abort() {
                let msg = "Run cancelled by user.".to_string();
                host.emit(EngineEvent::Error { message: msg.clone() });
                return Err(msg);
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
                PermissionOutcome::NeedsApproval { .. } => {
                    host.emit(EngineEvent::ApprovalRequest {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        description: request_info.description.clone(),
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

            let result: ToolResult = if call.name == "computer_use" {
                match computer {
                    Some(backend) => execute_computer_action(backend, &args),
                    None => ToolResult::err("computer use backend is not available", None),
                }
            } else if call.name == "spawn_subagent" {
                let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
                match host.spawn_subagent(prompt) {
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
                tools.execute(&call.name, &args)
            };

            let duration_ms = started_tool.elapsed().as_millis() as u64;
            let content_for_model = if result.ok {
                if result.output.len() > 24_000 {
                    let end = safe_truncate_boundary(&result.output, 24_000);
                    format!("{}… [truncated]", &result.output[..end])
                } else {
                    result.output.clone()
                }
            } else {
                format!(
                    "Error: {}",
                    result.error.clone().unwrap_or_else(|| "tool failed".into())
                )
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call.id,
                "name": call.name,
                "content": content_for_model
            }));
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
            if !result.ok && transcript_tool_calls.len() > 200 {
                break;
            }
        }

        if transcript_tool_calls.len() > 200 {
            let msg = "Tool call limit reached for this turn.".to_string();
            host.emit(EngineEvent::Error { message: msg.clone() });
            return Err(msg);
        }
    }

    let msg = format!("Stopped after {max_iterations} model iterations without a final answer.");
    host.emit(EngineEvent::Error { message: msg.clone() });
    Err(msg)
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
    "You are AgentChat running locally on the user's desktop. Work inside the chat workspace \
(upload/, output/, temp/). Use the provided tools to read, write and run things; all paths are \
relative to the workspace root. Ask before destructive or external actions when the permission \
mode requires it. Keep outputs concise and place final deliverables in output/."
        .to_string()
}
