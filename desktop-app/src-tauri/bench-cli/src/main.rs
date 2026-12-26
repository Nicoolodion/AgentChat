use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use agentchat_core::engine::{
    default_local_system_prompt, run_turn, EngineEvent, EngineToolCall, EngineHost, ModelGateway,
    ModelRequest, ModelResponse, TurnInput, TurnOutcome, TurnAttachment,
};
use agentchat_core::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionMode, PolicyCeiling, ToolRequest,
};
use agentchat_core::protocol::TranscriptUsage;
use agentchat_core::tools::{LocalToolExecutor, ToolResult, Workspace};
use serde_json::{json, Value};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn chat_completions_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

struct HttpGateway {
    client: reqwest::blocking::Client,
    base_url: String,
    api_key: String,
    default_model: String,
    session_id: String,
    extra_headers: Vec<(String, String)>,
}

impl ModelGateway for HttpGateway {
    fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String> {
        let url = chat_completions_url(&self.base_url);
        let model = if request.model.trim().is_empty() {
            self.default_model.clone()
        } else {
            request.model.clone()
        };
        let mut body = json!({
            "model": model,
            "messages": request.messages,
        });
        if !request.tools.is_empty() {
            body["tools"] = json!(request.tools);
            body["tool_choice"] = json!("auto");
        }
        if let Some(effort) = request
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body["reasoning_effort"] = json!(effort);
        }
        let mut builder = self
            .client
            .post(&url)
            .bearer_auth(&self.api_key)
            .header("x-session-id", &self.session_id)
            .json(&body);
        for (name, value) in &self.extra_headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        let response = builder
            .send()
            .map_err(|e| format!("provider request failed: {e}"))?;
        let status = response.status();
        let text = response
            .text()
            .map_err(|e| format!("provider response read failed: {e}"))?;
        if !status.is_success() {
            let preview: String = text.chars().take(1200).collect();
            return Err(format!("provider HTTP {}: {}", status.as_u16(), preview));
        }
        parse_provider_response(&text)
    }
}

fn content_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn parse_provider_response(text: &str) -> Result<ModelResponse, String> {
    let parsed: Value =
        serde_json::from_str(text).map_err(|e| format!("invalid provider JSON: {e}"))?;
    let choice = parsed
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|c| c.first())
        .ok_or_else(|| format!("provider response had no choices: {}", text.chars().take(400).collect::<String>()))?;
    let message = choice.get("message").cloned().unwrap_or(Value::Null);
    let content = content_text(message.get("content").unwrap_or(&Value::Null));
    let reasoning = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .or_else(|| message.get("thinking"))
        .map(content_text)
        .filter(|s| !s.is_empty());
    let mut tool_calls = Vec::new();
    if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
        for (index, call) in calls.iter().enumerate() {
            let id = call
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{index}"));
            let function = call.get("function").cloned().unwrap_or(Value::Null);
            let name = function
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let arguments = match function.get("arguments") {
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
                None => "{}".to_string(),
            };
            if !name.is_empty() {
                tool_calls.push(EngineToolCall { id, name, arguments });
            }
        }
    }
    let usage = parsed.get("usage").map(|u| TranscriptUsage {
        prompt_tokens: u.get("prompt_tokens").and_then(|v| v.as_u64()),
        completion_tokens: u.get("completion_tokens").and_then(|v| v.as_u64()),
        total_tokens: u.get("total_tokens").and_then(|v| v.as_u64()),
        ..Default::default()
    });
    Ok(ModelResponse {
        content,
        reasoning,
        tool_calls,
        finish_reason: choice
            .get("finish_reason")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        usage,
    })
}

struct BenchHost {
    gateway: Arc<HttpGateway>,
    workspace_root: PathBuf,
    session_id: String,
    max_iterations: usize,
    depth: usize,
}

