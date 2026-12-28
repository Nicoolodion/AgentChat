//! Computer-use abstraction.
//!
//! The engine only talks to the `ComputerUseBackend` trait; the Tauri shell
//! wires the Linux command backend (`X11CommandBackend`) or a platform
//! specific backend. Every call is gated by the engine's permission layer
//! (ceiling + explicit user grant).
//!
//! Input is dispatched through a fallback chain so a missing `xdotool` does
//! not break computer use: xdotool -> python3 ctypes XTest -> xte ->
//! Wayland ydotool/wtype. Screenshots use a Wayland/X11 aware capture chain.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::tools::ToolResult;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
static SHOT_COUNTER: AtomicU64 = AtomicU64::new(1);

const MAX_SCROLL: i32 = 50;
const MAX_WAIT_SECONDS: f64 = 30.0;
/// Screenshots larger than this are re-encoded as JPEG to stay well below the
/// 5 MiB per-image cap of the native inference gateway.
const PNG_COMPRESS_THRESHOLD_BYTES: usize = 900 * 1024;
const SCREENSHOT_JPEG_QUALITY: u8 = 82;

/// Ratio from the coordinate space the model sees (screenshot pixels) to the
/// logical/input coordinate space the backend uses. Usually 1:1 after the
/// capture is resized to the screen's logical resolution.
static SHOT_COORD_SCALE: OnceLock<Mutex<(f64, f64)>> = OnceLock::new();

fn coord_scale() -> (f64, f64) {
    *SHOT_COORD_SCALE
        .get_or_init(|| Mutex::new((1.0, 1.0)))
        .lock()
        .unwrap()
}

fn set_coord_scale(sx: f64, sy: f64) {
    if sx.is_finite() && sy.is_finite() && sx > 0.0 && sy > 0.0 {
        *SHOT_COORD_SCALE
            .get_or_init(|| Mutex::new((1.0, 1.0)))
            .lock()
            .unwrap() = (sx, sy);
    }
}

fn to_input_point(x: i32, y: i32) -> (i32, i32) {
    let (sx, sy) = coord_scale();
    ((x as f64 * sx).round() as i32, (y as f64 * sy).round() as i32)
}

fn to_model_point(x: i32, y: i32) -> (i32, i32) {
    let (sx, sy) = coord_scale();
    ((x as f64 / sx).round() as i32, (y as f64 / sy).round() as i32)
}

const INPUT_HINT: &str = "on X11 install xdotool (or python3-xlib/libXtst or xte). On Wayland (KDE/KWin included) this backend uses absolute uinput devices via python3-evdev with write access to /dev/uinput (works even when xdotool/ydotool/wtype are absent); alternatively install ydotool/wtype. Clipboard operations need wl-copy/wl-paste (wl-clipboard) or xclip/xsel";
const SCREENSHOT_HINT: &str = "install a screenshot utility (grim, spectacle, gnome-screenshot, maim, scrot or ImageMagick import); on Wayland ensure grim works or a screen-portal capable tool is available";
const CLIPBOARD_HINT: &str = "install a clipboard utility (wl-clipboard for Wayland, or xclip/xsel for X11)";
const WINDOW_HINT: &str = "on KDE Wayland window listing/focusing uses KWin Scripting (needs python3-dbus + python3-gobject GLib); on X11 install wmctrl and/or xdotool";

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Screenshot {
    pub mime_type: String,
    pub data_base64: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Upscale factor applied to a small region screenshot for readability.
    /// `width`/`height` stay in logical (full-screen) units; `image_width`/
    /// `image_height` are the actual pixel dimensions of the encoded image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
}

/// Platform computer-use backend.
///
/// The six original methods are required; newer capabilities have default
/// implementations that delegate where possible and otherwise return an
/// `unsupported` error, so existing/mock backends keep compiling.
pub trait ComputerUseBackend: Send + Sync {
    fn screenshot(&self) -> Result<Screenshot, String>;
    fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String>;
    fn move_to(&self, x: i32, y: i32) -> Result<(), String>;
    fn type_text(&self, text: &str) -> Result<(), String>;
    fn key(&self, keys: &str) -> Result<(), String>;
    fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String>;

    fn screenshot_region(&self, region: Option<Region>) -> Result<Screenshot, String> {
        match region {
            None => self.screenshot(),
            Some(_) => Err("region screenshots unsupported by this backend".into()),
        }
    }

    fn click_ext(
        &self,
        x: i32,
        y: i32,
        button: &str,
        count: u32,
        modifiers: &[String],
    ) -> Result<(), String> {
        let mut held: Vec<&String> = Vec::new();
        for modifier in modifiers {
            if self.key_down(modifier).is_ok() {
                held.push(modifier);
            }
        }
        let mut outcome = Ok(());
        for _ in 0..count.max(1) {
            if let Err(e) = self.click(x, y, button) {
                outcome = Err(e);
                break;
            }
        }
        for modifier in held.iter().rev() {
            let _ = self.key_up(modifier);
        }
        outcome
    }

    fn move_relative(&self, dx: i32, dy: i32) -> Result<(), String> {
        if let Ok((x, y)) = self.cursor_position() {
            return self.move_to(x.saturating_add(dx), y.saturating_add(dy));
        }
        Err("move_relative unsupported by this backend".into())
    }

    fn drag(
        &self,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        let _ = (from_x, from_y, to_x, to_y, button, duration_ms, steps);
        Err("drag unsupported by this backend".into())
    }

    /// Press, move through every point in order, and release: one continuous
    /// stroke for drawing poly-lines, freehand curves and shape outlines.
    fn drag_path(
        &self,
        points: &[(i32, i32)],
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        if points.len() < 2 {
            return Err("path requires at least two points".into());
        }
        let segments = (points.len() - 1) as u32;
        let per_segment = duration_ms / segments.max(1);
        for pair in points.windows(2) {
            self.drag(
                pair[0].0,
                pair[0].1,
                pair[1].0,
                pair[1].1,
                button,
                per_segment,
                steps,
            )?;
        }
        Ok(())
    }

    fn type_text_with_delay(&self, text: &str, delay_ms: u32) -> Result<(), String> {
        let _ = delay_ms;
        self.type_text(text)
    }

    fn key_down(&self, keys: &str) -> Result<(), String> {
        let _ = keys;
        Err("key_down unsupported by this backend".into())
    }

    fn key_up(&self, keys: &str) -> Result<(), String> {
        let _ = keys;
        Err("key_up unsupported by this backend".into())
    }

    fn scroll_ext(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        vertical: i32,
        horizontal: i32,
    ) -> Result<(), String> {
        if horizontal != 0 {
            return Err("horizontal scrolling unsupported by this backend".into());
        }
        self.scroll(x.unwrap_or(0), y.unwrap_or(0), vertical)
    }

    fn cursor_position(&self) -> Result<(i32, i32), String> {
        Err("cursor_position unsupported by this backend".into())
    }

    fn screen_size(&self) -> Result<(u32, u32), String> {
        Err("screen_size unsupported by this backend".into())
    }

    fn clipboard_set(&self, text: &str) -> Result<(), String> {
        let _ = text;
        Err("clipboard_set unsupported by this backend".into())
    }

    fn clipboard_get(&self) -> Result<String, String> {
        Err("clipboard_get unsupported by this backend".into())
    }

    fn paste(&self, text: Option<&str>) -> Result<(), String> {
        if let Some(text) = text {
            self.clipboard_set(text)?;
        }
        self.key("ctrl+v")
    }

    fn launch(&self, command: &str) -> Result<u32, String> {
        let _ = command;
        Err("launch unsupported by this backend".into())
    }

    fn list_windows(&self) -> Result<Vec<String>, String> {
        Err("window listing unsupported by this backend".into())
    }

    fn focus_window(&self, title: &str) -> Result<(), String> {
        let _ = title;
        Err("window focus unsupported by this backend".into())
    }
}

// ---------------------------------------------------------------------------
// Action dispatch
// ---------------------------------------------------------------------------

struct Outcome {
    /// Summary object for the action (without image payload).
    value: Value,
    /// Present when the action produced a screenshot image.
    image: Option<Screenshot>,
}

/// Executes the `computer_use` tool JSON against a backend.
///
/// Accepts either a single action (`args.action`) or a sequential batch
/// (`args.actions: [{action, ...}, ...]`).
pub fn execute_computer_action(backend: &dyn ComputerUseBackend, args: &Value) -> ToolResult {
    if let Some(actions_value) = args.get("actions") {
        let Some(actions) = actions_value.as_array() else {
            return ToolResult::err("'actions' must be an array of action objects", None);
        };
        return execute_batch(backend, actions);
    }

    let Some(action) = args.get("action").and_then(Value::as_str) else {
        return ToolResult::err("missing 'action'", None);
    };
    execute_single(backend, action, args)
}

fn execute_single(backend: &dyn ComputerUseBackend, action: &str, args: &Value) -> ToolResult {
    match run_action(backend, action, args) {
        Ok(outcome) => {
            if action == "screenshot" {
                if let Some(shot) = outcome.image {
                    let mut value = outcome.value;
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("mimeType".into(), json!(shot.mime_type));
                        obj.insert("imageBase64".into(), json!(shot.data_base64));
                        obj.insert("width".into(), json!(shot.width));
                        obj.insert("height".into(), json!(shot.height));
                    }
                    return ToolResult::ok(value.to_string());
                }
            }
            ToolResult::ok(outcome.value.to_string())
        }
        Err(error) => ToolResult::err(error, recovery_hint_for(action)),
    }
}

fn execute_batch(backend: &dyn ComputerUseBackend, actions: &[Value]) -> ToolResult {
    if actions.is_empty() {
        return ToolResult::err("'actions' must contain at least one action", None);
    }

    let mut results: Vec<Value> = Vec::with_capacity(actions.len());
    let mut failures = 0usize;
    let mut last_shot: Option<Screenshot> = None;
    let mut screenshots: Vec<Value> = Vec::new();

    for item in actions {
        if !item.is_object() {
            failures += 1;
            results.push(json!({"ok": false, "error": "batch entry must be an action object"}));
            continue;
        }
        let Some(action) = item.get("action").and_then(Value::as_str) else {
            failures += 1;
            results.push(json!({"ok": false, "error": "missing 'action' in batch entry"}));
            continue;
        };
        if action.trim().is_empty() {
            failures += 1;
            results.push(json!({"ok": false, "error": "empty 'action' in batch entry"}));
            continue;
        }
        match run_action(backend, action, item) {
            Ok(outcome) => {
                let mut summary = match outcome.value {
                    Value::Object(map) => map,
                    other => {
                        let mut map = Map::new();
                        map.insert("value".into(), other);
                        map
                    }
                };
                if let Some(shot) = outcome.image {
                    let mut entry = summary.clone();
                    entry.insert("imageBase64".into(), json!(shot.data_base64));
                    screenshots.push(Value::Object(entry));
                    last_shot = Some(shot);
                }
                summary.insert("ok".into(), Value::Bool(true));
                results.push(Value::Object(summary));
            }
            Err(error) => {
                failures += 1;
                results.push(json!({"ok": false, "action": action, "error": error}));
            }
        }
    }

    let mut top = Map::new();
    top.insert("action".into(), json!("batch"));
    top.insert("ok".into(), json!(failures == 0));
    top.insert("results".into(), Value::Array(results));
    if screenshots.len() > 1 {
        top.insert("screenshots".into(), Value::Array(screenshots));
    }
    if let Some(shot) = last_shot {
        top.insert("imageBase64".into(), json!(shot.data_base64));
        top.insert("mimeType".into(), json!(shot.mime_type));
        top.insert("width".into(), json!(shot.width));
        top.insert("height".into(), json!(shot.height));
        if let Some(scale) = shot.scale {
            top.insert("scale".into(), json!(scale));
        }
        if let Some(width) = shot.image_width {
            top.insert("imageWidth".into(), json!(width));
        }
        if let Some(height) = shot.image_height {
            top.insert("imageHeight".into(), json!(height));
        }
    }
    let output = Value::Object(top).to_string();

    if failures == 0 {
        ToolResult::ok(output)
    } else {
        ToolResult {
            ok: false,
            output,
            error: Some(format!("{failures} of {} action(s) failed", actions.len())),
            recovery_hint: Some(
                if cfg!(windows) {
                    "Windows input uses Win32 SendInput via PowerShell; ensure powershell.exe is available and the app runs in an interactive desktop session"
                } else {
                    INPUT_HINT
                }
                .to_string(),
            ),
        }
    }
}

fn recovery_hint_for(action: &str) -> Option<&'static str> {
    if cfg!(windows) {
        return match action {
            "screenshot" => Some("Windows capture uses PowerShell + System.Drawing; ensure powershell.exe is available and the app runs in an interactive desktop session"),
            "clipboard_set" | "clipboard_get" | "paste" => Some("Windows clipboard uses PowerShell Set-Clipboard/Get-Clipboard; ensure powershell.exe is available"),
            "windows" | "focus" => Some("Windows window listing/focusing uses the Win32 API via PowerShell; ensure powershell.exe is available"),
            "wait" | "launch" => None,
            _ => Some("Windows input uses Win32 SendInput via PowerShell; ensure powershell.exe is available and the app runs in an interactive desktop session"),
        };
    }
    match action {
        "screenshot" => Some(SCREENSHOT_HINT),
        "clipboard_set" | "clipboard_get" => Some(CLIPBOARD_HINT),
        "paste" => Some(CLIPBOARD_HINT),
        "windows" | "focus" => Some(WINDOW_HINT),
        "wait" | "launch" => None,
        "click" | "double_click" | "right_click" | "move" | "move_relative" | "drag"
        | "path" | "type" | "key" | "key_down" | "key_up" | "scroll" | "cursor_position"
        | "screen_size" => Some(INPUT_HINT),
        _ => None,
    }
}

