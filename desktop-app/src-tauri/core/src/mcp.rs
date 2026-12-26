//! Minimal stdio MCP (Model Context Protocol) JSON-RPC client.
//!
//! Supports the newline-delimited JSON transport used by MCP stdio servers:
//! initialize handshake, tools/list, and tools/call. Each server exposes its
//! tools to the engine as `mcp__<server_id>__<tool_name>`.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::HashMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpTool {
    /// Fully-qualified name exposed to the model: mcp__<id>__<tool>
    pub qualified_name: String,
    pub tool_name: String,
    pub description: String,
    pub input_schema: Value,
}

pub struct McpClient {
    id: String,
    child: Child,
    stdin: ChildStdin,
    inbox: Receiver<String>,
    next_id: u64,
    request_timeout: Duration,
    pub tools: Vec<McpTool>,
}

impl McpClient {
    pub fn connect(config: &McpServerConfig) -> Result<Self, String> {
        Self::connect_with_timeout(config, Duration::from_secs(60))
    }

    pub fn connect_with_timeout(
        config: &McpServerConfig,
        request_timeout: Duration,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(&config.command);
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (k, v) in &config.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn mcp server {}: {e}", config.id))?;
        let stdin = child.stdin.take().ok_or("mcp stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("mcp stdout unavailable")?;
        let (tx, rx) = mpsc::channel::<String>();
        // Detached reader thread: the pipe closes when the child exits.
        let _reader = std::thread::spawn(move || {
            let mut out = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match out.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if tx.send(line).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        let mut client = Self {
            id: config.id.clone(),
            child,
            stdin,
            inbox: rx,
            next_id: 1,
            request_timeout,
            tools: Vec::new(),
        };
        client.initialize()?;
        client.discover_tools()?;
        Ok(client)
    }

    fn send_request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let line = serde_json::to_string(&request).map_err(|e| e.to_string())?;
        writeln!(self.stdin, "{line}").map_err(|e| format!("mcp write: {e}"))?;
        self.stdin.flush().map_err(|e| format!("mcp flush: {e}"))?;
        let deadline = Instant::now() + self.request_timeout;
        loop {
            let now = Instant::now();
            if now >= deadline {
                return Err("mcp request timed out waiting for response".into());
            }
            let remaining = deadline.saturating_duration_since(now);
            let response_line = match self.inbox.recv_timeout(remaining) {
                Ok(line) => line,
                Err(RecvTimeoutError::Timeout) => {
                    return Err("mcp request timed out waiting for response".into());
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err("mcp server closed stdout".into());
                }
            };
            let trimmed = response_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let msg: Value = serde_json::from_str(trimmed)
                .map_err(|e| format!("mcp invalid json: {e}"))?;
            if msg.get("id").and_then(|v| v.as_i64()) == Some(id as i64) {
                if let Some(error) = msg.get("error") {
                    return Err(format!("mcp error: {error}"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
            // Notifications / unrelated responses are ignored.
        }
    }

    fn send_notification(&mut self, method: &str, params: Value) -> Result<(), String> {
        let msg = json!({"jsonrpc": "2.0", "method": method, "params": params});
        let line = serde_json::to_string(&msg).map_err(|e| e.to_string())?;
        writeln!(self.stdin, "{line}").map_err(|e| format!("mcp write: {e}"))?;
        self.stdin.flush().map_err(|e| format!("mcp flush: {e}"))
    }

    fn initialize(&mut self) -> Result<(), String> {
        let result = self.send_request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "agentchat-desktop", "version": "0.1.0"}
            }),
        )?;
        if result.get("protocolVersion").is_none() {
            return Err("mcp initialize response missing protocolVersion".into());
        }
        self.send_notification("notifications/initialized", json!({}))?;
        Ok(())
    }

    fn discover_tools(&mut self) -> Result<(), String> {
        let result = self.send_request("tools/list", json!({}))?;
        let Some(list) = result.get("tools").and_then(|v| v.as_array()) else {
            return Ok(());
        };
        let mut tools = Vec::new();
        for item in list {
            let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            tools.push(McpTool {
                qualified_name: format!("mcp__{}__{}", self.id, name),
                tool_name: name.to_string(),
                description: item
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                input_schema: item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            });
        }
        self.tools = tools;
        Ok(())
    }

    pub fn call_tool(&mut self, tool_name: &str, arguments: Value) -> Result<String, String> {
        let result = self.send_request(
            "tools/call",
            json!({"name": tool_name, "arguments": arguments}),
        )?;
        let is_error = result
            .get("isError")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let mut parts = Vec::new();
        if let Some(content) = result.get("content").and_then(|v| v.as_array()) {
            for item in content {
                if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                    parts.push(text.to_string());
                } else {
                    parts.push(item.to_string());
                }
            }
        }
        let text = parts.join("\n");
        if is_error {
            Err(text)
        } else {
            Ok(text)
        }
    }

    pub fn server_id(&self) -> &str {
        &self.id
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
