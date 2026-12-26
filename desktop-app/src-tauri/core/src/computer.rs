//! Computer-use abstraction.
//!
//! The engine only talks to the `ComputerUseBackend` trait; the Tauri shell
//! wires the Linux command backend (xdotool + screenshot tool) or the
//! platform-specific backend. Every call is gated by the engine's permission
//! layer (ceiling + explicit user grant).

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};

use crate::tools::ToolResult;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
static SHOT_COUNTER: AtomicU64 = AtomicU64::new(1);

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
            Err(e) => ToolResult::err(
                e,
                Some(
                    "install a screenshot utility (grim, spectacle, gnome-screenshot, maim, scrot or ImageMagick import); on Wayland ensure grim works or a screen-portal capable tool is available",
                ),
            ),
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

pub fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || bytes[..8] != PNG_SIGNATURE {
        return None;
    }
    if &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

fn verify_png(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.is_empty() {
        return Err("empty image".into());
    }
    if bytes.len() < 8 || bytes[..8] != PNG_SIGNATURE {
        return Err(format!("not a PNG image ({} bytes)", bytes.len()));
    }
    parse_png_dimensions(bytes).ok_or_else(|| "PNG is missing valid IHDR dimensions".into())
}

fn unique_shot_path() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = SHOT_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "agentchat-shot-{}-{}-{n}.png",
        std::process::id(),
        nanos
    ))
}

#[derive(Clone, Copy)]
enum CaptureTarget {
    Stdout,
    File,
}

struct CaptureAttempt {
    label: &'static str,
    program: &'static str,
    args: Vec<String>,
    target: CaptureTarget,
}

fn stderr_excerpt(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    let mut out: String = trimmed.chars().take(300).collect();
    if trimmed.chars().count() > 300 {
        out.push('…');
    }
    out
}

fn build_attempts(path: &PathBuf) -> Vec<CaptureAttempt> {
    let p = path.to_string_lossy().to_string();
    let mut attempts = Vec::new();
    let wayland = std::env::var("WAYLAND_DISPLAY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if wayland {
        attempts.push(CaptureAttempt {
            label: "grim",
            program: "grim",
            args: vec!["-".into()],
            target: CaptureTarget::Stdout,
        });
        for (label, program, args) in [
            (
                "spectacle",
                "spectacle",
                vec!["-b".to_string(), "-n".to_string(), "-o".to_string(), p.clone()],
            ),
            (
                "gnome-screenshot",
                "gnome-screenshot",
                vec!["-f".to_string(), p.clone()],
            ),
            ("maim", "maim", vec![p.clone()]),
            ("scrot", "scrot", vec!["-o".to_string(), p.clone()]),
            (
                "import",
                "import",
                vec!["-window".to_string(), "root".to_string(), p.clone()],
            ),
        ] {
            attempts.push(CaptureAttempt {
                label,
                program,
                args,
                target: CaptureTarget::File,
            });
        }
    }
    for (label, program, args) in [
        (
            "import",
            "import",
            vec!["-window".to_string(), "root".to_string(), p.clone()],
        ),
        ("scrot", "scrot", vec!["-o".to_string(), p.clone()]),
        ("maim", "maim", vec![p.clone()]),
        (
            "gnome-screenshot",
            "gnome-screenshot",
            vec!["-f".to_string(), p.clone()],
        ),
        (
            "spectacle",
            "spectacle",
            vec!["-b".to_string(), "-n".to_string(), "-o".to_string(), p.clone()],
        ),
        (
            "xwd",
            "sh",
            vec![
                "-c".to_string(),
                "xwd -root -silent | convert xwd:- png:-".to_string(),
            ],
        ),
    ] {
        let target = if label == "xwd" {
            CaptureTarget::Stdout
        } else {
            CaptureTarget::File
        };
        attempts.push(CaptureAttempt {
            label,
            program,
            args,
            target,
        });
    }
    attempts
}

fn run_capture_attempt(
    attempt: &CaptureAttempt,
    path: &PathBuf,
) -> Result<Vec<u8>, String> {
    if matches!(attempt.target, CaptureTarget::File) {
        let _ = std::fs::remove_file(path);
    }
    let output = Command::new(attempt.program)
        .args(&attempt.args)
        .output()
        .map_err(|e| format!("{}: {e}", attempt.label))?;
    if !output.status.success() {
        let stderr = stderr_excerpt(&output.stderr);
        return Err(if stderr.is_empty() {
            format!("{}: exited with {}", attempt.label, output.status)
        } else {
            format!("{}: exited with {} ({stderr})", attempt.label, output.status)
        });
    }
    let bytes = match attempt.target {
        CaptureTarget::Stdout => {
            let bytes = output.stdout;
            if bytes.is_empty() {
                return Err(format!("{}: produced no image data", attempt.label));
            }
            bytes
        }
        CaptureTarget::File => {
            let bytes = std::fs::read(path)
                .map_err(|e| format!("{}: could not read capture ({e})", attempt.label))?;
            if bytes.is_empty() {
                return Err(format!("{}: produced an empty file", attempt.label));
            }
            bytes
        }
    };
    verify_png(&bytes).map_err(|e| format!("{}: {e}", attempt.label))?;
    Ok(bytes)
}

/// Linux screenshot backend using xdotool + a fallback chain of screenshot
/// tools (Wayland-aware, with X11 fallbacks).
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
        let path = unique_shot_path();
        let attempts = build_attempts(&path);
        let mut errors = Vec::new();
        for attempt in &attempts {
            match run_capture_attempt(attempt, &path) {
                Ok(bytes) => {
                    let _ = std::fs::remove_file(&path);
                    let (width, height) = parse_png_dimensions(&bytes)
                        .map(|(w, h)| (Some(w), Some(h)))
                        .unwrap_or((None, None));
                    return Ok(Screenshot {
                        mime_type: "image/png".into(),
                        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                        width,
                        height,
                    });
                }
                Err(e) => errors.push(e),
            }
        }
        let _ = std::fs::remove_file(&path);
        Err(format!(
            "screenshot failed (tried {} backends): {}",
            attempts.len(),
            errors.join("; ")
        ))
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

#[cfg(test)]
mod tests {
    use super::parse_png_dimensions;

    #[test]
    fn parses_png_ihdr_dimensions() {
        let mut bytes = vec![0u8; 24];
        bytes[..8].copy_from_slice(&super::PNG_SIGNATURE);
        bytes[12..16].copy_from_slice(b"IHDR");
        bytes[16..20].copy_from_slice(&800u32.to_be_bytes());
        bytes[20..24].copy_from_slice(&600u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&bytes), Some((800, 600)));
        assert_eq!(parse_png_dimensions(b"not a png"), None);
        bytes[16..20].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(parse_png_dimensions(&bytes), None);
    }
}