fn run_action(
    backend: &dyn ComputerUseBackend,
    action: &str,
    args: &Value,
) -> Result<Outcome, String> {
    match action {
        "screenshot" => {
            let region = parse_region(args)?;
            let shot = match region {
                Some(region) => match backend.screenshot_region(Some(region)) {
                    Ok(shot) => shot,
                    // Region capture is optional; fall back to a full capture.
                    Err(_) => backend.screenshot()?,
                },
                None => backend.screenshot()?,
            };
            let mut value = json!({
                "action": "screenshot",
                "mimeType": shot.mime_type.clone(),
                "width": shot.width,
                "height": shot.height
            });
            if let Some(region) = &region {
                value["region"] = json!({
                    "x": region.x,
                    "y": region.y,
                    "width": region.width,
                    "height": region.height
                });
            }
            if let Some(scale) = shot.scale {
                value["scale"] = json!(scale);
            }
            if let Some(width) = shot.image_width {
                value["imageWidth"] = json!(width);
            }
            if let Some(height) = shot.image_height {
                value["imageHeight"] = json!(height);
            }
            Ok(Outcome {
                value,
                image: Some(shot),
            })
        }
        "click" | "double_click" | "right_click" => {
            let x = arg_i32(args, "x", 0);
            let y = arg_i32(args, "y", 0);
            let default_button = if action == "right_click" { "right" } else { "left" };
            let button = match args.get("button").and_then(Value::as_str) {
                Some(button) => normalize_button(button)?,
                None => default_button.to_string(),
            };
            let default_count = if action == "double_click" { 2 } else { 1 };
            let count = args
                .get("count")
                .or_else(|| args.get("clicks"))
                .and_then(value_as_i32)
                .unwrap_or(default_count)
                .clamp(1, 3) as u32;
            let modifiers = parse_modifiers(args);
            backend.click_ext(x, y, &button, count, &modifiers)?;
            Ok(Outcome {
                value: json!({
                    "action": action,
                    "x": x,
                    "y": y,
                    "button": button,
                    "count": count,
                    "modifiers": modifiers
                }),
                image: None,
            })
        }
        "move" => {
            let x = arg_i32(args, "x", 0);
            let y = arg_i32(args, "y", 0);
            backend.move_to(x, y)?;
            Ok(Outcome {
                value: json!({"action": "move", "x": x, "y": y}),
                image: None,
            })
        }
        "move_relative" => {
            let dx = arg_i32(args, "dx", 0);
            let dy = arg_i32(args, "dy", 0);
            backend.move_relative(dx, dy)?;
            Ok(Outcome {
                value: json!({"action": "move_relative", "dx": dx, "dy": dy}),
                image: None,
            })
        }
        "drag" => {
            let from_x = arg_i32(args, "from_x", arg_i32(args, "x1", arg_i32(args, "x", 0)));
            let from_y = arg_i32(args, "from_y", arg_i32(args, "y1", arg_i32(args, "y", 0)));
            let to_x = arg_i32(args, "to_x", arg_i32(args, "x2", arg_i32(args, "x", 0)));
            let to_y = arg_i32(args, "to_y", arg_i32(args, "y2", arg_i32(args, "y", 0)));
            let button = match args.get("button").and_then(Value::as_str) {
                Some(button) => normalize_button(button)?,
                None => "left".to_string(),
            };
            let duration_ms = args
                .get("duration_ms")
                .and_then(value_as_f64)
                .or_else(|| args.get("duration").and_then(value_as_f64))
                .unwrap_or(250.0)
                .clamp(0.0, 5000.0)
                .round() as u32;
            let steps = arg_i32(args, "steps", 12).clamp(1, 100) as u32;
            backend.drag(from_x, from_y, to_x, to_y, &button, duration_ms, steps)?;
            Ok(Outcome {
                value: json!({
                    "action": "drag",
                    "fromX": from_x,
                    "fromY": from_y,
                    "toX": to_x,
                    "toY": to_y,
                    "button": button,
                    "durationMs": duration_ms,
                    "steps": steps
                }),
                image: None,
            })
        }
        "path" => {
            let points = parse_path_points(args)?;
            let button = match args.get("button").and_then(Value::as_str) {
                Some(button) => normalize_button(button)?,
                None => "left".to_string(),
            };
            let duration_ms = args
                .get("duration_ms")
                .and_then(value_as_f64)
                .or_else(|| args.get("duration").and_then(value_as_f64))
                .unwrap_or(250.0)
                .clamp(0.0, 5000.0)
                .round() as u32;
            let steps = arg_i32(args, "steps", 12).clamp(1, 100) as u32;
            backend.drag_path(&points, &button, duration_ms, steps)?;
            Ok(Outcome {
                value: json!({
                    "action": "path",
                    "points": points.len(),
                    "fromX": points[0].0,
                    "fromY": points[0].1,
                    "toX": points[points.len() - 1].0,
                    "toY": points[points.len() - 1].1,
                    "button": button,
                    "durationMs": duration_ms,
                    "steps": steps
                }),
                image: None,
            })
        }
        "type" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("");
            let delay_ms = arg_i32(args, "delay", 2).clamp(0, 1000) as u32;
            backend.type_text_with_delay(text, delay_ms)?;
            Ok(Outcome {
                value: json!({
                    "action": "type",
                    "chars": text.chars().count(),
                    "delayMs": delay_ms
                }),
                image: None,
            })
        }
        "key" => {
            let keys = canonical_keys(args.get("keys").and_then(Value::as_str).unwrap_or(""))?;
            backend.key(&keys)?;
            Ok(Outcome {
                value: json!({"action": "key", "keys": keys}),
                image: None,
            })
        }
        "key_down" => {
            let keys = canonical_keys(args.get("keys").and_then(Value::as_str).unwrap_or(""))?;
            backend.key_down(&keys)?;
            Ok(Outcome {
                value: json!({"action": "key_down", "keys": keys}),
                image: None,
            })
        }
        "key_up" => {
            let keys = canonical_keys(args.get("keys").and_then(Value::as_str).unwrap_or(""))?;
            backend.key_up(&keys)?;
            Ok(Outcome {
                value: json!({"action": "key_up", "keys": keys}),
                image: None,
            })
        }
        "scroll" => {
            let x = args.get("x").and_then(value_as_i32);
            let y = args.get("y").and_then(value_as_i32);
            let mut vertical = args
                .get("amount")
                .or_else(|| args.get("vertical"))
                .and_then(value_as_i32)
                .unwrap_or(3)
                .clamp(-MAX_SCROLL, MAX_SCROLL);
            let mut horizontal = args
                .get("h_amount")
                .or_else(|| args.get("horizontal"))
                .and_then(value_as_i32)
                .unwrap_or(0)
                .clamp(-MAX_SCROLL, MAX_SCROLL);
            if let Some(direction) = args.get("direction").and_then(Value::as_str) {
                match direction.trim().to_ascii_lowercase().as_str() {
                    "up" => {
                        horizontal = 0;
                        vertical = vertical.abs().max(1);
                    }
                    "down" => {
                        horizontal = 0;
                        vertical = -vertical.abs().max(1);
                    }
                    "right" => {
                        vertical = 0;
                        horizontal = horizontal.abs().max(1);
                    }
                    "left" => {
                        vertical = 0;
                        horizontal = -horizontal.abs().max(1);
                    }
                    _ => {}
                }
            }
            backend.scroll_ext(x, y, vertical, horizontal)?;
            Ok(Outcome {
                value: json!({
                    "action": "scroll",
                    "x": x,
                    "y": y,
                    "amount": vertical,
                    "horizontal": horizontal
                }),
                image: None,
            })
        }
        "wait" => {
            let seconds = arg_f64(args, "seconds", 0.0).clamp(0.0, MAX_WAIT_SECONDS);
            if seconds > 0.0 {
                thread::sleep(Duration::from_secs_f64(seconds));
            }
            Ok(Outcome {
                value: json!({"action": "wait", "seconds": seconds}),
                image: None,
            })
        }
        "cursor_position" => {
            let (x, y) = backend.cursor_position()?;
            Ok(Outcome {
                value: json!({"action": "cursor_position", "x": x, "y": y}),
                image: None,
            })
        }
        "screen_size" => {
            let (width, height) = match backend.screen_size() {
                Ok(size) => size,
                Err(error) => match backend.screenshot() {
                    Ok(shot) => match (shot.width, shot.height) {
                        (Some(width), Some(height)) => (width, height),
                        _ => return Err(format!("{error}; screenshot fallback had no dimensions")),
                    },
                    Err(fallback_error) => {
                        return Err(format!("{error}; screenshot fallback: {fallback_error}"))
                    }
                },
            };
            Ok(Outcome {
                value: json!({
                    "action": "screen_size",
                    "width": width,
                    "height": height
                }),
                image: None,
            })
        }
        "clipboard_set" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "clipboard_set requires a string 'text'".to_string())?;
            backend.clipboard_set(text)?;
            Ok(Outcome {
                value: json!({"action": "clipboard_set", "chars": text.chars().count()}),
                image: None,
            })
        }
        "clipboard_get" => {
            let text = backend.clipboard_get()?;
            Ok(Outcome {
                value: json!({"action": "clipboard_get", "text": text}),
                image: None,
            })
        }
        "paste" => {
            let text = args.get("text").and_then(Value::as_str);
            backend.paste(text)?;
            Ok(Outcome {
                value: json!({
                    "action": "paste",
                    "chars": text.map(|t| t.chars().count()).unwrap_or(0)
                }),
                image: None,
            })
        }
        "launch" => {
            let command = args
                .get("command")
                .or_else(|| args.get("app"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|command| !command.is_empty())
                .ok_or_else(|| "launch requires a non-empty 'command'".to_string())?;
            let pid = backend.launch(command)?;
            Ok(Outcome {
                value: json!({"action": "launch", "command": command, "pid": pid}),
                image: None,
            })
        }
        "windows" => {
            let windows = backend.list_windows()?;
            Ok(Outcome {
                value: json!({"action": "windows", "windows": windows}),
                image: None,
            })
        }
        "focus" => {
            let title = args
                .get("title")
                .or_else(|| args.get("window"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .ok_or_else(|| "focus requires a non-empty 'title'".to_string())?;
            backend.focus_window(title)?;
            Ok(Outcome {
                value: json!({"action": "focus", "title": title}),
                image: None,
            })
        }
        other => Err(format!("unsupported computer_use action: {other}")),
    }
}

fn parse_path_points(args: &Value) -> Result<Vec<(i32, i32)>, String> {
    let raw = args
        .get("points")
        .or_else(|| args.get("path"))
        .and_then(Value::as_array)
        .ok_or_else(|| "path requires 'points': an array of [x,y] points".to_string())?;
    if raw.len() < 2 {
        return Err("path requires at least two points".into());
    }
    if raw.len() > 512 {
        return Err("path supports at most 512 points".into());
    }
    // Flat [x1,y1,x2,y2,...] is accepted as well as nested arrays / objects.
    if raw.iter().all(|item| item.is_number()) {
        if raw.len() % 2 != 0 {
            return Err("flat 'points' array must contain an even number of coordinates".into());
        }
        let mut out = Vec::with_capacity(raw.len() / 2);
        for pair in raw.chunks_exact(2) {
            let x = value_as_i32(&pair[0])
                .ok_or_else(|| "path point coordinates must be integers".to_string())?;
            let y = value_as_i32(&pair[1])
                .ok_or_else(|| "path point coordinates must be integers".to_string())?;
            out.push((x, y));
        }
        return Ok(out);
    }
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let (x, y) = match item {
            Value::Array(coords) if coords.len() == 2 => {
                let x = value_as_i32(&coords[0])
                    .ok_or_else(|| "path point x must be an integer".to_string())?;
                let y = value_as_i32(&coords[1])
                    .ok_or_else(|| "path point y must be an integer".to_string())?;
                (x, y)
            }
            Value::Object(map) => {
                let x = map
                    .get("x")
                    .and_then(value_as_i32)
                    .ok_or_else(|| "path point object requires x".to_string())?;
                let y = map
                    .get("y")
                    .and_then(value_as_i32)
                    .ok_or_else(|| "path point object requires y".to_string())?;
                (x, y)
            }
            _ => {
                return Err(
                    "each path point must be [x,y] or {x,y} (or use a flat coordinate array)".into(),
                )
            }
        };
        out.push((x, y));
    }
    Ok(out)
}

fn parse_region(args: &Value) -> Result<Option<Region>, String> {
    let Some(region) = args.get("region") else {
        return Ok(None);
    };
    if region.is_null() {
        return Ok(None);
    }
    let Some(obj) = region.as_object() else {
        return Err("'region' must be an object {x,y,width,height}".into());
    };
    let x = obj.get("x").and_then(value_as_i32).unwrap_or(0);
    let y = obj.get("y").and_then(value_as_i32).unwrap_or(0);
    let width = obj
        .get("width")
        .and_then(value_as_i32)
        .ok_or_else(|| "region requires 'width'".to_string())?;
    let height = obj
        .get("height")
        .and_then(value_as_i32)
        .ok_or_else(|| "region requires 'height'".to_string())?;
    if width <= 0 || height <= 0 {
        return Err("region width and height must be positive".into());
    }
    Ok(Some(Region {
        x,
        y,
        width: width as u32,
        height: height as u32,
    }))
}

fn value_as_i32(value: &Value) -> Option<i32> {
    value
        .as_i64()
        .map(|v| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
        .or_else(|| {
            value
                .as_f64()
                .map(|v| v.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32)
        })
        .or_else(|| value.as_str().and_then(|s| s.trim().parse().ok()))
}

fn arg_i32(args: &Value, key: &str, default: i32) -> i32 {
    args.get(key).and_then(value_as_i32).unwrap_or(default)
}

fn value_as_f64(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse().ok()))
}

fn arg_f64(args: &Value, key: &str, default: f64) -> f64 {
    args.get(key).and_then(value_as_f64).unwrap_or(default)
}

fn normalize_button(input: &str) -> Result<String, String> {
    match input.trim().to_ascii_lowercase().as_str() {
        "left" | "l" | "1" => Ok("left".into()),
        "middle" | "m" | "2" | "center" => Ok("middle".into()),
        "right" | "r" | "3" => Ok("right".into()),
        other => Err(format!(
            "unsupported mouse button '{other}' (use left, middle or right)"
        )),
    }
}

fn parse_modifiers(args: &Value) -> Vec<String> {
    let raw: Vec<String> = match args.get("modifiers") {
        Some(Value::String(value)) => vec![value.clone()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    };
    canonical_modifiers(&raw)
}

fn canonical_modifiers(modifiers: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for modifier in modifiers {
        for part in modifier.split(|c: char| c == '+' || c == ',' || c.is_whitespace()) {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let token = canonical_key_token(part);
            if !out.contains(&token) {
                out.push(token);
            }
        }
        if out.len() >= 6 {
            break;
        }
    }
    out.truncate(6);
    out
}

fn canonical_key_token(token: &str) -> String {
    let trimmed = token.trim();
    let low = trimmed.to_ascii_lowercase();
    let mapped = match low.as_str() {
        "ctrl" | "control" => Some("Control_L"),
        "shift" => Some("Shift_L"),
        "alt" | "option" => Some("Alt_L"),
        "super" | "meta" | "win" | "cmd" | "command" | "logo" => Some("Super_L"),
        "enter" | "return" | "ret" => Some("Return"),
        "esc" | "escape" => Some("Escape"),
        "tab" => Some("Tab"),
        "backspace" | "back_space" | "bksp" => Some("BackSpace"),
        "delete" | "del" => Some("Delete"),
        "home" => Some("Home"),
        "end" => Some("End"),
        "page_up" | "pageup" | "prior" | "pgup" => Some("Page_Up"),
        "page_down" | "pagedown" | "next" | "pgdn" => Some("Page_Down"),
        "up" => Some("Up"),
        "down" => Some("Down"),
        "left" => Some("Left"),
        "right" => Some("Right"),
        "space" | "spacebar" => Some("space"),
        "insert" | "ins" => Some("Insert"),
        "print" | "printscreen" | "prtsc" => Some("Print"),
        "menu" => Some("Menu"),
        "capslock" | "caps_lock" => Some("Caps_Lock"),
        _ => None,
    };
    if let Some(name) = mapped {
        return name.to_string();
    }
    if let Some(rest) = low.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u8>() {
            if (1..=24).contains(&n) {
                return format!("F{n}");
            }
        }
    }
    trimmed.to_string()
}

/// Normalize a key spec like `ctrl+shift+s` or `Page_Up` into X keysym names.
fn canonical_keys(keys: &str) -> Result<String, String> {
    let mut chords: Vec<String> = Vec::new();
    for chord in keys.split_whitespace() {
        let mut tokens: Vec<String> = Vec::new();
        for raw in chord.split('+') {
            let raw = raw.trim();
            if raw.is_empty() {
                continue;
            }
            tokens.push(canonical_key_token(raw));
        }
        // Models commonly write shortcuts as `CTRL+T` or `Control_L+A`.
        // A bare uppercase letter in a chord means the key, not Shift+key,
        // unless Shift is explicitly listed. Without this, Ctrl+A became
        // Ctrl+Shift+A (e.g. Vivaldi's tab search) and Ctrl+T became
        // Ctrl+Shift+T (reopen closed tab).
        let explicit_shift = tokens
            .iter()
            .any(|token| token == "Shift_L" || token == "Shift_R" || token == "Shift");
        if !explicit_shift {
            for token in tokens.iter_mut() {
                let mut chars = token.chars();
                let (Some(first), None) = (chars.next(), chars.next()) else {
                    continue;
                };
                if first.is_alphabetic() {
                    *token = token.to_ascii_lowercase();
                }
            }
        }
        if !tokens.is_empty() {
            chords.push(tokens.join("+"));
        }
    }
    if chords.is_empty() {
        return Err("keys must not be empty".into());
    }
    Ok(chords.join(" "))
}