impl EngineHost for BenchHost {
    fn emit(&self, event: EngineEvent) {
        match event {
            EngineEvent::ToolStart { tool_name, arguments, .. } => {
                let preview: String = arguments.to_string().chars().take(200).collect();
                eprintln!("[tool] {tool_name} {preview}");
            }
            EngineEvent::ToolDone { tool_name, ok, duration_ms, error, .. } => {
                if ok {
                    eprintln!("[tool] {tool_name} ok ({duration_ms} ms)");
                } else {
                    eprintln!(
                        "[tool] {tool_name} FAILED ({duration_ms} ms): {}",
                        error.unwrap_or_default()
                    );
                }
            }
            EngineEvent::Error { message } => eprintln!("[error] {message}"),
            EngineEvent::Status { status, .. } => {
                if status == "compacting" || status == "summarizing" {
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
        Err("Cloud tools are not available in Terminal-Bench mode.".into())
    }

    fn computer_use(&self, _args: &Value) -> ToolResult {
        ToolResult::err(
            "Computer use is not available in Terminal-Bench mode.",
            None,
        )
    }

    fn spawn_subagent(&self, tool_call_id: &str, prompt: &str) -> Result<String, String> {
        if self.depth >= 2 {
            return Err("Subagent nesting limit reached.".into());
        }
        let workspace = Workspace::new(&self.workspace_root)?;
        let tools = LocalToolExecutor::new(workspace);
        let mut policy = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
        let host = BenchHost {
            gateway: self.gateway.clone(),
            workspace_root: self.workspace_root.clone(),
            session_id: format!("{}-sub-{tool_call_id}", self.session_id),
            max_iterations: 40,
            depth: self.depth + 1,
        };
        let input = TurnInput {
            chat_id: host.session_id.clone(),
            model: self.gateway.default_model.clone(),
            user_message: prompt.to_string(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: host.max_iterations,
            system_prompt: Some(default_local_system_prompt()),
            custom_agent_instructions: None,
            workspace_manifest: None,
            attachments: Vec::new(),
        };
        match run_turn(&input, &host, self.gateway.as_ref(), &tools, &mut policy, None) {
            Ok(outcome) => Ok(outcome.content),
            Err(failure) => Ok(format!(
                "Subagent failed: {} (partial: {})",
                failure.message, failure.partial.content
            )),
        }
    }
}

fn benchmark_system_prompt(workspace: &str) -> String {
    format!(
        "{}\n\n---\n\n# Terminal Benchmark Mode\n\nYou are running inside a container task environment as an autonomous benchmark agent. The container filesystem root `/` is your workspace (logical root `{workspace}`). There is no human supervising and approvals are automatic (full access). Work directly on the task environment: use `shell` for commands (you may refer to absolute paths like `/app` inside shell commands; the shell starts in `{workspace}`), and use relative paths for file tools (`app/foo.py` means `/app/foo.py`). Ignore the upload/output/temp deliverable convention for benchmark tasks unless the task instruction asks for it. Complete the task end-to-end, verify your changes with builds/tests where applicable, and finish with a concise summary of what you changed and the verification result.",
        default_local_system_prompt()
    )
}

fn flag_map(args: &[String]) -> Result<(HashMap<String, String>, Vec<String>), String> {
    let mut map = HashMap::new();
    let mut flags = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(rest) = arg.strip_prefix("--") {
            if let Some((key, value)) = rest.split_once('=') {
                map.insert(key.to_string(), value.to_string());
            } else if matches!(rest, "version" | "help") {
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

fn parse_extra_headers(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => map
            .into_iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
            .collect(),
        _ => {
            eprintln!("ignoring invalid AGENTCHAT_EXTRA_HEADERS (expected a JSON object)");
            Vec::new()
        }
    }
}

fn run() -> Result<i32, String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let (flags_map, flags) = flag_map(&args)?;
    if flags.iter().any(|f| f == "version") {
        println!("agentchat-bench {VERSION}");
        return Ok(0);
    }
    if flags.iter().any(|f| f == "help") {
        println!(
            "agentchat-bench {VERSION}\n\nUsage:\n  agentchat-bench --model <id> --base-url <url> --api-key <key> --instruction <text> [options]\n\nOptions:\n  --instruction <text>         Task instruction (else --instruction-file or stdin)\n  --instruction-file <path>    Read task instruction from a file\n  --workspace <dir>            Container workspace root (default: current directory or AGENTCHAT_WORKSPACE)\n  --model <id>                 Model id (default: AGENTCHAT_MODEL)\n  --base-url <url>             OpenAI-compatible base URL (default: AGENTCHAT_BASE_URL / OPENAI_BASE_URL)\n  --api-key <key>              API key (default: AGENTCHAT_API_KEY / OPENAI_API_KEY)\n  --reasoning-effort <level>   Optional reasoning effort (low/medium/high/max)\n  --max-iterations <n>         Max model turns (default: 200)\n  --max-subagent-depth <n>     Unused; subagents capped at depth 2\n  --extra-headers <json>       Extra request headers as a JSON object\n  --session-id <id>            Session affinity id (default: random)\n  --print-events               Accepted for compatibility; events go to stderr\n"
        );
        return Ok(0);
    }

    let workspace = flags_map
        .get("workspace")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_WORKSPACE"]))
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|dir| dir.to_string_lossy().to_string())
        })
        .unwrap_or_else(|| ".".to_string());
    let model = flags_map
        .get("model")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_MODEL", "AGENTCHAT_BENCH_MODEL", "MODEL"]))
        .ok_or_else(|| "missing --model (or AGENTCHAT_MODEL)".to_string())?;
    let base_url = flags_map
        .get("base-url")
        .cloned()
        .or_else(|| {
            env_first(&[
                "AGENTCHAT_BASE_URL",
                "OPENAI_BASE_URL",
                "OPENAI_API_BASE",
                "AGENTCHAT_BENCH_BASE_URL",
            ])
        })
        .ok_or_else(|| "missing --base-url (or AGENTCHAT_BASE_URL / OPENAI_BASE_URL)".to_string())?;
    let api_key = flags_map
        .get("api-key")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_API_KEY", "OPENAI_API_KEY", "AGENTCHAT_BENCH_API_KEY"]))
        .ok_or_else(|| "missing --api-key (or AGENTCHAT_API_KEY / OPENAI_API_KEY)".to_string())?;
    let reasoning_effort = flags_map
        .get("reasoning-effort")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_REASONING_EFFORT"]));
    let max_iterations = flags_map
        .get("max-iterations")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_MAX_ITERATIONS"]))
        .map(|s| {
            s.parse::<usize>()
                .map_err(|_| format!("invalid max-iterations: {s}"))
        })
        .transpose()?
        .unwrap_or(200)
        .clamp(1, 2000);
    let extra_headers = flags_map
        .get("extra-headers")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_EXTRA_HEADERS"]));
    let session_id = flags_map
        .get("session-id")
        .cloned()
        .or_else(|| env_first(&["AGENTCHAT_SESSION_ID"]))
        .unwrap_or_else(|| format!("bench-{}", std::process::id()));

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
        return Err("empty task instruction".into());
    }

    let workspace_obj = Workspace::new(&workspace)?;
    let workspace_label = workspace_obj.root.to_string_lossy().to_string();
    let tools = LocalToolExecutor::new(workspace_obj);
    let gateway = Arc::new(HttpGateway {
        client: reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(600))
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("build HTTP client: {e}"))?,
        base_url,
        api_key,
        default_model: model.clone(),
        session_id: session_id.clone(),
        extra_headers: parse_extra_headers(extra_headers.as_deref()),
    });
    let host = BenchHost {
        gateway: gateway.clone(),
        workspace_root: PathBuf::from(&workspace),
        session_id: session_id.clone(),
        max_iterations,
        depth: 0,
    };
    let mut policy = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
    let input = TurnInput {
        chat_id: session_id,
        model,
        user_message: instruction,
        prior_messages: vec![],
        reasoning_effort,
        max_iterations,
        system_prompt: Some(benchmark_system_prompt(&workspace_label)),
        custom_agent_instructions: None,
        workspace_manifest: None,
        attachments: Vec::<TurnAttachment>::new(),
    };
    eprintln!("[agentchat-bench] workspace={workspace_label} model={} max_iterations={max_iterations}", input.model);
    match run_turn(&input, &host, gateway.as_ref(), &tools, &mut policy, None) {
        Ok(TurnOutcome { content, tool_calls, duration_ms, .. }) => {
            eprintln!("[agentchat-bench] done in {duration_ms} ms with {} tool call(s)", tool_calls.len());
            println!("{content}");
            Ok(0)
        }
        Err(failure) => {
            eprintln!("[agentchat-bench] failed: {}", failure.message);
            if !failure.partial.content.is_empty() {
                println!("{}", failure.partial.content);
            }
            Ok(1)
        }
    }
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(message) => {
            eprintln!("agentchat-bench error: {message}");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{chat_completions_url, parse_provider_response};

    #[test]
    fn url_append_rules() {
        assert_eq!(
            chat_completions_url("https://api.example.com/v1/"),
            "https://api.example.com/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://api.example.com/v1/chat/completions"),
            "https://api.example.com/v1/chat/completions"
        );
    }

    #[test]
    fn parses_tool_calls_and_reasoning() {
        let raw = r#"{
          "choices": [{
            "finish_reason": "tool_calls",
            "message": {
              "content": "",
              "reasoning_content": "thinking",
              "tool_calls": [{"id":"c1","function":{"name":"shell","arguments":"{\"command\":\"ls\"}"}}]
            }
          }],
          "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        }"#;
        let response = parse_provider_response(raw).unwrap();
        assert_eq!(response.reasoning.as_deref(), Some("thinking"));
        assert_eq!(response.tool_calls.len(), 1);
        assert_eq!(response.tool_calls[0].name, "shell");
        assert_eq!(response.usage.unwrap().total_tokens, Some(15));
    }
}
