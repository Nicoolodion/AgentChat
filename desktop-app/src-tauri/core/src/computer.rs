//! Computer-use abstraction.
//!
//! The engine only talks to the `ComputerUseBackend` trait; the Tauri shell
//! wires the X11 command backend on Linux (xdotool + screenshot tool) or the
//! platform-specific backend. Every call is gated by the engine's permission
//! layer (ceiling + explicit user grant).

use std::process::Command;

use base64::Engine as _;
use serde_json::{json, Value};

use crate::tools::ToolResult;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Screenshot {
    pub mime_type: String,
    pub data_base64: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

pub trait ComputerUseBackend: Send + Sync {
    fn screenshot(&self) -> Result<Screenshot, String>;
    fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String>;
    fn move_to(&self, x: i32, y: i32) -> Result<(), String>;
    fn type_text(&self, text: &str) -> Result<(), String>;
    fn key(&self, keys: &str) -> Result<(), String>;
    fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String>;
}

/// Executes the `computer_use` tool JSON action against a backend.
pub fn execute_computer_action(backend: &dyn ComputerUseBackend, args: &Value) -> ToolResult {
    let Some(action) = args.get("action").and_then(|v| v.as_str()) else {
        return ToolResult::err("missing 'action'", None);
    };
    match action {
        "screenshot" => match backend.screenshot() {
            Ok(shot) => ToolResult::ok(
                json!({
                    "action": "screenshot",
                    "mimeType": shot.mime_type,
                    "imageBase64": shot.data_base64,
                    "width": shot.width,
                    "height": shot.height
                })
                .to_string(),
            ),
            Err(e) => ToolResult::err(e, Some("ensure a screenshot utility (scrot/import/gnome-screenshot) is installed")),
        },
        "click" => {
            let x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let button = args.get("button").and_then(|v| v.as_str()).unwrap_or("left");
            match backend.click(x, y, button) {
                Ok(()) => ToolResult::ok(format!("clicked {button} at {x},{y}")),
                Err(e) => ToolResult::err(e, None),
            }
        }
        "move" => {
            let x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            match backend.move_to(x, y) {
                Ok(()) => ToolResult::ok(format!("moved to {x},{y}")),
                Err(e) => ToolResult::err(e, None),
            }
        }
        "type" => {
            let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
            match backend.type_text(text) {
                Ok(()) => ToolResult::ok(format!("typed {} chars", text.chars().count())),
                Err(e) => ToolResult::err(e, None),
            }
        }
        "key" => {
            let keys = args.get("keys").and_then(|v| v.as_str()).unwrap_or("");
            match backend.key(keys) {
                Ok(()) => ToolResult::ok(format!("sent key {keys}")),
                Err(e) => ToolResult::err(e, None),
            }
        }
        "scroll" => {
            let x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let amount = args.get("amount").and_then(|v| v.as_i64()).unwrap_or(3) as i32;
            match backend.scroll(x, y, amount) {
                Ok(()) => ToolResult::ok(format!("scrolled {amount} at {x},{y}")),
                Err(e) => ToolResult::err(e, None),
            }
        }
        other => ToolResult::err(format!("unsupported computer_use action: {other}"), None),
    }
}

/// Linux X11 backend using external CLI tools (xdotool, scrot/import).
pub struct X11CommandBackend;

impl X11CommandBackend {
    fn run_xdotool(&self, args: &[&str]) -> Result<(), String> {
        let output = Command::new("xdotool")
            .args(args)
            .output()
            .map_err(|e| format!("xdotool not available: {e}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "xdotool failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }
}

impl ComputerUseBackend for X11CommandBackend {
    fn screenshot(&self) -> Result<Screenshot, String> {
        let tmp = std::env::temp_dir().join(format!(
            "agentchat-shot-{}.png",
            std::process::id()
        ));
        let mut captured = false;
        let mut errors = Vec::new();
        for (cmd, args) in [
            ("scrot", vec!["-o", tmp.to_str().unwrap_or("")]),
            (
                "import",
                vec!["-window", "root", tmp.to_str().unwrap_or("")],
            ),
            ("gnome-screenshot", vec!["-f", tmp.to_str().unwrap_or("")]),
        ] {
            if args.iter().any(|a| a.is_empty()) {
                continue;
            }
            match Command::new(cmd).args(&args).status() {
                Ok(status) if status.success() && tmp.exists() => {
                    captured = true;
                    break;
                }
                Ok(status) => errors.push(format!("{cmd} exited {status}")),
                Err(e) => errors.push(format!("{cmd}: {e}")),
            }
        }
        if !captured {
            return Err(format!(
                "screenshot failed (tried scrot/import/gnome-screenshot): {}",
                errors.join("; ")
            ));
        }
        let bytes = std::fs::read(&tmp).map_err(|e| format!("read screenshot: {e}"))?;
        let _ = std::fs::remove_file(&tmp);
        Ok(Screenshot {
            mime_type: "image/png".into(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            width: None,
            height: None,
        })
    }

    fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
        self.run_xdotool(&["mousemove", "--sync", &x.to_string(), &y.to_string()])?;
        let btn = match button {
            "right" => "3",
            "middle" => "2",
            _ => "1",
        };
        self.run_xdotool(&["click", btn])
    }

    fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        self.run_xdotool(&["mousemove", "--sync", &x.to_string(), &y.to_string()])
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        self.run_xdotool(&["type", "--delay", "2", "--", text])
    }

    fn key(&self, keys: &str) -> Result<(), String> {
        self.run_xdotool(&["key", "--", keys])
    }

    fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String> {
        self.run_xdotool(&["mousemove", "--sync", &x.to_string(), &y.to_string()])?;
        let btn = if amount >= 0 { "4" } else { "5" };
        for _ in 0..amount.abs().min(20) {
            self.run_xdotool(&["click", btn])?;
        }
        Ok(())
    }
}