fn canonical_tokens(keys: &str) -> Vec<String> {
    let mut out = Vec::new();
    for chord in keys.split_whitespace() {
        for token in chord.split('+') {
            let token = token.trim();
            if !token.is_empty() {
                out.push(token.to_string());
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Subprocess helpers (timeouts, cached command availability)
// ---------------------------------------------------------------------------

fn which_cached(name: &str) -> bool {
    static CACHE: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(found) = map.get(name) {
            return *found;
        }
    }
    let found = which_uncached(name);
    if let Ok(mut map) = cache.lock() {
        map.insert(name.to_string(), found);
    }
    found
}

fn which_uncached(name: &str) -> bool {
    if name.contains('/') {
        return is_executable(Path::new(name));
    }
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&paths) {
        if is_executable(&dir.join(name)) {
            return true;
        }
    }
    false
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

struct CmdOutput {
    success: bool,
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// Run a subprocess with a hard timeout. Reader threads drain stdout/stderr
/// concurrently so large screenshot streams cannot deadlock on a full pipe.
fn run_command(
    program: &str,
    args: &[String],
    stdin_data: Option<&[u8]>,
    timeout: Duration,
) -> Result<CmdOutput, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| format!("{program}: {e}"))?;

    if let Some(data) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let data = data.to_vec();
            thread::spawn(move || {
                use std::io::Write;
                let _ = stdin.write_all(&data);
            });
        }
    }

    let stdout_pipe = child.stdout.take();
    let out_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_pipe = child.stderr.take();
    let err_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program}: wait failed: {e}"));
            }
        }
    };

    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();

    if timed_out {
        return Err(format!(
            "{program} timed out after {:.1}s",
            timeout.as_secs_f32()
        ));
    }

    let status = status.ok_or_else(|| format!("{program}: process exited without status"))?;
    Ok(CmdOutput {
        success: status.success(),
        code: status.code(),
        stdout,
        stderr,
    })
}

/// Runs a short-lived command without capturing stdout/stderr. Needed for
/// clipboard owners (wl-copy, xclip) that fork a background daemon inheriting
/// pipes: capturing pipes would keep waiting for EOF after the parent exited.
fn run_command_quiet(
    program: &str,
    args: &[String],
    stdin_data: Option<&[u8]>,
    timeout: Duration,
) -> Result<CmdOutput, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|e| format!("{program}: {e}"))?;
    if let Some(data) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let data = data.to_vec();
            thread::spawn(move || {
                let _ = stdin.write_all(&data);
            });
        }
    }
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program}: wait failed: {e}"));
            }
        }
    };
    if timed_out {
        return Err(format!(
            "{program} timed out after {:.1}s",
            timeout.as_secs_f32()
        ));
    }
    let status = status.ok_or_else(|| format!("{program}: process exited without status"))?;
    Ok(CmdOutput {
        success: status.success(),
        code: status.code(),
        stdout: Vec::new(),
        stderr: Vec::new(),
    })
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

fn output_detail(output: &CmdOutput) -> String {
    let stderr = stderr_excerpt(&output.stderr);
    if !stderr.is_empty() {
        stderr
    } else {
        match output.code {
            Some(code) => format!("exited with status {code}"),
            None => "terminated by signal".to_string(),
        }
    }
}

fn cmd_failure(program: &str, output: &CmdOutput) -> String {
    format!("{program}: {}", output_detail(output))
}

fn record<T>(result: Result<T, String>, errors: &mut Vec<String>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            errors.push(error);
            None
        }
    }
}

fn input_failure(op: &str, errors: &[String]) -> String {
    if errors.is_empty() {
        format!("{op} failed: no input backend available")
    } else {
        format!("{op} failed: {}", errors.join("; "))
    }
}

fn wayland_display() -> bool {
    if std::env::var("WAYLAND_DISPLAY")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        return true;
    }
    std::env::var("XDG_SESSION_TYPE")
        .map(|value| value.trim().eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
}

fn base64_text(value: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(value.as_bytes())
}

// ---------------------------------------------------------------------------
// Wayland: persistent uinput absolute pointer + keyboard + wheel helper
// ---------------------------------------------------------------------------

const UINPUT_HELPER_PY: &str = include_str!("uinput_helper.py");
const KWIN_WINDOW_PY: &str = include_str!("kwin_window_helper.py");

struct UinputHelper {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

enum UinputState {
    Uninitialized,
    Ready(UinputHelper),
    Failed(String),
}

static UINPUT_STATE: OnceLock<Mutex<UinputState>> = OnceLock::new();

impl UinputHelper {
    fn spawn() -> Result<Self, String> {
        if !which_cached("python3") {
            return Err("python3 not installed".into());
        }
        let mut child = Command::new("python3")
            .args(["-u", "-c", UINPUT_HELPER_PY])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("uinput helper spawn failed: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "uinput helper missing stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "uinput helper missing stdout".to_string())?;
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("uinput helper read failed: {e}"))?;
        let trimmed = line.trim();
        if n == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err("uinput helper exited before READY (python3-evdev or /dev/uinput unavailable)".into());
        }
        if let Some(err) = trimmed.strip_prefix("ERR ") {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err.to_string());
        }
        if trimmed == "ERR" {
            let _ = child.kill();
            let _ = child.wait();
            return Err("uinput helper failed to start".into());
        }
        if trimmed != "READY" {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("unexpected uinput helper greeting: {trimmed}"));
        }
        Ok(UinputHelper {
            child,
            stdin,
            stdout: reader,
        })
    }

    fn send(&mut self, command: &str) -> Result<String, String> {
        writeln!(self.stdin, "{command}").map_err(|e| format!("helper write failed: {e}"))?;
        self.stdin
            .flush()
            .map_err(|e| format!("helper write failed: {e}"))?;
        let mut line = String::new();
        let n = self
            .stdout
            .read_line(&mut line)
            .map_err(|e| format!("helper read failed: {e}"))?;
        if n == 0 {
            return Err("helper exited".into());
        }
        let trimmed = line.trim();
        if trimmed == "OK" {
            return Ok(String::new());
        }
        if let Some(text) = trimmed.strip_prefix("OK ") {
            return Ok(text.to_string());
        }
        if let Some(err) = trimmed.strip_prefix("ERR ") {
            return Err(err.to_string());
        }
        if trimmed == "ERR" {
            return Err("uinput command failed".into());
        }
        Err(format!("unexpected uinput helper response: {trimmed}"))
    }
}

impl Drop for UinputHelper {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn uinput_call(command: &str) -> Result<String, String> {
    let mut guard = UINPUT_STATE
        .get_or_init(|| Mutex::new(UinputState::Uninitialized))
        .lock()
        .unwrap();
    match &mut *guard {
        UinputState::Failed(message) => return Err(format!("uinput: {message}")),
        UinputState::Uninitialized => match UinputHelper::spawn() {
            Ok(helper) => *guard = UinputState::Ready(helper),
            Err(error) => {
                *guard = UinputState::Failed(error.clone());
                return Err(format!("uinput: {error}"));
            }
        },
        UinputState::Ready(_) => {}
    }
    let helper = match &mut *guard {
        UinputState::Ready(helper) => helper,
        _ => unreachable!(),
    };
    match helper.send(command) {
        Ok(value) => Ok(value),
        Err(error) => {
            let process_error = error == "helper exited"
                || error.starts_with("helper read failed")
                || error.starts_with("helper write failed");
            if process_error {
                *guard = UinputState::Uninitialized;
            }
            Err(format!("uinput: {error}"))
        }
    }
}

fn try_kwin_helper(op: &str, title: Option<&str>, timeout: Duration) -> Result<String, String> {
    if !which_cached("python3") {
        return Err("python3 not installed".into());
    }
    let mut args = vec![
        "-c".to_string(),
        KWIN_WINDOW_PY.to_string(),
        op.to_string(),
    ];
    if let Some(title) = title {
        args.push(title.to_string());
    }
    let output = run_command("python3", &args, None, timeout)?;
    if output.success {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(format!("KWin(window helper): {}", output_detail(&output)))
    }
}

fn parse_kwin_window_list(payload: &str) -> Result<Vec<String>, String> {
    let parsed: Value =
        serde_json::from_str(payload).map_err(|e| format!("invalid KWin window payload: {e}"))?;
    if parsed.get("kind").and_then(Value::as_str) != Some("windows") {
        return Err("KWin window helper returned unexpected payload".into());
    }
    let windows = parsed
        .get("windows")
        .and_then(Value::as_array)
        .ok_or_else(|| "KWin window payload had no windows array".to_string())?;
    let mut active = Vec::new();
    let mut rest = Vec::new();
    for window in windows {
        if window.get("skipTaskbar").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let caption = window
            .get("caption")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if caption.is_empty() {
            continue;
        }
        let entry = caption.to_string();
        if active.contains(&entry) || rest.contains(&entry) {
            continue;
        }
        if window.get("active").and_then(Value::as_bool).unwrap_or(false) {
            active.push(entry);
        } else {
            rest.push(entry);
        }
    }
    active.extend(rest);
    Ok(active)
}

fn kscreen_geometry() -> Result<(u32, u32), String> {
    if !which_cached("kscreen-doctor") {
        return Err("kscreen-doctor not installed".into());
    }
    let output = run_command("kscreen-doctor", &["-o".to_string()], None, Duration::from_secs(5))?;
    if !output.success {
        return Err(cmd_failure("kscreen-doctor", &output));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("Geometry:") else {
            continue;
        };
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        if let Some(size) = tokens.get(1) {
            if let Some((w, h)) = size.split_once('x') {
                if let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) {
                    if w > 0 && h > 0 {
                        return Ok((w, h));
                    }
                }
            }
        }
    }
    Err("kscreen-doctor: could not parse Geometry".into())
}

// ---------------------------------------------------------------------------
// Python ctypes X11 XTest fallback
// ---------------------------------------------------------------------------

/// A self-contained X11 XTest driver using python3 ctypes. It only needs
/// libX11 + libXtst (present on virtually every X11/XWayland desktop).
const XTEST_PY: &str = r#"
import ctypes, sys, time

try:
    x11 = ctypes.CDLL("libX11.so.6")
    xtst = ctypes.CDLL("libXtst.so.6")
except OSError as exc:
    sys.stderr.write("missing libX11/libXtst: %s" % exc)
    sys.exit(2)

x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_uint
x11.XKeycodeToKeysym.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int]
x11.XKeycodeToKeysym.restype = ctypes.c_ulong
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XDefaultScreen.restype = ctypes.c_int
x11.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XDisplayWidth.restype = ctypes.c_int
x11.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XDisplayHeight.restype = ctypes.c_int
x11.XQueryPointer.argtypes = [
    ctypes.c_void_p, ctypes.c_ulong,
    ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
    ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
    ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
    ctypes.POINTER(ctypes.c_uint),
]
x11.XQueryPointer.restype = ctypes.c_int
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

dpy = x11.XOpenDisplay(None)
if not dpy:
    sys.stderr.write("cannot open X display (is DISPLAY set?)")
    sys.exit(2)

def fail(msg, code=1):
    sys.stderr.write(msg)
    sys.exit(code)

def sync():
    x11.XFlush(dpy)

def motion(x, y):
    xtst.XTestFakeMotionEvent(dpy, -1, int(x), int(y), 0)

def button(btn, down):
    xtst.XTestFakeButtonEvent(dpy, int(btn), 1 if down else 0, 0)

def key_event(code, down):
    xtst.XTestFakeKeyEvent(dpy, int(code), 1 if down else 0, 0)

ALIASES = {
    "ctrl": 0xffe3, "control": 0xffe3, "control_l": 0xffe3, "leftcontrol": 0xffe3,
    "shift": 0xffe1, "shift_l": 0xffe1,
    "alt": 0xffe9, "alt_l": 0xffe9, "option": 0xffe9,
    "super": 0xffeb, "super_l": 0xffeb, "meta": 0xffeb, "win": 0xffeb,
    "cmd": 0xffeb, "command": 0xffeb, "logo": 0xffeb,
    "enter": 0xff0d, "return": 0xff0d, "ret": 0xff0d,
    "esc": 0xff1b, "escape": 0xff1b,
    "tab": 0xff09,
    "backspace": 0xff08, "back_space": 0xff08, "bksp": 0xff08,
    "delete": 0xffff, "del": 0xffff,
    "home": 0xff50, "end": 0xff57,
    "page_up": 0xff55, "pageup": 0xff55, "prior": 0xff55, "pgup": 0xff55,
    "page_down": 0xff56, "pagedown": 0xff56, "next": 0xff56, "pgdn": 0xff56,
    "up": 0xff52, "down": 0xff54, "left": 0xff51, "right": 0xff53,
    "space": 0x20, "spacebar": 0x20,
    "insert": 0xff63, "ins": 0xff63, "print": 0xff61, "prtsc": 0xff61,
    "menu": 0xff67, "capslock": 0xffe5, "caps_lock": 0xffe5, "numlock": 0xff7f,
}
for _i in range(1, 25):
    ALIASES["f%d" % _i] = 0xffbe + (_i - 1)

def keysym_for(name):
    n = name.strip()
    if not n:
        return 0
    low = n.lower()
    if low in ALIASES:
        return ALIASES[low]
    if len(n) == 1:
        return ord(n)
    ks = x11.XStringToKeysym(n.encode("utf-8"))
    if ks == 0:
        ks = x11.XStringToKeysym(n.lower().encode("utf-8"))
    return ks

SHIFT_CODE = x11.XKeysymToKeycode(dpy, 0xffe1)

def code_for_sym(sym):
    code = x11.XKeysymToKeycode(dpy, sym)
    if not code:
        return (0, False)
    unshifted = x11.XKeycodeToKeysym(dpy, code, 0)
    if unshifted == sym:
        return (code, False)
    shifted = x11.XKeycodeToKeysym(dpy, code, 1)
    if shifted == sym:
        return (code, True)
    return (code, False)

def split_chords(s):
    chords = []
    for part in s.split():
        tokens = [t.strip() for t in part.split("+") if t.strip()]
        if tokens:
            chords.append(tokens)
    return chords

def press_chord(tokens):
    shift_explicit = any(keysym_for(t) == 0xffe1 for t in tokens)
    events = []
    for token in tokens:
        sym = keysym_for(token)
        if sym == 0:
            fail("unknown key name: %s" % token)
        code, need_shift = code_for_sym(sym)
        if code == 0:
            fail("no keycode for: %s" % token)
        if need_shift and not shift_explicit:
            events.append(SHIFT_CODE)
        events.append(code)
    for code in events:
        key_event(code, True)
    sync()
    for code in reversed(events):
        key_event(code, False)
    sync()

def button_number(value):
    v = str(value).strip().lower()
    if v in ("left", "l", "1"):
        return 1
    if v in ("middle", "m", "2", "center"):
        return 2
    if v in ("right", "r", "3"):
        return 3
    try:
        return int(v)
    except ValueError:
        return 1

def parse_mods(text):
    out = []
    for part in text.replace("+", ",").split(","):
        part = part.strip()
        if not part:
            continue
        sym = keysym_for(part)
        if sym == 0:
            fail("unknown modifier: %s" % part)
        code = x11.XKeysymToKeycode(dpy, sym)
        if code:
            out.append(code)
    return out

def do_type(delay_ms, data):
    syms = []
    for ch in data:
        if ch == chr(13):
            continue
        if ch == chr(10):
            sym = 0xff0d
        elif ch == chr(9):
            sym = 0xff09
        else:
            o = ord(ch)
            if (0x20 <= o <= 0x7e) or (0xa0 <= o <= 0xff):
                sym = o
            else:
                sym = x11.XStringToKeysym(ch.encode("utf-8"))
                if sym == 0:
                    fail("cannot map character U+%04X to an X keysym" % o, 3)
        code, need_shift = code_for_sym(sym)
        if code == 0:
            fail("no keycode for character U+%04X" % ord(ch), 3)
        syms.append((code, need_shift))
    delay = max(0.0, float(delay_ms)) / 1000.0
    for code, need_shift in syms:
        if need_shift and SHIFT_CODE:
            key_event(SHIFT_CODE, True)
        key_event(code, True)
        key_event(code, False)
        if need_shift and SHIFT_CODE:
            key_event(SHIFT_CODE, False)
        sync()
        if delay > 0:
            time.sleep(delay)

op = sys.argv[1] if len(sys.argv) > 1 else ""
a = sys.argv[2:]

if op == "move":
    motion(int(a[0]), int(a[1]))
    sync()
elif op == "move_rel":
    dx, dy = int(a[0]), int(a[1])
    root = x11.XDefaultRootWindow(dpy)
    rr = ctypes.c_ulong(); cr = ctypes.c_ulong()
    rx = ctypes.c_int(); ry = ctypes.c_int()
    wx = ctypes.c_int(); wy = ctypes.c_int(); mask = ctypes.c_uint()
    if not x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr),
                             ctypes.byref(rx), ctypes.byref(ry),
                             ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask)):
        fail("XQueryPointer failed")
    motion(rx.value + dx, ry.value + dy)
    sync()
elif op == "click":
    x, y = int(a[0]), int(a[1])
    btn = button_number(a[2])
    count = max(1, min(3, int(a[3])))
    mods = parse_mods(a[4] if len(a) > 4 else "")
    for code in mods:
        key_event(code, True)
    motion(x, y)
    sync()
    for i in range(count):
        button(btn, True)
        button(btn, False)
        sync()
        if i + 1 < count:
            time.sleep(0.02)
    for code in reversed(mods):
        key_event(code, False)
    sync()
elif op == "drag":
    x1, y1, x2, y2 = int(a[0]), int(a[1]), int(a[2]), int(a[3])
    btn = button_number(a[4])
    steps = max(1, int(a[5]))
    duration_ms = max(0, int(a[6]))
    motion(x1, y1)
    sync()
    button(btn, True)
    sync()
    per_step = (duration_ms / 1000.0) / steps
    for i in range(1, steps + 1):
        t = i / float(steps)
        motion(round(x1 + (x2 - x1) * t), round(y1 + (y2 - y1) * t))
        sync()
        if per_step > 0:
            time.sleep(per_step)
    button(btn, False)
    sync()
elif op == "path":
    btn = button_number(a[0])
    steps = max(1, int(a[1]))
    duration_ms = max(0, int(a[2]))
    coords = [int(v) for v in a[3:]]
    pts = [(coords[i], coords[i + 1]) for i in range(0, len(coords) - 1, 2)]
    if len(pts) < 2:
        fail("path needs at least two points")
    segments = len(pts) - 1
    per_step = (duration_ms / 1000.0) / segments / steps
    motion(pts[0][0], pts[0][1])
    sync()
    button(btn, True)
    sync()
    for idx in range(segments):
        x1, y1 = pts[idx]
        x2, y2 = pts[idx + 1]
        for i in range(1, steps + 1):
            t = i / float(steps)
            motion(round(x1 + (x2 - x1) * t), round(y1 + (y2 - y1) * t))
            sync()
            if per_step > 0:
                time.sleep(per_step)
    button(btn, False)
    sync()
elif op == "scroll":
    if len(a) > 1 and a[0] != "-" and a[1] != "-":
        motion(int(a[0]), int(a[1]))
        sync()
    vertical = int(a[2]) if len(a) > 2 else 0
    horizontal = int(a[3]) if len(a) > 3 else 0
    vbtn = 4 if vertical > 0 else 5
    for _ in range(abs(vertical)):
        button(vbtn, True); button(vbtn, False)
    hbtn = 7 if horizontal > 0 else 6
    for _ in range(abs(horizontal)):
        button(hbtn, True); button(hbtn, False)
    sync()
elif op == "type":
    delay_ms = float(a[0]) if a else 0.0
    data = sys.stdin.buffer.read().decode("utf-8", "replace")
    do_type(delay_ms, data)
elif op == "key":
    chords = split_chords(a[0] if a else "")
    if not chords:
        fail("empty keys")
    for chord in chords:
        press_chord(chord)
elif op == "key_down":
    tokens = [t for chord in split_chords(a[0] if a else "") for t in chord]
    if not tokens:
        fail("empty keys")
    for token in tokens:
        sym = keysym_for(token)
        if sym == 0:
            fail("unknown key name: %s" % token)
        code, need_shift = code_for_sym(sym)
        if code == 0:
            fail("no keycode for: %s" % token)
        if need_shift and SHIFT_CODE:
            key_event(SHIFT_CODE, True)
        key_event(code, True)
    sync()
elif op == "key_up":
    tokens = [t for chord in split_chords(a[0] if a else "") for t in chord]
    if not tokens:
        fail("empty keys")
    for token in reversed(tokens):
        sym = keysym_for(token)
        if sym == 0:
            fail("unknown key name: %s" % token)
        code, need_shift = code_for_sym(sym)
        if code == 0:
            fail("no keycode for: %s" % token)
        key_event(code, False)
        if need_shift and SHIFT_CODE:
            key_event(SHIFT_CODE, False)
    sync()
elif op == "cursor":
    root = x11.XDefaultRootWindow(dpy)
    rr = ctypes.c_ulong(); cr = ctypes.c_ulong()
    rx = ctypes.c_int(); ry = ctypes.c_int()
    wx = ctypes.c_int(); wy = ctypes.c_int(); mask = ctypes.c_uint()
    if not x11.XQueryPointer(dpy, root, ctypes.byref(rr), ctypes.byref(cr),
                             ctypes.byref(rx), ctypes.byref(ry),
                             ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask)):
        fail("XQueryPointer failed")
    print("%d %d" % (rx.value, ry.value))
elif op == "screen_size":
    scr = x11.XDefaultScreen(dpy)
    print("%d %d" % (x11.XDisplayWidth(dpy, scr), x11.XDisplayHeight(dpy, scr)))
else:
    fail("unknown operation: %s" % op)
"#;

fn try_xdotool(args: &[String], timeout: Duration) -> Result<String, String> {
    if !which_cached("xdotool") {
        return Err("xdotool not installed".into());
    }
    let output = run_command("xdotool", args, None, timeout)?;
    if output.success {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(cmd_failure("xdotool", &output))
    }
}

fn try_xtest(
    op: &str,
    args: &[String],
    stdin_data: Option<&[u8]>,
    timeout: Duration,
) -> Result<String, String> {
    if !which_cached("python3") {
        return Err("python3 not installed".into());
    }
    let mut full = Vec::with_capacity(args.len() + 3);
    full.push("-c".to_string());
    full.push(XTEST_PY.to_string());
    full.push(op.to_string());
    full.extend(args.iter().cloned());
    let output = run_command("python3", &full, stdin_data, timeout)?;
    if output.success {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let detail = output_detail(&output);
        Err(format!("XTest(python3): {detail}"))
    }
}

fn try_xte(commands: &[String], timeout: Duration) -> Result<(), String> {
    if !which_cached("xte") {
        return Err("xte not installed".into());
    }
    if commands.is_empty() {
        return Err("xte: empty command list".into());
    }
    let output = run_command("xte", commands, None, timeout)?;
    if output.success {
        Ok(())
    } else {
        Err(cmd_failure("xte", &output))
    }
}

fn try_ydotool(
    args: &[String],
    stdin_data: Option<&[u8]>,
    timeout: Duration,
) -> Result<String, String> {
    if !which_cached("ydotool") {
        return Err("ydotool not installed".into());
    }
    let output = run_command("ydotool", args, stdin_data, timeout)?;
    if output.success {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(cmd_failure("ydotool", &output))
    }
}

fn try_wtype(args: &[String], timeout: Duration) -> Result<(), String> {
    if !which_cached("wtype") {
        return Err("wtype not installed".into());
    }
    let output = run_command("wtype", args, None, timeout)?;
    if output.success {
        Ok(())
    } else {
        Err(cmd_failure("wtype", &output))
    }
}

fn typing_timeout(delay_ms: u32, text: &str) -> Duration {
    let ms = 10_000u64
        + (delay_ms as u64)
            .saturating_mul(text.chars().count() as u64)
            .min(60_000);
    Duration::from_millis(ms)
}

fn button_number(button: &str) -> &'static str {
    match button {
        "right" => "3",
        "middle" => "2",
        _ => "1",
    }
}

fn ydotool_button(button: &str) -> &'static str {
    match button {
        "right" => "0xC1",
        "middle" => "0xC2",
        _ => "0xC0",
    }
}

fn xte_key_commands(keys: &str) -> Vec<String> {
    let mut commands = Vec::new();
    for chord in keys.split_whitespace() {
        let tokens: Vec<&str> = chord.split('+').filter(|t| !t.is_empty()).collect();
        if tokens.is_empty() {
            continue;
        }
        if tokens.len() == 1 {
            commands.push(format!("key {}", tokens[0]));
            continue;
        }
        for token in &tokens[..tokens.len() - 1] {
            commands.push(format!("keydown {token}"));
        }
        commands.push(format!("key {}", tokens[tokens.len() - 1]));
        for token in tokens[..tokens.len() - 1].iter().rev() {
            commands.push(format!("keyup {token}"));
        }
    }
    commands
}

fn wtype_modifier(token: &str) -> Option<&'static str> {
    match token {
        "Control_L" | "Control_R" => Some("ctrl"),
        "Shift_L" | "Shift_R" => Some("shift"),
        "Alt_L" | "Alt_R" => Some("alt"),
        "Super_L" | "Super_R" => Some("logo"),
        _ => None,
    }
}

fn wtype_key_args(keys: &str) -> Vec<String> {
    let mut args = Vec::new();
    for chord in keys.split_whitespace() {
        let tokens: Vec<&str> = chord.split('+').filter(|t| !t.is_empty()).collect();
        if tokens.is_empty() {
            continue;
        }
        let mut mods = Vec::new();
        for token in &tokens {
            if let Some(modifier) = wtype_modifier(token) {
                mods.push(modifier);
                args.push("-M".into());
                args.push(modifier.into());
            } else {
                args.push("-k".into());
                args.push((*token).to_string());
            }
        }
        for modifier in mods.iter().rev() {
            args.push("-m".into());
            args.push((*modifier).to_string());
        }
    }
    args
}

fn parse_xdotool_location(text: &str) -> Option<(i32, i32)> {
    let mut x = None;
    let mut y = None;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("X=") {
            x = value.trim().parse::<i32>().ok();
        } else if let Some(value) = line.strip_prefix("Y=") {
            y = value.trim().parse::<i32>().ok();
        }
    }
    x.zip(y)
}

fn parse_two_i32(text: &str) -> Option<(i32, i32)> {
    let mut parts = text.split_whitespace();
    let a = parts.next()?.parse::<i32>().ok()?;
    let b = parts.next()?.parse::<i32>().ok()?;
    Some((a, b))
}

// ---------------------------------------------------------------------------
// Screenshot support
// ---------------------------------------------------------------------------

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
        .map(|duration| duration.as_nanos())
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

fn build_attempts(path: &PathBuf) -> Vec<CaptureAttempt> {
    let p = path.to_string_lossy().to_string();
    let wayland = wayland_display();
    let mut attempts = Vec::new();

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
    ] {
        attempts.push(CaptureAttempt {
            label,
            program,
            args,
            target: CaptureTarget::File,
        });
    }

    let magick = if which_cached("magick") && !which_cached("convert") {
        "magick"
    } else {
        "convert"
    };
    attempts.push(CaptureAttempt {
        label: "xwd",
        program: "sh",
        args: vec![
            "-c".to_string(),
            format!("xwd -root -silent | {magick} xwd:- png:-"),
        ],
        target: CaptureTarget::Stdout,
    });
    attempts
}

fn run_capture_attempt(attempt: &CaptureAttempt, path: &PathBuf) -> Result<Vec<u8>, String> {
    let available = if attempt.label == "xwd" {
        which_cached("xwd") && (which_cached("convert") || which_cached("magick"))
    } else {
        which_cached(attempt.program)
    };
    if !available {
        return Err(format!("{}: {} not installed", attempt.label, attempt.program));
    }
    if matches!(attempt.target, CaptureTarget::File) {
        let _ = std::fs::remove_file(path);
    }
    let output = run_command(
        attempt.program,
        &attempt.args,
        None,
        Duration::from_secs(25),
    )
    .map_err(|e| format!("{}: {e}", attempt.label))?;
    if !output.success {
        return Err(format!("{}: {}", attempt.label, output_detail(&output)));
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
            let _ = std::fs::remove_file(path);
            if bytes.is_empty() {
                return Err(format!("{}: produced an empty file", attempt.label));
            }
            bytes
        }
    };
    verify_png(&bytes).map_err(|e| format!("{}: {e}", attempt.label))?;
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Linux/X11 command backend
// ---------------------------------------------------------------------------

/// Linux computer-use backend: multi-backend screenshots plus fallback input
/// injection (xdotool -> python3 XTest -> xte -> ydotool/wtype).
pub struct X11CommandBackend;

/// Integer upscale factor for a region crop: enlarge small crops so icons and
/// status-bar text are legible to a vision model, without letting the JPEG grow
/// beyond what fits comfortably in context.
fn region_upscale_factor(width: u32, height: u32) -> u32 {
    let max_dim = width.max(height).max(1);
    let min_dim = width.min(height).max(1);
    let mut scale = 1u32;
    while scale < 4
        && (max_dim.saturating_mul(scale) < 900 || min_dim.saturating_mul(scale) < 120)
    {
        scale += 1;
    }
    while scale > 1 && max_dim.saturating_mul(scale) > 2000 {
        scale -= 1;
    }
    scale
}

/// Normalize, crop, upscale and compress a raw PNG capture into a Screenshot.
/// Shared by the Linux and Windows backends.
fn process_screenshot(
    bytes: Vec<u8>,
    region: Option<Region>,
    screen: Option<(u32, u32)>,
) -> Screenshot {
    let parsed_dims = parse_png_dimensions(&bytes);
    let mut out_bytes = bytes;
    let mut mime = "image/png".to_string();
    let mut out_dims = parsed_dims;
    let mut shot_scale: Option<f64> = None;
    let mut image_dims: Option<(u32, u32)> = None;
    if let Some((width, height)) = parsed_dims {
        if let Ok(decoded) =
            image::load_from_memory_with_format(&out_bytes, image::ImageFormat::Png)
        {
            // Normalize HiDPI captures (e.g. 3200x2000 on a 2000x1250 logical
            // screen) to the logical screen coordinate space so clicks map 1:1
            // and payloads stay small.
            let (mut image, coord_scale) = match screen {
                Some((sw, sh)) if width > sw && height > sh => (
                    decoded.resize_exact(sw, sh, image::imageops::FilterType::CatmullRom),
                    (1.0, 1.0),
                ),
                Some((sw, sh)) => (
                    decoded,
                    (
                        sw as f64 / width.max(1) as f64,
                        sh as f64 / height.max(1) as f64,
                    ),
                ),
                None => (decoded, (1.0, 1.0)),
            };
            if let Some(region) = region {
                let full_w = image.width();
                let full_h = image.height();
                let x = region.x.max(0).min(full_w as i32) as u32;
                let y = region.y.max(0).min(full_h as i32) as u32;
                let w = region.width.min(full_w.saturating_sub(x)).max(1);
                let h = region.height.min(full_h.saturating_sub(y)).max(1);
                image = image.crop_imm(x, y, w, h);
                out_dims = Some((w, h));
                // Tiny crops (tool palettes, status bars, dialog buttons) are
                // hard for a vision model to read. Upscale them so icons/text
                // are legible; the logical crop size stays in width/height and
                // `scale` tells the model how to map pixels back.
                let factor = region_upscale_factor(w, h);
                if factor > 1 {
                    image = image.resize_exact(
                        w * factor,
                        h * factor,
                        image::imageops::FilterType::Lanczos3,
                    );
                    shot_scale = Some(factor as f64);
                }
            } else {
                // Full capture: width/height are the logical screen coordinates
                // clicks are expressed in.
                out_dims = Some((image.width(), image.height()));
            }
            set_coord_scale(coord_scale.0, coord_scale.1);
            let need_compress = region.is_some()
                || out_bytes.len() > PNG_COMPRESS_THRESHOLD_BYTES
                || screen.is_some();
            if need_compress {
                let mut cursor = std::io::Cursor::new(Vec::new());
                let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
                    &mut cursor,
                    SCREENSHOT_JPEG_QUALITY,
                );
                if encoder.encode_image(&image).is_ok() {
                    let jpeg = cursor.into_inner();
                    if !jpeg.is_empty() {
                        out_bytes = jpeg;
                        mime = "image/jpeg".into();
                    }
                }
            }
            image_dims = Some((image.width(), image.height()));
        }
    }
    Screenshot {
        mime_type: mime,
        data_base64: base64::engine::general_purpose::STANDARD.encode(out_bytes),
        width: out_dims.map(|(w, _)| w),
        height: out_dims.map(|(_, h)| h),
        scale: shot_scale,
        image_width: image_dims.map(|(w, _)| w),
        image_height: image_dims.map(|(_, h)| h),
    }
}

impl X11CommandBackend {
    fn capture(&self, region: Option<Region>) -> Result<Screenshot, String> {
        let path = unique_shot_path();
        let attempts = build_attempts(&path);
        let mut errors = Vec::new();
        for attempt in &attempts {
            match run_capture_attempt(attempt, &path) {
                Ok(bytes) => {
                    let _ = std::fs::remove_file(&path);
                    let screen = self.screen_size().ok().filter(|(w, h)| *w > 0 && *h > 0);
                    return Ok(process_screenshot(bytes, region, screen));
                }
                Err(error) => {
                    let _ = std::fs::remove_file(&path);
                    errors.push(error);
                }
            }
        }
        let _ = std::fs::remove_file(&path);
        if attempts.is_empty() {
            return Err("screenshot failed: no screenshot backend candidates".into());
        }
        Err(format!(
            "screenshot failed (tried {} backends): {}",
            attempts.len(),
            errors.join("; ")
        ))
    }
}

impl ComputerUseBackend for X11CommandBackend {
    fn screenshot(&self) -> Result<Screenshot, String> {
        self.capture(None)
    }

    fn screenshot_region(&self, region: Option<Region>) -> Result<Screenshot, String> {
        self.capture(region)
    }

    fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
        self.click_ext(x, y, button, 1, &[])
    }

    fn click_ext(
        &self,
        x: i32,
        y: i32,
        button: &str,
        count: u32,
        modifiers: &[String],
    ) -> Result<(), String> {
        let (x, y) = to_input_point(x, y);
        let button = normalize_button(button)?;
        let count = count.clamp(1, 3);
        let modifiers = canonical_modifiers(modifiers);
        let btn = button_number(&button);
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!(
                "click {} {} {} {} {}",
                x,
                y,
                btn,
                count,
                modifiers.join(",")
            );
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
            if modifiers.is_empty() {
                let move_args = vec![
                    "mousemove".into(),
                    "--absolute".into(),
                    x.to_string(),
                    y.to_string(),
                ];
                if try_ydotool(&move_args, None, timeout).is_ok() {
                    let mut clicked = true;
                    for _ in 0..count {
                        let click_args = vec![
                            "click".into(),
                            ydotool_button(&button).to_string(),
                        ];
                        if try_ydotool(&click_args, None, timeout).is_err() {
                            clicked = false;
                            break;
                        }
                    }
                    if clicked {
                        return Ok(());
                    }
                }
            }
        }

        let mut xdotool_args: Vec<String> = vec![
            "mousemove".into(),
            "--sync".into(),
            x.to_string(),
            y.to_string(),
        ];
        for modifier in &modifiers {
            xdotool_args.push("keydown".into());
            xdotool_args.push(modifier.clone());
        }
        for _ in 0..count {
            xdotool_args.push("click".into());
            xdotool_args.push(btn.to_string());
        }
        for modifier in modifiers.iter().rev() {
            xdotool_args.push("keyup".into());
            xdotool_args.push(modifier.clone());
        }
        if record(try_xdotool(&xdotool_args, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let xtest_args = vec![
            x.to_string(),
            y.to_string(),
            btn.to_string(),
            count.to_string(),
            modifiers.join(","),
        ];
        if record(try_xtest("click", &xtest_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let mut xte_commands = Vec::new();
        for modifier in &modifiers {
            xte_commands.push(format!("keydown {modifier}"));
        }
        xte_commands.push(format!("mousemove {x} {y}"));
        for _ in 0..count {
            xte_commands.push(format!("mouseclick {btn}"));
        }
        for modifier in modifiers.iter().rev() {
            xte_commands.push(format!("keyup {modifier}"));
        }
        if record(try_xte(&xte_commands, timeout), &mut errors).is_some() {
            return Ok(());
        }

        if modifiers.is_empty() {
            let move_args = vec![
                "mousemove".into(),
                "--absolute".into(),
                x.to_string(),
                y.to_string(),
            ];
            if try_ydotool(&move_args, None, timeout).is_ok() {
                let mut clicked = true;
                for _ in 0..count {
                    let click_args = vec![
                        "click".into(),
                        ydotool_button(&button).to_string(),
                    ];
                    if try_ydotool(&click_args, None, timeout).is_err() {
                        clicked = false;
                        break;
                    }
                }
                if clicked {
                    return Ok(());
                }
            }
        }

        Err(input_failure("click", &errors))
    }

    fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        let (x, y) = to_input_point(x, y);
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();
        let xs = x.to_string();
        let ys = y.to_string();

        if wayland_display() {
            if record(uinput_call(&format!("move {x} {y}")), &mut errors).is_some() {
                return Ok(());
            }
            let ydotool_args = vec![
                "mousemove".into(),
                "--absolute".into(),
                xs.clone(),
                ys.clone(),
            ];
            if record(try_ydotool(&ydotool_args, None, timeout), &mut errors).is_some() {
                return Ok(());
            }
        }

        let args = vec!["mousemove".into(), "--sync".into(), xs.clone(), ys.clone()];
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(try_xtest("move", &[xs.clone(), ys.clone()], None, timeout), &mut errors)
            .is_some()
        {
            return Ok(());
        }
        if record(try_xte(&[format!("mousemove {x} {y}")], timeout), &mut errors).is_some() {
            return Ok(());
        }
        let ydotool_args = vec![
            "mousemove".into(),
            "--absolute".into(),
            xs,
            ys,
        ];
        if record(try_ydotool(&ydotool_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }
        Err(input_failure("move", &errors))
    }

    fn move_relative(&self, dx: i32, dy: i32) -> Result<(), String> {
        let (sx, sy) = coord_scale();
        let dx = (dx as f64 * sx).round() as i32;
        let dy = (dy as f64 * sy).round() as i32;
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            if record(uinput_call(&format!("move_rel {dx} {dy}")), &mut errors).is_some() {
                return Ok(());
            }
        }

        let args = vec![
            "mousemove_relative".into(),
            "--sync".into(),
            dx.to_string(),
            dy.to_string(),
        ];
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(
            try_xtest("move_rel", &[dx.to_string(), dy.to_string()], None, timeout),
            &mut errors,
        )
        .is_some()
        {
            return Ok(());
        }
        if record(
            try_xte(&[format!("mousemove_relative {dx} {dy}")], timeout),
            &mut errors,
        )
        .is_some()
        {
            return Ok(());
        }
        Err(input_failure("move_relative", &errors))
    }

    fn drag(
        &self,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        let (from_x, from_y) = to_input_point(from_x, from_y);
        let (to_x, to_y) = to_input_point(to_x, to_y);
        let button = normalize_button(button)?;
        let btn = button_number(&button);
        let steps = steps.clamp(1, 100);
        let duration_ms = duration_ms.min(5000);
        let timeout = Duration::from_millis(8000 + duration_ms as u64);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!(
                "drag {} {} {} {} {} {} {}",
                from_x, from_y, to_x, to_y, btn, steps, duration_ms
            );
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
        }

        let mut args = vec![
            "mousemove".into(),
            "--sync".into(),
            from_x.to_string(),
            from_y.to_string(),
            "mousedown".into(),
            btn.to_string(),
        ];
        let per_step_ms = duration_ms as f64 / steps as f64;
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            let x = from_x as f64 + (to_x as f64 - from_x as f64) * t;
            let y = from_y as f64 + (to_y as f64 - from_y as f64) * t;
            args.push("mousemove".into());
            args.push("--sync".into());
            args.push((x.round() as i32).to_string());
            args.push((y.round() as i32).to_string());
            if per_step_ms > 0.0 {
                args.push("sleep".into());
                args.push(format!("{:.4}", per_step_ms / 1000.0));
            }
        }
        args.push("mouseup".into());
        args.push(btn.to_string());
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let xtest_args = vec![
            from_x.to_string(),
            from_y.to_string(),
            to_x.to_string(),
            to_y.to_string(),
            btn.to_string(),
            steps.to_string(),
            duration_ms.to_string(),
        ];
        if record(try_xtest("drag", &xtest_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let mut commands = vec![
            format!("mousemove {from_x} {from_y}"),
            format!("mousedown {btn}"),
        ];
        let per_step_s = (duration_ms as f64 / 1000.0) / steps as f64;
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            let x = from_x as f64 + (to_x as f64 - from_x as f64) * t;
            let y = from_y as f64 + (to_y as f64 - from_y as f64) * t;
            commands.push(format!("mousemove {} {}", x.round() as i32, y.round() as i32));
            if per_step_s > 0.0 {
                commands.push(format!("sleep {per_step_s:.4}"));
            }
        }
        commands.push(format!("mouseup {btn}"));
        if record(try_xte(&commands, timeout), &mut errors).is_some() {
            return Ok(());
        }

        Err(input_failure("drag", &errors))
    }

    fn drag_path(
        &self,
        points: &[(i32, i32)],
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        if points.len() < 2 {
            return Err("path requires at least two points".into());
        }
        let points: Vec<(i32, i32)> = points
            .iter()
            .map(|&(x, y)| to_input_point(x, y))
            .collect();
        let button = normalize_button(button)?;
        let btn = button_number(&button);
        let segments = (points.len() - 1) as u32;
        // Keep the total number of injected move events bounded even for long
        // paths, while still giving each segment a smooth interpolation.
        let steps = steps.clamp(1, 100).min((2000 / segments.max(1)).max(1));
        let duration_ms = duration_ms.min(5000);
        let timeout =
            Duration::from_millis(8000 + duration_ms as u64 + segments as u64 * 200);
        let mut errors = Vec::new();

        if wayland_display() {
            let mut command = format!("path {} {} {}", btn, steps, duration_ms);
            for (x, y) in &points {
                command.push_str(&format!(" {x} {y}"));
            }
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
        }

        let per_step_ms = (duration_ms as f64 / segments.max(1) as f64) / steps as f64;
        let mut args: Vec<String> = vec![
            "mousemove".into(),
            "--sync".into(),
            points[0].0.to_string(),
            points[0].1.to_string(),
            "mousedown".into(),
            btn.to_string(),
        ];
        for pair in points.windows(2) {
            let (from_x, from_y) = pair[0];
            let (to_x, to_y) = pair[1];
            for i in 1..=steps {
                let t = i as f64 / steps as f64;
                let x = from_x as f64 + (to_x as f64 - from_x as f64) * t;
                let y = from_y as f64 + (to_y as f64 - from_y as f64) * t;
                args.push("mousemove".into());
                args.push("--sync".into());
                args.push((x.round() as i32).to_string());
                args.push((y.round() as i32).to_string());
                if per_step_ms > 0.0 {
                    args.push("sleep".into());
                    args.push(format!("{:.4}", per_step_ms / 1000.0));
                }
            }
        }
        args.push("mouseup".into());
        args.push(btn.to_string());
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let mut xtest_args = vec![
            btn.to_string(),
            steps.to_string(),
            duration_ms.to_string(),
        ];
        for (x, y) in &points {
            xtest_args.push(x.to_string());
            xtest_args.push(y.to_string());
        }
        if record(try_xtest("path", &xtest_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let per_step_s = (duration_ms as f64 / 1000.0) / segments.max(1) as f64 / steps as f64;
        let mut commands = vec![
            format!("mousemove {} {}", points[0].0, points[0].1),
            format!("mousedown {btn}"),
        ];
        for pair in points.windows(2) {
            let (from_x, from_y) = pair[0];
            let (to_x, to_y) = pair[1];
            for i in 1..=steps {
                let t = i as f64 / steps as f64;
                let x = from_x as f64 + (to_x as f64 - from_x as f64) * t;
                let y = from_y as f64 + (to_y as f64 - from_y as f64) * t;
                commands.push(format!("mousemove {} {}", x.round() as i32, y.round() as i32));
                if per_step_s > 0.0 {
                    commands.push(format!("sleep {per_step_s:.4}"));
                }
            }
        }
        commands.push(format!("mouseup {btn}"));
        if record(try_xte(&commands, timeout), &mut errors).is_some() {
            return Ok(());
        }

        Err(input_failure("path", &errors))
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        self.type_text_with_delay(text, 2)
    }

    fn type_text_with_delay(&self, text: &str, delay_ms: u32) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        let delay_ms = delay_ms.min(1000);
        let timeout = typing_timeout(delay_ms, text);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!("type {delay_ms} {}", base64_text(text));
            match uinput_call(&command) {
                Ok(_) => return Ok(()),
                Err(error) => {
                    let unmappable = error.contains("cannot map");
                    errors.push(error);
                    if unmappable && self.clipboard_set(text).is_ok() {
                        let paste_command = format!("key {}", base64_text("ctrl+v"));
                        if record(uinput_call(&paste_command), &mut errors).is_some() {
                            return Ok(());
                        }
                    }
                }
            }
            if record(try_wtype(&["--".into(), text.to_string()], timeout), &mut errors).is_some() {
                return Ok(());
            }
            let ydotool_args = vec![
                "type".into(),
                "--delay".into(),
                delay_ms.to_string(),
                "--".into(),
                text.to_string(),
            ];
            if record(try_ydotool(&ydotool_args, None, timeout), &mut errors).is_some() {
                return Ok(());
            }
        }

        let args = vec![
            "type".into(),
            "--delay".into(),
            delay_ms.to_string(),
            "--".into(),
            text.to_string(),
        ];
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(
            try_xtest("type", &[delay_ms.to_string()], Some(text.as_bytes()), timeout),
            &mut errors,
        )
        .is_some()
        {
            return Ok(());
        }

        let mut commands = Vec::new();
        for (index, line) in text.split('\n').enumerate() {
            if index > 0 {
                commands.push("key Return".into());
            }
            if !line.is_empty() {
                commands.push(format!("str {line}"));
            }
        }
        if commands.is_empty() {
            commands.push(format!("str {text}"));
        }
        if record(try_xte(&commands, timeout), &mut errors).is_some() {
            return Ok(());
        }
        let ydotool_args = vec![
            "type".into(),
            "--delay".into(),
            delay_ms.to_string(),
            "--".into(),
            text.to_string(),
        ];
        if record(try_ydotool(&ydotool_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(try_wtype(&["--".into(), text.to_string()], timeout), &mut errors).is_some() {
            return Ok(());
        }
        Err(input_failure("type", &errors))
    }

    fn key(&self, keys: &str) -> Result<(), String> {
        let keys = canonical_keys(keys)?;
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!("key {}", base64_text(&keys));
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
            let wtype_args = wtype_key_args(&keys);
            if !wtype_args.is_empty()
                && record(try_wtype(&wtype_args, timeout), &mut errors).is_some()
            {
                return Ok(());
            }
            if record(
                try_ydotool(&["key".into(), "--".into(), keys.clone()], None, timeout),
                &mut errors,
            )
            .is_some()
            {
                return Ok(());
            }
        }

        if record(
            try_xdotool(&["key".into(), "--".into(), keys.clone()], timeout),
            &mut errors,
        )
        .is_some()
        {
            return Ok(());
        }
        if record(try_xtest("key", &[keys.clone()], None, timeout), &mut errors).is_some() {
            return Ok(());
        }
        let xte_commands = xte_key_commands(&keys);
        if record(try_xte(&xte_commands, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(
            try_ydotool(&["key".into(), "--".into(), keys.clone()], None, timeout),
            &mut errors,
        )
        .is_some()
        {
            return Ok(());
        }
        let wtype_args = wtype_key_args(&keys);
        if !wtype_args.is_empty() && record(try_wtype(&wtype_args, timeout), &mut errors).is_some()
        {
            return Ok(());
        }
        Err(input_failure("key", &errors))
    }

    fn key_down(&self, keys: &str) -> Result<(), String> {
        let keys = canonical_keys(keys)?;
        let tokens = canonical_tokens(&keys);
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!("key_down {}", base64_text(&keys));
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
        }

        let mut args = Vec::new();
        for token in &tokens {
            args.push("keydown".into());
            args.push(token.clone());
        }
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(try_xtest("key_down", &[keys.clone()], None, timeout), &mut errors).is_some() {
            return Ok(());
        }
        let commands: Vec<String> = tokens.iter().map(|t| format!("keydown {t}")).collect();
        if record(try_xte(&commands, timeout), &mut errors).is_some() {
            return Ok(());
        }
        Err(input_failure("key_down", &errors))
    }

    fn key_up(&self, keys: &str) -> Result<(), String> {
        let keys = canonical_keys(keys)?;
        let tokens = canonical_tokens(&keys);
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            let command = format!("key_up {}", base64_text(&keys));
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
        }

        let mut args = Vec::new();
        for token in tokens.iter().rev() {
            args.push("keyup".into());
            args.push(token.clone());
        }
        if record(try_xdotool(&args, timeout), &mut errors).is_some() {
            return Ok(());
        }
        if record(try_xtest("key_up", &[keys.clone()], None, timeout), &mut errors).is_some() {
            return Ok(());
        }
        let commands: Vec<String> = tokens
            .iter()
            .rev()
            .map(|t| format!("keyup {t}"))
            .collect();
        if record(try_xte(&commands, timeout), &mut errors).is_some() {
            return Ok(());
        }
        Err(input_failure("key_up", &errors))
    }

    fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String> {
        self.scroll_ext(Some(x), Some(y), amount, 0)
    }

    fn scroll_ext(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        vertical: i32,
        horizontal: i32,
    ) -> Result<(), String> {
        let vertical = vertical.clamp(-MAX_SCROLL, MAX_SCROLL);
        let horizontal = horizontal.clamp(-MAX_SCROLL, MAX_SCROLL);
        if vertical == 0 && horizontal == 0 {
            return Ok(());
        }
        let (x, y) = match (x, y) {
            (Some(x), Some(y)) => {
                let (px, py) = to_input_point(x, y);
                (Some(px), Some(py))
            }
            _ => (x, y),
        };
        let timeout = Duration::from_secs(8);
        let mut errors = Vec::new();

        if wayland_display() {
            let xs = x.map(|v| v.to_string()).unwrap_or_else(|| "-".into());
            let ys = y.map(|v| v.to_string()).unwrap_or_else(|| "-".into());
            let command = format!("scroll {xs} {ys} {vertical} {horizontal}");
            if record(uinput_call(&command), &mut errors).is_some() {
                return Ok(());
            }
        }

        let mut xdotool_args: Vec<String> = Vec::new();
        if let (Some(x), Some(y)) = (x, y) {
            xdotool_args.push("mousemove".into());
            xdotool_args.push("--sync".into());
            xdotool_args.push(x.to_string());
            xdotool_args.push(y.to_string());
        }
        let vbtn = if vertical > 0 { "4" } else { "5" };
        for _ in 0..vertical.abs() {
            xdotool_args.push("click".into());
            xdotool_args.push(vbtn.to_string());
        }
        let hbtn = if horizontal > 0 { "7" } else { "6" };
        for _ in 0..horizontal.abs() {
            xdotool_args.push("click".into());
            xdotool_args.push(hbtn.to_string());
        }
        if record(try_xdotool(&xdotool_args, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let xs = x.map(|v| v.to_string()).unwrap_or_else(|| "-".into());
        let ys = y.map(|v| v.to_string()).unwrap_or_else(|| "-".into());
        let xtest_args = vec![xs, ys, vertical.to_string(), horizontal.to_string()];
        if record(try_xtest("scroll", &xtest_args, None, timeout), &mut errors).is_some() {
            return Ok(());
        }

        let mut xte_commands = Vec::new();
        if let (Some(x), Some(y)) = (x, y) {
            xte_commands.push(format!("mousemove {x} {y}"));
        }
        for _ in 0..vertical.abs() {
            xte_commands.push(format!("mouseclick {vbtn}"));
        }
        for _ in 0..horizontal.abs() {
            xte_commands.push(format!("mouseclick {hbtn}"));
        }
        if record(try_xte(&xte_commands, timeout), &mut errors).is_some() {
            return Ok(());
        }
        Err(input_failure("scroll", &errors))
    }

    fn cursor_position(&self) -> Result<(i32, i32), String> {
        let timeout = Duration::from_secs(5);
        let mut errors = Vec::new();
        if wayland_display() {
            if let Some(out) = record(uinput_call("cursor"), &mut errors) {
                if let Some(pos) = parse_two_i32(&out) {
                    return Ok(to_model_point(pos.0, pos.1));
                }
                errors.push("uinput: could not parse cursor location".into());
            }
        }
        if let Some(out) = record(
            try_xdotool(
                &["getmouselocation".into(), "--shell".into()],
                timeout,
            ),
            &mut errors,
        ) {
            if let Some(pos) = parse_xdotool_location(&out) {
                return Ok(to_model_point(pos.0, pos.1));
            }
            errors.push("xdotool: could not parse cursor location".into());
        }
        if let Some(out) = record(try_xtest("cursor", &[], None, timeout), &mut errors) {
            if let Some(pos) = parse_two_i32(&out) {
                return Ok(to_model_point(pos.0, pos.1));
            }
            errors.push("XTest(python3): could not parse cursor location".into());
        }
        Err(input_failure("cursor_position", &errors))
    }

    fn screen_size(&self) -> Result<(u32, u32), String> {
        let timeout = Duration::from_secs(5);
        let mut errors = Vec::new();
        if let Some(out) = record(
            try_xdotool(&["getdisplaygeometry".into()], timeout),
            &mut errors,
        ) {
            if let Some((w, h)) = parse_two_i32(&out) {
                if w > 0 && h > 0 {
                    return Ok((w as u32, h as u32));
                }
            }
            errors.push("xdotool: could not parse display geometry".into());
        }
        if let Some(out) = record(try_xtest("screen_size", &[], None, timeout), &mut errors) {
            if let Some((w, h)) = parse_two_i32(&out) {
                if w > 0 && h > 0 {
                    return Ok((w as u32, h as u32));
                }
            }
            errors.push("XTest(python3): could not parse display geometry".into());
        }
        if let Some(out) = record(uinput_call("screen"), &mut errors) {
            if let Some((w, h)) = parse_two_i32(&out) {
                if w > 0 && h > 0 {
                    return Ok((w as u32, h as u32));
                }
            }
            errors.push("uinput: could not parse display geometry".into());
        }
        if let Some((w, h)) = record(kscreen_geometry(), &mut errors) {
            return Ok((w, h));
        }
        Err(input_failure("screen_size", &errors))
    }

    fn clipboard_set(&self, text: &str) -> Result<(), String> {
        let timeout = Duration::from_secs(5);
        let targets: [&str; 3] = if wayland_display() {
            ["wl-copy", "xclip", "xsel"]
        } else {
            ["xclip", "xsel", "wl-copy"]
        };
        let mut errors = Vec::new();
        for tool in targets {
            if !which_cached(tool) {
                continue;
            }
            let args: Vec<String> = match tool {
                "wl-copy" => Vec::new(),
                "xclip" => vec!["-selection".into(), "clipboard".into(), "-i".into()],
                _ => vec!["--clipboard".into(), "--input".into()],
            };
            match run_command_quiet(tool, &args, Some(text.as_bytes()), timeout) {
                Ok(output) if output.success => return Ok(()),
                Ok(output) => errors.push(cmd_failure(tool, &output)),
                Err(error) => errors.push(error),
            }
        }
        if errors.is_empty() {
            Err("no clipboard tool installed (install wl-clipboard or xclip/xsel)".into())
        } else {
            Err(format!("clipboard_set failed: {}", errors.join("; ")))
        }
    }

    fn clipboard_get(&self) -> Result<String, String> {
        let timeout = Duration::from_secs(5);
        let targets: [&str; 3] = if wayland_display() {
            ["wl-paste", "xclip", "xsel"]
        } else {
            ["xclip", "xsel", "wl-paste"]
        };
        let mut errors = Vec::new();
        for tool in targets {
            if !which_cached(tool) {
                continue;
            }
            let args: Vec<String> = match tool {
                "wl-paste" => vec!["--no-newline".into()],
                "xclip" => vec!["-selection".into(), "clipboard".into(), "-o".into()],
                _ => vec!["--clipboard".into(), "--output".into()],
            };
            match run_command(tool, &args, None, timeout) {
                Ok(output) if output.success => {
                    return Ok(String::from_utf8_lossy(&output.stdout).to_string());
                }
                Ok(output) => errors.push(cmd_failure(tool, &output)),
                Err(error) => errors.push(error),
            }
        }
        if errors.is_empty() {
            Err("no clipboard tool installed (install wl-clipboard or xclip/xsel)".into())
        } else {
            Err(format!("clipboard_get failed: {}", errors.join("; ")))
        }
    }

    fn paste(&self, text: Option<&str>) -> Result<(), String> {
        if let Some(text) = text {
            if self.clipboard_set(text).is_err() {
                // Best effort without clipboard tools: type the text directly.
                return self.type_text_with_delay(text, 2);
            }
        }
        self.key("ctrl+v")
    }

    fn launch(&self, command: &str) -> Result<u32, String> {
        let command = command.trim();
        if command.is_empty() {
            return Err("launch requires a non-empty 'command'".into());
        }
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(command)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("launch failed: {e}"))?;
        let pid = child.id();
        // Reap in the background so the detached app does not become a zombie.
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(pid)
    }

    fn list_windows(&self) -> Result<Vec<String>, String> {
        let timeout = Duration::from_secs(5);
        let mut errors = Vec::new();
        if wayland_display() {
            if let Some(payload) =
                record(try_kwin_helper("list", None, Duration::from_secs(8)), &mut errors)
            {
                match parse_kwin_window_list(&payload) {
                    Ok(windows) => return Ok(windows),
                    Err(error) => errors.push(error),
                }
            }
        }
        if which_cached("wmctrl") {
            let args = vec!["-l".to_string()];
            match run_command("wmctrl", &args, None, timeout) {
                Ok(output) if output.success => {
                    let windows = String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .map(str::to_string)
                        .collect();
                    return Ok(windows);
                }
                Ok(output) => errors.push(cmd_failure("wmctrl", &output)),
                Err(error) => errors.push(error),
            }
        }
        if which_cached("xdotool") {
            let args = vec![
                "search".into(),
                "--onlyvisible".into(),
                "--name".into(),
                ".".into(),
            ];
            match run_command("xdotool", &args, None, timeout) {
                Ok(output) if output.success => {
                    let ids: Vec<String> = String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .take(50)
                        .map(str::to_string)
                        .collect();
                    let mut windows = Vec::new();
                    for id in ids {
                        let name_args = vec!["getwindowname".to_string(), id.clone()];
                        let name = run_command("xdotool", &name_args, None, timeout)
                            .ok()
                            .filter(|out| out.success)
                            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
                            .unwrap_or_default();
                        if name.is_empty() {
                            windows.push(id);
                        } else {
                            windows.push(format!("{id} {name}"));
                        }
                    }
                    return Ok(windows);
                }
                Ok(output) => errors.push(cmd_failure("xdotool", &output)),
                Err(error) => errors.push(error),
            }
        }
        if errors.is_empty() {
            Err("window listing requires wmctrl or xdotool".into())
        } else {
            Err(format!("window listing failed: {}", errors.join("; ")))
        }
    }

    fn focus_window(&self, title: &str) -> Result<(), String> {
        let title = title.trim();
        if title.is_empty() {
            return Err("focus requires a non-empty window title".into());
        }
        let timeout = Duration::from_secs(5);
        let mut errors = Vec::new();
        if wayland_display() {
            if let Some(payload) =
                record(try_kwin_helper("focus", Some(title), Duration::from_secs(8)), &mut errors)
            {
                match serde_json::from_str::<Value>(&payload) {
                    Ok(value)
                        if value.get("kind").and_then(Value::as_str) == Some("focus") =>
                    {
                        if value.get("ok").and_then(Value::as_bool) == Some(true) {
                            return Ok(());
                        }
                        errors.push(format!("KWin: no window matched '{title}'"));
                    }
                    _ => errors.push("KWin focus helper returned unexpected payload".into()),
                }
            }
        }
        if which_cached("wmctrl") {
            let args = vec!["-a".to_string(), title.to_string()];
            match run_command("wmctrl", &args, None, timeout) {
                Ok(output) if output.success => return Ok(()),
                Ok(output) => errors.push(cmd_failure("wmctrl", &output)),
                Err(error) => errors.push(error),
            }
        }
        if which_cached("xdotool") {
            let search_args = vec![
                "search".into(),
                "--name".into(),
                title.to_string(),
            ];
            match run_command("xdotool", &search_args, None, timeout) {
                Ok(output) if output.success => {
                    let ids: Vec<String> = String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .map(str::to_string)
                        .collect();
                    if let Some(id) = ids.last() {
                        let activate_args = vec![
                            "windowactivate".into(),
                            "--sync".into(),
                            id.clone(),
                        ];
                        match run_command("xdotool", &activate_args, None, timeout) {
                            Ok(out) if out.success => return Ok(()),
                            Ok(out) => errors.push(cmd_failure("xdotool", &out)),
                            Err(error) => errors.push(error),
                        }
                    } else {
                        errors.push(format!("xdotool: no window matched '{title}'"));
                    }
                }
                Ok(output) => errors.push(cmd_failure("xdotool", &output)),
                Err(error) => errors.push(error),
            }
        }
        if errors.is_empty() {
            Err("window focus requires wmctrl or xdotool".into())
        } else {
            Err(format!("focus failed: {}", errors.join("; ")))
        }
    }
}

// ---------------------------------------------------------------------------
// Windows backend (PowerShell + Win32 via Add-Type)
// ---------------------------------------------------------------------------

/// Windows computer-use backend. Uses Windows PowerShell (present on every
/// supported Windows install) with a small C# helper compiled via Add-Type
/// for Win32 input, screen capture, window management and clipboard access.
pub struct WindowsCommandBackend;

const WINDOWS_HELPER_CS: &str = r##"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class AgentChatWin {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    static int OriginX() { return GetSystemMetrics(76); }
    static int OriginY() { return GetSystemMetrics(77); }

    public static void Init() { SetProcessDPIAware(); }
    public static void MoveTo(int x, int y) { SetCursorPos(x + OriginX(), y + OriginY()); }
    public static int[] Cursor() { POINT p; GetCursorPos(out p); return new int[] { p.X - OriginX(), p.Y - OriginY() }; }
    public static int[] Screen() { return new int[] { GetSystemMetrics(78), GetSystemMetrics(79) }; }

    static uint DownFlag(string b) { return b == "right" ? 0x0008u : (b == "middle" ? 0x0020u : 0x0002u); }
    static uint UpFlag(string b) { return b == "right" ? 0x0010u : (b == "middle" ? 0x0040u : 0x0004u); }

    public static void Click(int x, int y, string button, int count) {
        MoveTo(x, y);
        Thread.Sleep(15);
        for (int i = 0; i < count; i++) {
            mouse_event(DownFlag(button), 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(20);
            mouse_event(UpFlag(button), 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(35);
        }
    }
    public static void ClickMods(int x, int y, string button, int count, int[] mods) {
        if (mods != null) foreach (int m in mods) KeyDown(m);
        Click(x, y, button, count);
        if (mods != null) for (int i = mods.Length - 1; i >= 0; i--) KeyUp(mods[i]);
    }
    public static void MoveRelative(int dx, int dy) { int[] c = Cursor(); MoveTo(c[0] + dx, c[1] + dy); }
    public static void Drag(int fx, int fy, int tx, int ty, string button, int durationMs, int steps) {
        if (steps < 1) steps = 1;
        MoveTo(fx, fy);
        Thread.Sleep(15);
        mouse_event(DownFlag(button), 0, 0, 0, UIntPtr.Zero);
        int per = durationMs / steps;
        for (int i = 1; i <= steps; i++) {
            double t = (double)i / steps;
            MoveTo((int)Math.Round(fx + (tx - fx) * t), (int)Math.Round(fy + (ty - fy) * t));
            if (per > 0) Thread.Sleep(per);
        }
        mouse_event(UpFlag(button), 0, 0, 0, UIntPtr.Zero);
    }
    public static void DragPath(int[] pts, string button, int durationMs, int steps) {
        if (pts == null || pts.Length < 4) return;
        if (steps < 1) steps = 1;
        int segments = (pts.Length / 2) - 1;
        int per = durationMs / Math.Max(1, segments * steps);
        MoveTo(pts[0], pts[1]);
        Thread.Sleep(15);
        mouse_event(DownFlag(button), 0, 0, 0, UIntPtr.Zero);
        for (int s = 0; s < segments; s++) {
            int fx = pts[s * 2], fy = pts[s * 2 + 1];
            int tx = pts[s * 2 + 2], ty = pts[s * 2 + 3];
            for (int i = 1; i <= steps; i++) {
                double t = (double)i / steps;
                MoveTo((int)Math.Round(fx + (tx - fx) * t), (int)Math.Round(fy + (ty - fy) * t));
                if (per > 0) Thread.Sleep(per);
            }
        }
        mouse_event(UpFlag(button), 0, 0, 0, UIntPtr.Zero);
    }
    public static void Scroll(int x, int y, int vertical, int horizontal) {
        if (x >= 0 && y >= 0) MoveTo(x, y);
        for (int i = 0; i < Math.Abs(vertical); i++) {
            mouse_event(0x0800u, 0, 0, vertical > 0 ? 120u : unchecked((uint)-120), UIntPtr.Zero);
            Thread.Sleep(15);
        }
        for (int i = 0; i < Math.Abs(horizontal); i++) {
            mouse_event(0x01000u, 0, 0, horizontal > 0 ? 120u : unchecked((uint)-120), UIntPtr.Zero);
            Thread.Sleep(15);
        }
    }
    static uint ExtFlag(int vk) {
        switch (vk) {
            case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x27: case 0x28:
            case 0x2C: case 0x2D: case 0x2E: case 0x5C: case 0x5D: case 0x6F: case 0x90:
                return 0x0001u;
            default:
                return 0u;
        }
    }
    public static void KeyDown(int vk) {
        byte b = (byte)vk;
        keybd_event(b, (byte)MapVirtualKey(b, 0), ExtFlag(vk), UIntPtr.Zero);
    }
    public static void KeyUp(int vk) {
        byte b = (byte)vk;
        keybd_event(b, (byte)MapVirtualKey(b, 0), ExtFlag(vk) | 2u, UIntPtr.Zero);
    }
    public static void KeyChord(int[] vks) {
        if (vks == null) return;
        foreach (int vk in vks) KeyDown(vk);
        Thread.Sleep(20);
        for (int i = vks.Length - 1; i >= 0; i--) KeyUp(vks[i]);
    }
    public static void TypeText(string text, int delayMs) {
        if (text == null) return;
        foreach (char ch in text) {
            if (ch == '\r') continue;
            if (ch == '\n') KeyChord(new int[] { 0x0D });
            else if (ch == '\t') KeyChord(new int[] { 0x09 });
            else SendUnicode(ch);
            if (delayMs > 0) Thread.Sleep(delayMs);
        }
    }
    static void SendUnicode(char ch) {
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = 1;
        inputs[0].u.ki.wVk = 0;
        inputs[0].u.ki.wScan = (ushort)ch;
        inputs[0].u.ki.dwFlags = 0x0004;
        inputs[0].u.ki.time = 0;
        inputs[0].u.ki.dwExtraInfo = IntPtr.Zero;
        inputs[1] = inputs[0];
        inputs[1].u.ki.dwFlags = 0x0006;
        SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
    public static string[] Windows() {
        List<string> list = new List<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (title.Length > 0) list.Add(hWnd.ToInt64().ToString() + " " + title);
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
    public static bool Focus(string title) {
        IntPtr found = IntPtr.Zero;
        string needle = (title ?? "").ToLowerInvariant();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            if (sb.ToString().ToLowerInvariant().Contains(needle)) { found = hWnd; return false; }
            return true;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero) return false;
        if (IsIconic(found)) ShowWindow(found, 9);
        uint pid;
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint curThread = GetCurrentThreadId();
        AttachThreadInput(curThread, fgThread, true);
        BringWindowToTop(found);
        ShowWindow(found, 5);
        SetForegroundWindow(found);
        AttachThreadInput(curThread, fgThread, false);
        return true;
    }
}
"##;

fn windows_powershell(
    body: &str,
    payload: &Value,
    timeout: Duration,
) -> Result<CmdOutput, String> {
    let payload_b64 = base64::engine::general_purpose::STANDARD.encode(payload.to_string());
    let script = format!(
        "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\nAdd-Type -AssemblyName System.Windows.Forms\nAdd-Type -AssemblyName System.Drawing\nAdd-Type -TypeDefinition @'\n{helper}\n'@\n[AgentChatWin]::Init()\n$p = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{payload_b64}')) | ConvertFrom-Json)\n{body}\n",
        helper = WINDOWS_HELPER_CS,
        payload_b64 = payload_b64,
        body = body
    );
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let n = SHOT_COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "agentchat-ps-{}-{}-{n}.ps1",
        std::process::id(),
        nanos
    ));
    std::fs::write(&path, script.as_bytes())
        .map_err(|e| format!("write powershell script: {e}"))?;
    let args = vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-Sta".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-File".to_string(),
        path.to_string_lossy().to_string(),
    ];
    let program = std::env::var_os("SystemRoot")
        .map(|root| {
            PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .filter(|candidate| candidate.is_file())
        .map(|candidate| candidate.to_string_lossy().to_string())
        .unwrap_or_else(|| "powershell.exe".to_string());
    let result = run_command(&program, &args, None, timeout);
    let _ = std::fs::remove_file(&path);
    result
}

fn windows_vk(token: &str) -> Result<u8, String> {
    let mapped = match token {
        "Control_L" | "Control_R" | "Control" => Some(0x11),
        "Shift_L" | "Shift_R" | "Shift" => Some(0x10),
        "Alt_L" | "Alt_R" | "Alt" => Some(0x12),
        "Super_L" | "Super_R" | "Super" => Some(0x5B),
        "Return" | "Enter" => Some(0x0D),
        "Escape" | "Esc" => Some(0x1B),
        "Tab" => Some(0x09),
        "BackSpace" => Some(0x08),
        "Delete" => Some(0x2E),
        "Home" => Some(0x24),
        "End" => Some(0x23),
        "Page_Up" => Some(0x21),
        "Page_Down" => Some(0x22),
        "Up" => Some(0x26),
        "Down" => Some(0x28),
        "Left" => Some(0x25),
        "Right" => Some(0x27),
        "space" => Some(0x20),
        "Insert" => Some(0x2D),
        "Print" => Some(0x2C),
        "Menu" => Some(0x5D),
        "Caps_Lock" => Some(0x14),
        "minus" | "-" => Some(0xBD),
        "equal" | "=" | "plus" | "+" => Some(0xBB),
        "bracketleft" | "[" => Some(0xDB),
        "bracketright" | "]" => Some(0xDD),
        "backslash" | "\\" => Some(0xDC),
        "semicolon" | ";" => Some(0xBA),
        "apostrophe" | "quote" | "'" | "\"" => Some(0xDE),
        "comma" | "," => Some(0xBC),
        "period" | "." => Some(0xBE),
        "slash" | "/" => Some(0xBF),
        "grave" | "`" => Some(0xC0),
        _ => None,
    };
    if let Some(vk) = mapped {
        return Ok(vk);
    }
    if let Some(rest) = token.strip_prefix('F') {
        if let Ok(n) = rest.parse::<u8>() {
            if (1..=24).contains(&n) {
                return Ok(0x70 + (n - 1));
            }
        }
    }
    let mut chars = token.chars();
    if let (Some(ch), None) = (chars.next(), chars.next()) {
        if ch.is_ascii_alphabetic() {
            return Ok(ch.to_ascii_uppercase() as u8);
        }
        if ch.is_ascii_digit() {
            return Ok(ch as u8);
        }
    }
    Err(format!("unsupported key '{token}' on Windows"))
}

fn windows_key_chords(keys: &str) -> Result<Vec<Vec<i32>>, String> {
    let keys = canonical_keys(keys)?;
    let mut chords = Vec::new();
    for chord in keys.split_whitespace() {
        let mut vks = Vec::new();
        for token in chord.split('+').filter(|token| !token.is_empty()) {
            vks.push(windows_vk(token)? as i32);
        }
        if !vks.is_empty() {
            chords.push(vks);
        }
    }
    if chords.is_empty() {
        return Err("keys must not be empty".into());
    }
    Ok(chords)
}

fn windows_key_tokens(keys: &str) -> Result<Vec<i32>, String> {
    let keys = canonical_keys(keys)?;
    let mut vks = Vec::new();
    for token in canonical_tokens(&keys) {
        vks.push(windows_vk(&token)? as i32);
    }
    if vks.is_empty() {
        return Err("keys must not be empty".into());
    }
    Ok(vks)
}

impl WindowsCommandBackend {
    fn run(&self, body: &str, payload: Value, timeout: Duration) -> Result<CmdOutput, String> {
        windows_powershell(body, &payload, timeout)
    }

    fn run_ok(&self, body: &str, payload: Value, timeout: Duration) -> Result<CmdOutput, String> {
        let output = self.run(body, payload, timeout)?;
        if output.success {
            Ok(output)
        } else {
            Err(cmd_failure("powershell", &output))
        }
    }

    fn capture(&self, region: Option<Region>) -> Result<Screenshot, String> {
        let body = r#"
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $vs.Size)
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
"#;
        let output = self.run_ok(body, json!({}), Duration::from_secs(20))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .map_err(|e| format!("screenshot decode failed: {e}"))?;
        verify_png(&bytes)?;
        Ok(process_screenshot(bytes, region, None))
    }
}

impl ComputerUseBackend for WindowsCommandBackend {
    fn screenshot(&self) -> Result<Screenshot, String> {
        self.capture(None)
    }

    fn screenshot_region(&self, region: Option<Region>) -> Result<Screenshot, String> {
        self.capture(region)
    }

    fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
        self.click_ext(x, y, button, 1, &[])
    }

    fn click_ext(
        &self,
        x: i32,
        y: i32,
        button: &str,
        count: u32,
        modifiers: &[String],
    ) -> Result<(), String> {
        let (x, y) = to_input_point(x, y);
        let button = normalize_button(button)?;
        let count = count.clamp(1, 3);
        let mods: Vec<i32> = canonical_modifiers(modifiers)
            .iter()
            .filter_map(|modifier| windows_vk(modifier).ok().map(|vk| vk as i32))
            .collect();
        self.run_ok(
            "[AgentChatWin]::ClickMods([int]$p.x, [int]$p.y, [string]$p.button, [int]$p.count, [int[]]$p.mods)",
            json!({"x": x, "y": y, "button": button, "count": count, "mods": mods}),
            Duration::from_secs(10),
        )?;
        Ok(())
    }

    fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
        let (x, y) = to_input_point(x, y);
        self.run_ok(
            "[AgentChatWin]::MoveTo([int]$p.x, [int]$p.y)",
            json!({"x": x, "y": y}),
            Duration::from_secs(8),
        )?;
        Ok(())
    }

    fn move_relative(&self, dx: i32, dy: i32) -> Result<(), String> {
        let (sx, sy) = coord_scale();
        let dx = (dx as f64 * sx).round() as i32;
        let dy = (dy as f64 * sy).round() as i32;
        self.run_ok(
            "[AgentChatWin]::MoveRelative([int]$p.dx, [int]$p.dy)",
            json!({"dx": dx, "dy": dy}),
            Duration::from_secs(8),
        )?;
        Ok(())
    }

    fn drag(
        &self,
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        let (from_x, from_y) = to_input_point(from_x, from_y);
        let (to_x, to_y) = to_input_point(to_x, to_y);
        let button = normalize_button(button)?;
        let steps = steps.clamp(1, 100);
        let duration_ms = duration_ms.min(5000);
        self.run_ok(
            "[AgentChatWin]::Drag([int]$p.fx, [int]$p.fy, [int]$p.tx, [int]$p.ty, [string]$p.button, [int]$p.duration, [int]$p.steps)",
            json!({
                "fx": from_x, "fy": from_y, "tx": to_x, "ty": to_y,
                "button": button, "duration": duration_ms, "steps": steps
            }),
            Duration::from_millis(10_000 + duration_ms as u64),
        )?;
        Ok(())
    }

    fn drag_path(
        &self,
        points: &[(i32, i32)],
        button: &str,
        duration_ms: u32,
        steps: u32,
    ) -> Result<(), String> {
        if points.len() < 2 {
            return Err("path requires at least two points".into());
        }
        let button = normalize_button(button)?;
        let steps = steps.clamp(1, 100);
        let duration_ms = duration_ms.min(5000);
        let mut flat = Vec::with_capacity(points.len() * 2);
        for &(x, y) in points {
            let (x, y) = to_input_point(x, y);
            flat.push(x);
            flat.push(y);
        }
        self.run_ok(
            "[AgentChatWin]::DragPath([int[]]$p.points, [string]$p.button, [int]$p.duration, [int]$p.steps)",
            json!({
                "points": flat, "button": button,
                "duration": duration_ms, "steps": steps
            }),
            Duration::from_millis(10_000 + duration_ms as u64 + points.len() as u64 * 50),
        )?;
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        self.type_text_with_delay(text, 2)
    }

    fn type_text_with_delay(&self, text: &str, delay_ms: u32) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        let delay_ms = delay_ms.min(1000);
        self.run_ok(
            "[AgentChatWin]::TypeText([string]$p.text, [int]$p.delay)",
            json!({"text": text, "delay": delay_ms}),
            typing_timeout(delay_ms, text),
        )?;
        Ok(())
    }

    fn key(&self, keys: &str) -> Result<(), String> {
        let chords = windows_key_chords(keys)?;
        self.run_ok(
            "foreach ($chord in $p.chords) { [AgentChatWin]::KeyChord([int[]]$chord) }",
            json!({"chords": chords}),
            Duration::from_secs(10),
        )?;
        Ok(())
    }

    fn key_down(&self, keys: &str) -> Result<(), String> {
        let vks = windows_key_tokens(keys)?;
        self.run_ok(
            "foreach ($vk in $p.vks) { [AgentChatWin]::KeyDown([int]$vk) }",
            json!({"vks": vks}),
            Duration::from_secs(8),
        )?;
        Ok(())
    }

    fn key_up(&self, keys: &str) -> Result<(), String> {
        let mut vks = windows_key_tokens(keys)?;
        vks.reverse();
        self.run_ok(
            "foreach ($vk in $p.vks) { [AgentChatWin]::KeyUp([int]$vk) }",
            json!({"vks": vks}),
            Duration::from_secs(8),
        )?;
        Ok(())
    }

    fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String> {
        self.scroll_ext(Some(x), Some(y), amount, 0)
    }

    fn scroll_ext(
        &self,
        x: Option<i32>,
        y: Option<i32>,
        vertical: i32,
        horizontal: i32,
    ) -> Result<(), String> {
        let vertical = vertical.clamp(-MAX_SCROLL, MAX_SCROLL);
        let horizontal = horizontal.clamp(-MAX_SCROLL, MAX_SCROLL);
        if vertical == 0 && horizontal == 0 {
            return Ok(());
        }
        let (x, y) = match (x, y) {
            (Some(x), Some(y)) => {
                let (px, py) = to_input_point(x, y);
                (px, py)
            }
            _ => (-1, -1),
        };
        self.run_ok(
            "[AgentChatWin]::Scroll([int]$p.x, [int]$p.y, [int]$p.vertical, [int]$p.horizontal)",
            json!({"x": x, "y": y, "vertical": vertical, "horizontal": horizontal}),
            Duration::from_secs(10),
        )?;
        Ok(())
    }

    fn cursor_position(&self) -> Result<(i32, i32), String> {
        let output = self.run_ok(
            "[Console]::Out.Write(([AgentChatWin]::Cursor() -join ' '))",
            json!({}),
            Duration::from_secs(8),
        )?;
        let text = String::from_utf8_lossy(&output.stdout);
        let (x, y) = parse_two_i32(&text)
            .ok_or_else(|| format!("could not parse cursor position: {}", text.trim()))?;
        Ok(to_model_point(x, y))
    }

    fn screen_size(&self) -> Result<(u32, u32), String> {
        let output = self.run_ok(
            "[Console]::Out.Write(([AgentChatWin]::Screen() -join ' '))",
            json!({}),
            Duration::from_secs(8),
        )?;
        let text = String::from_utf8_lossy(&output.stdout);
        let (w, h) = parse_two_i32(&text)
            .ok_or_else(|| format!("could not parse screen size: {}", text.trim()))?;
        if w <= 0 || h <= 0 {
            return Err(format!("invalid screen size: {w}x{h}"));
        }
        Ok((w as u32, h as u32))
    }

    fn clipboard_set(&self, text: &str) -> Result<(), String> {
        self.run_ok(
            "Set-Clipboard -Value ([string]$p.text)",
            json!({"text": text}),
            Duration::from_secs(8),
        )?;
        Ok(())
    }

    fn clipboard_get(&self) -> Result<String, String> {
        let output = self.run_ok(
            "[Console]::Out.Write([string](Get-Clipboard -Raw))",
            json!({}),
            Duration::from_secs(8),
        )?;
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }

    fn paste(&self, text: Option<&str>) -> Result<(), String> {
        let body = r#"
if ($null -ne $p.text) { Set-Clipboard -Value ([string]$p.text) }
[AgentChatWin]::KeyChord(@(0x11, 0x56))
"#;
        self.run_ok(body, json!({"text": text}), Duration::from_secs(10))?;
        Ok(())
    }

    fn launch(&self, command: &str) -> Result<u32, String> {
        let command = command.trim();
        if command.is_empty() {
            return Err("launch requires a non-empty 'command'".into());
        }
        let body = r#"
$shell = if ($env:ComSpec) { $env:ComSpec } else { "cmd.exe" }
$proc = Start-Process -FilePath $shell -ArgumentList @("/C", [string]$p.command) -PassThru -WindowStyle Hidden
[Console]::Out.Write([string]$proc.Id)
"#;
        let output = self.run_ok(body, json!({"command": command}), Duration::from_secs(10))?;
        let text = String::from_utf8_lossy(&output.stdout);
        text.trim()
            .parse::<u32>()
            .map_err(|e| format!("launch returned invalid pid '{}': {e}", text.trim()))
    }

    fn list_windows(&self) -> Result<Vec<String>, String> {
        let output = self.run_ok(
            "[Console]::Out.Write(([AgentChatWin]::Windows() -join \"`n\"))",
            json!({}),
            Duration::from_secs(10),
        )?;
        let text = String::from_utf8_lossy(&output.stdout);
        Ok(text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect())
    }

    fn focus_window(&self, title: &str) -> Result<(), String> {
        let title = title.trim();
        if title.is_empty() {
            return Err("focus requires a non-empty window title".into());
        }
        let body = r#"
if (-not [AgentChatWin]::Focus([string]$p.title)) { throw "no window matched '$($p.title)'" }
"#;
        self.run_ok(body, json!({"title": title}), Duration::from_secs(10))?;
        Ok(())
    }
}

/// Platform-appropriate computer-use backend.
pub fn default_computer_backend() -> std::sync::Arc<dyn ComputerUseBackend> {
    if cfg!(windows) {
        std::sync::Arc::new(WindowsCommandBackend)
    } else {
        std::sync::Arc::new(X11CommandBackend)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MockBackend {
        clicks: Mutex<Vec<(i32, i32, String)>>,
        moves: Mutex<Vec<(i32, i32)>>,
        keys: Mutex<Vec<String>>,
        typed: Mutex<Vec<(String, u32)>>,
        scrolls: Mutex<Vec<(i32, i32, i32)>>,
        paths: Mutex<Vec<Vec<(i32, i32)>>>,
    }

    impl ComputerUseBackend for MockBackend {
        fn screenshot(&self) -> Result<Screenshot, String> {
            Ok(Screenshot {
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
                width: Some(800),
                height: Some(600),
                scale: None,
                image_width: None,
                image_height: None,
            })
        }
        fn click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
            self.clicks
                .lock()
                .unwrap()
                .push((x, y, button.to_string()));
            Ok(())
        }
        fn move_to(&self, x: i32, y: i32) -> Result<(), String> {
            self.moves.lock().unwrap().push((x, y));
            Ok(())
        }
        fn type_text(&self, text: &str) -> Result<(), String> {
            self.typed.lock().unwrap().push((text.to_string(), 0));
            Ok(())
        }
        fn key(&self, keys: &str) -> Result<(), String> {
            self.keys.lock().unwrap().push(keys.to_string());
            Ok(())
        }
        fn scroll(&self, x: i32, y: i32, amount: i32) -> Result<(), String> {
            self.scrolls.lock().unwrap().push((x, y, amount));
            Ok(())
        }
        fn drag_path(
            &self,
            points: &[(i32, i32)],
            _button: &str,
            _duration_ms: u32,
            _steps: u32,
        ) -> Result<(), String> {
            self.paths.lock().unwrap().push(points.to_vec());
            Ok(())
        }
    }

    #[test]
    fn region_upscale_factor_enlarges_small_crops() {
        assert_eq!(region_upscale_factor(80, 420), 3);
        assert_eq!(region_upscale_factor(600, 32), 3);
        assert_eq!(region_upscale_factor(950, 500), 1);
        assert_eq!(region_upscale_factor(20, 20), 4);
    }

    #[test]
    fn path_action_parses_points_and_reaches_backend() {
        let backend = MockBackend::default();
        let nested = execute_computer_action(
            &backend,
            &json!({"action": "path", "points": [[1, 2], [30, 40], [50, 60]], "steps": 8}),
        );
        assert!(nested.ok, "{:?}", nested.error);
        let summary: Value = serde_json::from_str(&nested.output).unwrap();
        assert_eq!(summary["action"], "path");
        assert_eq!(summary["points"], 3);
        assert_eq!(summary["toX"], 50);
        assert_eq!(summary["toY"], 60);

        let flat = execute_computer_action(
            &backend,
            &json!({"action": "path", "points": [5, 6, 7, 8]}),
        );
        assert!(flat.ok);
        let objects = execute_computer_action(
            &backend,
            &json!({"action": "path", "points": [{"x": 9, "y": 10}, {"x": 11, "y": 12}]}),
        );
        assert!(objects.ok);
        let recorded = backend.paths.lock().unwrap();
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[0], vec![(1, 2), (30, 40), (50, 60)]);
        assert_eq!(recorded[1], vec![(5, 6), (7, 8)]);
        assert_eq!(recorded[2], vec![(9, 10), (11, 12)]);
        let bad = execute_computer_action(
            &backend,
            &json!({"action": "path", "points": [[1, 2]]}),
        );
        assert!(!bad.ok);
    }

    #[test]
    fn batch_exposes_all_screenshots() {
        let backend = MockBackend::default();
        let result = execute_computer_action(
            &backend,
            &json!({
                "actions": [
                    {"action": "screenshot", "region": {"x": 0, "y": 0, "width": 20, "height": 20}},
                    {"action": "screenshot", "region": {"x": 100, "y": 50, "width": 30, "height": 10}}
                ]
            }),
        );
        assert!(result.ok);
        let value: Value = serde_json::from_str(&result.output).unwrap();
        let screenshots = value["screenshots"].as_array().unwrap();
        assert_eq!(screenshots.len(), 2);
        assert_eq!(screenshots[0]["imageBase64"], "AAAA");
        assert_eq!(screenshots[1]["imageBase64"], "AAAA");
        assert_eq!(screenshots[0]["region"]["x"], 0);
        assert_eq!(screenshots[1]["region"]["x"], 100);
        assert_eq!(value["imageBase64"], "AAAA");
    }

    #[test]
    fn key_chords_treat_bare_uppercase_letters_as_keys() {
        // CTRL+T must be Control+t, not Control+Shift+T; explicit Shift keeps case.
        assert_eq!(canonical_keys("CTRL+T").unwrap(), "Control_L+t");
        assert_eq!(canonical_keys("Control_L+A").unwrap(), "Control_L+a");
        assert_eq!(
            canonical_keys("Control_L+Shift_L+T").unwrap(),
            "Control_L+Shift_L+T"
        );
    }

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

    #[test]
    fn single_screenshot_keeps_top_level_shape() {
        let backend = MockBackend::default();
        let result = execute_computer_action(&backend, &json!({"action": "screenshot"}));
        assert!(result.ok);
        let value: Value = serde_json::from_str(&result.output).unwrap();
        assert_eq!(value["action"], "screenshot");
        assert_eq!(value["mimeType"], "image/png");
        assert_eq!(value["imageBase64"], "AAAA");
        assert_eq!(value["width"], 800);
        assert_eq!(value["height"], 600);
    }

    #[test]
    fn click_variants_and_keys_reach_backend() {
        let backend = MockBackend::default();
        let click = execute_computer_action(
            &backend,
            &json!({"action": "click", "x": 10, "y": 20, "button": "right"}),
        );
        assert!(click.ok);
        let summary: Value = serde_json::from_str(&click.output).unwrap();
        assert_eq!(summary["action"], "click");
        assert_eq!(summary["button"], "right");
        assert_eq!(summary["count"], 1);

        let double = execute_computer_action(
            &backend,
            &json!({"action": "double_click", "x": 5, "y": 6}),
        );
        assert!(double.ok);
        assert_eq!(backend.clicks.lock().unwrap().len(), 3);

        let right = execute_computer_action(&backend, &json!({"action": "right_click"}));
        assert!(right.ok);
        assert_eq!(backend.clicks.lock().unwrap().last().unwrap().2, "right");

        let key = execute_computer_action(
            &backend,
            &json!({"action": "key", "keys": "ctrl+shift+s"}),
        );
        assert!(key.ok);
        assert_eq!(backend.keys.lock().unwrap()[0], "Control_L+Shift_L+s");

        let key2 = execute_computer_action(
            &backend,
            &json!({"action": "key", "keys": "Page_Up"}),
        );
        assert!(key2.ok);
        assert_eq!(backend.keys.lock().unwrap()[1], "Page_Up");
    }

    #[test]
    fn batch_runs_actions_and_exposes_last_screenshot() {
        let backend = MockBackend::default();
        let result = execute_computer_action(
            &backend,
            &json!({
                "actions": [
                    {"action": "click", "x": 1, "y": 2},
                    {"action": "move", "x": 3, "y": 4},
                    {"action": "type", "text": "hello", "delay": 5},
                    {"action": "scroll", "amount": 100},
                    {"action": "screenshot"}
                ]
            }),
        );
        assert!(result.ok, "{}", result.error.clone().unwrap_or_default());
        let value: Value = serde_json::from_str(&result.output).unwrap();
        assert_eq!(value["action"], "batch");
        assert_eq!(value["results"].as_array().unwrap().len(), 5);
        assert_eq!(value["results"][0]["action"], "click");
        assert_eq!(value["results"][2]["chars"], 5);
        assert_eq!(value["results"][3]["amount"], 50);
        assert_eq!(value["imageBase64"], "AAAA");
        assert_eq!(value["mimeType"], "image/png");
        assert_eq!(value["width"], 800);
        assert_eq!(value["height"], 600);
        assert_eq!(backend.typed.lock().unwrap()[0], ("hello".to_string(), 0));
        assert_eq!(backend.moves.lock().unwrap()[0], (3, 4));
    }

    #[test]
    fn batch_continues_after_failure_and_reports_errors() {
        let backend = MockBackend::default();
        let result = execute_computer_action(
            &backend,
            &json!({
                "actions": [
                    {"action": "launch_missiles"},
                    {"action": "move", "x": 7, "y": 8}
                ]
            }),
        );
        assert!(!result.ok);
        let value: Value = serde_json::from_str(&result.output).unwrap();
        assert_eq!(value["action"], "batch");
        assert_eq!(value["ok"], false);
        assert_eq!(value["results"][0]["ok"], false);
        assert_eq!(value["results"][1]["ok"], true);
        assert_eq!(backend.moves.lock().unwrap()[0], (7, 8));
    }

    #[test]
    fn wait_is_clamped_and_does_not_need_backend() {
        let backend = MockBackend::default();
        let result = execute_computer_action(
            &backend,
            &json!({"action": "wait", "seconds": 0.001}),
        );
        assert!(result.ok);
        let value: Value = serde_json::from_str(&result.output).unwrap();
        assert_eq!(value["action"], "wait");
    }

    #[test]
    fn screen_size_falls_back_to_screenshot_dimensions() {
        let backend = MockBackend::default();
        let result = execute_computer_action(&backend, &json!({"action": "screen_size"}));
        assert!(result.ok);
        let value: Value = serde_json::from_str(&result.output).unwrap();
        assert_eq!(value["width"], 800);
        assert_eq!(value["height"], 600);
    }

    #[test]
    fn windows_key_mapping_handles_chords_and_specials() {
        assert_eq!(windows_vk("Control_L").unwrap(), 0x11);
        assert_eq!(windows_vk("Shift_L").unwrap(), 0x10);
        assert_eq!(windows_vk("Return").unwrap(), 0x0D);
        assert_eq!(windows_vk("Page_Up").unwrap(), 0x21);
        assert_eq!(windows_vk("F5").unwrap(), 0x74);
        assert_eq!(windows_vk("s").unwrap(), 0x53);
        assert_eq!(
            windows_key_chords("ctrl+shift+s").unwrap(),
            vec![vec![0x11, 0x10, 0x53]]
        );
        assert_eq!(
            windows_key_tokens("ctrl+alt").unwrap(),
            vec![0x11, 0x12]
        );
    }
}



