//! Local workspace confinement + local filesystem/shell tools.

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::permissions::{ToolCategory, ToolRequest};

pub const MAX_READ_BYTES: usize = 512 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 256 * 1024;
pub const MAX_LIST_ENTRIES: usize = 2000;
pub const SHELL_TIMEOUT_SECS: u64 = 60;

#[derive(Debug, Clone)]
pub struct Workspace {
    pub root: PathBuf,
}

impl Workspace {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, String> {
        let root = root.into();
        fs::create_dir_all(&root).map_err(|e| format!("create workspace: {e}"))?;
        let root = fs::canonicalize(&root).map_err(|e| format!("canonicalize workspace: {e}"))?;
        let ws = Self { root };
        for sub in ["upload", "output", "temp"] {
            fs::create_dir_all(ws.root.join(sub)).map_err(|e| format!("create {sub}: {e}"))?;
        }
        Ok(ws)
    }

    /// Validate a client/model-supplied relative path. Rejects traversal,
    /// absolute paths, backslashes, NUL/control characters and reserved names.
    pub fn safe_relative(rel: &str) -> Result<PathBuf, String> {
        if rel.is_empty() || rel.len() > 1024 {
            return Err("path is empty or too long".into());
        }
        if rel.contains('\0') || rel.chars().any(|c| c.is_control()) {
            return Err("path contains control characters".into());
        }
        if rel.contains('\\') || rel.starts_with('/') || rel.ends_with('/') {
            return Err("path must be a relative POSIX file path".into());
        }
        let mut out = PathBuf::new();
        for segment in rel.split('/') {
            if segment.is_empty() || segment == "." || segment == ".." {
                return Err("path contains an invalid segment".into());
            }
            if segment.starts_with(".upload-") && segment.ends_with(".tmp") {
                return Err("reserved temporary filename".into());
            }
            out.push(segment);
        }
        Ok(out)
    }

    /// Resolve a relative path inside the workspace and verify (after
    /// canonicalizing the nearest existing ancestor) that symlinks cannot
    /// escape the workspace root.
    pub fn resolve_existing(&self, rel: &str) -> Result<PathBuf, String> {
        let relative = Self::safe_relative(rel)?;
        let full = self.root.join(&relative);
        let mut probe = full.clone();
        while !probe.exists() {
            let Some(parent) = probe.parent() else {
                return Err("path escapes workspace".into());
            };
            if probe == self.root {
                break;
            }
            probe = parent.to_path_buf();
        }
        let canonical_probe = fs::canonicalize(&probe).map_err(|e| format!("canonicalize: {e}"))?;
        if !canonical_probe.starts_with(&self.root) {
            return Err("path escapes workspace".into());
        }
        // If the final path exists, canonicalize it and re-check.
        if full.exists() {
            let canonical_full = fs::canonicalize(&full).map_err(|e| format!("canonicalize: {e}"))?;
            if !canonical_full.starts_with(&self.root) {
                return Err("symlink escapes workspace".into());
            }
            return Ok(canonical_full);
        }
        Ok(full)
    }

    /// Remove everything inside the workspace and recreate the standard
    /// upload/output/temp directories. Symlinks are unlinked without following.
    pub fn clear_contents(&self) -> Result<(), String> {
        let entries = fs::read_dir(&self.root).map_err(|e| format!("read workspace: {e}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                fs::remove_file(&path).map_err(|e| format!("remove symlink: {e}"))?;
            } else if meta.is_dir() {
                fs::remove_dir_all(&path).map_err(|e| format!("remove dir: {e}"))?;
            } else {
                fs::remove_file(&path).map_err(|e| format!("remove file: {e}"))?;
            }
        }
        for sub in ["upload", "output", "temp"] {
            fs::create_dir_all(self.root.join(sub))
                .map_err(|e| format!("create {sub}: {e}"))?;
        }
        Ok(())
    }

    /// Replace the host workspace root in tool output/errors with the logical
    /// label `workspace` so the model never sees absolute host paths.
    ///
    /// Handles the variants shells report on Windows: the canonical verbatim
    /// path (`\\?\C:\...`), the plain drive path (`C:\...`), forward-slash
    /// forms and Git-Bash/MSYS paths (`/c/...`).
    pub fn redact_paths(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let root = self.root.to_string_lossy();
        let strip_verbatim = |value: &str| -> String {
            value
                .strip_prefix(r"\\?\")
                .or_else(|| value.strip_prefix(r"\\.\"))
                .unwrap_or(value)
                .to_string()
        };
        let mut candidates: Vec<String> = Vec::new();
        let mut push = |candidate: String| {
            if !candidate.is_empty() && !candidates.iter().any(|c| c == &candidate) {
                candidates.push(candidate);
            }
        };
        push(root.to_string());
        let plain = strip_verbatim(&root);
        push(plain.clone());
        push(root.replace('\\', "/"));
        push(plain.replace('\\', "/"));
        for base in [root.as_ref(), plain.as_str()] {
            let plain_base = strip_verbatim(base);
            let mut chars = plain_base.chars();
            if let (Some(drive), Some(':')) = (chars.next(), chars.next()) {
                if drive.is_ascii_alphabetic() {
                    let rest = chars.as_str().replace('\\', "/");
                    let rest = rest.trim_start_matches('/');
                    push(format!("{drive}:/{rest}"));
                    push(format!("{drive}:\\{}", rest.replace('/', "\\")));
                    push(format!("/{}/{rest}", drive.to_ascii_lowercase()));
                    push(format!("/{}/{rest}", drive.to_ascii_uppercase()));
                }
            }
        }
        // Longest first so a verbatim path is replaced before its shorter form.
        candidates.sort_by(|a, b| b.len().cmp(&a.len()));
        let mut out = text.to_string();
        for candidate in candidates {
            out = out.replace(&candidate, "workspace");
        }
        out
    }

    pub fn resolve_for_write(&self, rel: &str) -> Result<PathBuf, String> {
        let relative = Self::safe_relative(rel)?;
        // First check existing ancestor cannot be an escaping symlink.
        let full = self.root.join(&relative);
        let mut ancestor = full.parent().map(|p| p.to_path_buf());
        while let Some(p) = ancestor {
            if p.exists() {
                let canonical = fs::canonicalize(&p).map_err(|e| format!("canonicalize: {e}"))?;
                if !canonical.starts_with(&self.root) {
                    return Err("path escapes workspace".into());
                }
                break;
            }
            if p == self.root {
                break;
            }
            ancestor = p.parent().map(|x| x.to_path_buf());
        }
        if full.exists() && full.is_dir() {
            return Err("path is a directory".into());
        }
        // Never write through a symlink (even one pointing inside the
        // workspace): replace semantics could escape or mutate unexpected files.
        if let Ok(meta) = fs::symlink_metadata(&full) {
            if meta.file_type().is_symlink() {
                return Err("refusing to write through a symlink".into());
            }
        }
        Ok(full)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub category: ToolCategory,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResult {
    pub ok: bool,
    pub output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_hint: Option<String>,
}

impl ToolResult {
    pub fn ok(output: impl Into<String>) -> Self {
        Self {
            ok: true,
            output: output.into(),
            error: None,
            recovery_hint: None,
        }
    }
    pub fn err(error: impl Into<String>, hint: Option<&str>) -> Self {
        Self {
            ok: false,
            output: String::new(),
            error: Some(error.into()),
            recovery_hint: hint.map(|s| s.to_string()),
        }
    }
}

pub fn local_tool_specs() -> Vec<ToolSpec> {
    let summary = json!({
        "type": "string",
        "description": "One short present-tense sentence (max ~100 chars) describing this call for the user; shown in the timeline and approval prompt."
    });
    let mut read_path = json!({"type": "object"});
    read_path["properties"] = json!({
        "path": {"type": "string"},
        "start_line": {"type": "integer"},
        "line_count": {"type": "integer"},
        "summary": summary
    });
    read_path["required"] = json!(["path"]);
    let mut write_path = json!({"type": "object"});
    write_path["properties"] = json!({
        "path": {"type": "string"},
        "content": {"type": "string"},
        "summary": summary
    });
    write_path["required"] = json!(["path", "content"]);
    let mut edit_path = json!({"type": "object"});
    edit_path["properties"] = json!({
        "path": {"type": "string"},
        "old_text": {"type": "string"},
        "new_text": {"type": "string"},
        "summary": summary
    });
    edit_path["required"] = json!(["path", "old_text", "new_text"]);
    let mut list_params = json!({"type": "object"});
    list_params["properties"] = json!({"path": {"type": "string"}, "summary": summary});
    let mut search_params = json!({"type": "object"});
    search_params["properties"] = json!({
        "query": {"type": "string"},
        "path": {"type": "string"},
        "summary": summary
    });
    search_params["required"] = json!(["query"]);
    let mut delete_params = json!({"type": "object"});
    delete_params["properties"] = json!({"path": {"type": "string"}, "summary": summary});
    delete_params["required"] = json!(["path"]);
    let mut shell_params = json!({"type": "object"});
    shell_params["properties"] = json!({
        "command": {"type": "string"},
        "cwd": {"type": "string"},
        "summary": summary
    });
    shell_params["required"] = json!(["command"]);
    let mut image_load_params = json!({"type": "object"});
    image_load_params["properties"] = json!({
        "paths": {"type": "array", "items": {"type": "string"}, "description": "Workspace-relative image paths (png/jpeg/webp/gif), up to 6."},
        "path": {"type": "string", "description": "Single image path (alias for paths)."},
        "summary": summary
    });
    let mut image_analyze_params = json!({"type": "object"});
    image_analyze_params["properties"] = json!({
        "paths": {"type": "array", "items": {"type": "string"}, "description": "Workspace-relative image paths (png/jpeg/webp/gif), up to 6."},
        "path": {"type": "string", "description": "Single image path (alias for paths)."},
        "prompt": {"type": "string", "description": "Optional reminder of what to inspect; the images are loaded into your own context for you to reason about directly."},
        "summary": summary
    });
    let mut image_unload_params = json!({"type": "object"});
    image_unload_params["properties"] = json!({
        "paths": {"type": "array", "items": {"type": "string"}},
        "path": {"type": "string"},
        "all": {"type": "boolean"},
        "summary": summary
    });
    let mut subagent_params = json!({"type": "object"});
    subagent_params["properties"] = json!({
        "prompt": {"type": "string"},
        "summary": summary
    });
    subagent_params["required"] = json!(["prompt"]);
    let mut computer_params = json!({"type": "object"});
    computer_params["properties"] = json!({
        "action": {"type": "string", "enum": [
            "screenshot", "click", "double_click", "right_click", "move", "move_relative",
            "drag", "path", "type", "key", "key_down", "key_up", "scroll", "wait",
            "clipboard_set", "clipboard_get", "paste", "cursor_position", "screen_size", "launch",
            "windows", "focus"
        ]},
        "actions": {"type": "array", "items": {"type": "object"}, "description": "Batch: array of action objects executed sequentially in one call. Every screenshot in the batch is attached, not just the last."},
        "points": {"type": "array", "description": "For path: ordered full-screen [x,y] points of one continuous mouse stroke (press, move through all points, release).", "items": {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 2}},
        "x": {"type": "integer"},
        "y": {"type": "integer"},
        "x1": {"type": "integer"},
        "y1": {"type": "integer"},
        "x2": {"type": "integer"},
        "y2": {"type": "integer"},
        "from_x": {"type": "integer"},
        "from_y": {"type": "integer"},
        "to_x": {"type": "integer"},
        "to_y": {"type": "integer"},
        "dx": {"type": "integer"},
        "dy": {"type": "integer"},
        "button": {"type": "string", "enum": ["left", "middle", "right"]},
        "count": {"type": "integer"},
        "clicks": {"type": "integer"},
        "modifiers": {"type": "array", "items": {"type": "string"}},
        "text": {"type": "string"},
        "delay": {"type": "integer"},
        "keys": {"type": "string"},
        "amount": {"type": "integer", "description": "Vertical scroll amount; positive scrolls up, negative scrolls down."},
        "vertical": {"type": "integer", "description": "Alias for amount."},
        "h_amount": {"type": "integer", "description": "Horizontal scroll amount; positive scrolls right, negative scrolls left."},
        "direction": {"type": "string", "enum": ["up", "down", "left", "right"]},
        "seconds": {"type": "number"},
        "duration": {"type": "number"},
        "steps": {"type": "integer"},
        "region": {"type": "object", "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}, "width": {"type": "integer"}, "height": {"type": "integer"}}},
        "command": {"type": "string"},
        "title": {"type": "string"},
        "summary": summary
    });
    computer_params["description"] = json!("Provide either a single `action` (plus its parameters) or an `actions` array for a batch. Use `screenshot` to view the screen; `launch` opens an app via shell command; `windows` lists open windows and `focus` activates one by title.");

    vec![
        ToolSpec {
            name: "file_read".into(),
            description: "Read a UTF-8 text file from the chat workspace (upload/, output/, temp/).".into(),
            parameters: read_path,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "file_write".into(),
            description: "Create or overwrite a file in the chat workspace.".into(),
            parameters: write_path,
            category: ToolCategory::WorkspaceWrite,
        },
        ToolSpec {
            name: "file_edit".into(),
            description: "Replace an exact text block in a workspace file.".into(),
            parameters: edit_path,
            category: ToolCategory::WorkspaceWrite,
        },
        ToolSpec {
            name: "file_list".into(),
            description: "List files in a workspace directory (default /).".into(),
            parameters: list_params,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "file_search".into(),
            description: "Search workspace text files for a literal substring.".into(),
            parameters: search_params,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "file_delete".into(),
            description: "Delete a file or directory inside the workspace.".into(),
            parameters: delete_params,
            category: ToolCategory::WorkspaceWrite,
        },
        ToolSpec {
            name: "shell".into(),
            description: "Run a shell command in the chat workspace.".into(),
            parameters: shell_params,
            category: ToolCategory::Shell,
        },
        ToolSpec {
            name: "image_load".into(),
            description: "Load one or more workspace images (png/jpeg/webp/gif) into your own context so you can see them directly. Batched paths are loaded together. Loaded images stay visible on later turns in this chat until image_unload removes them. Use this instead of repeatedly describing/cropping images through a vision helper when you need to reason about the image yourself.".into(),
            parameters: image_load_params,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "image_analyze".into(),
            description: "Load one or more workspace images directly into your own context so the main model sees them and answers from them (this is a local alias of image_load, not a separate sub-model). Batched paths are loaded together; loaded images stay visible on later turns until image_unload removes them. For a separate fresh-eye cloud vision pass in mixed mode, stage the files and use cloud_image_analyze instead.".into(),
            parameters: image_analyze_params,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "image_unload".into(),
            description: "Remove one or more loaded images from your context (paths list, a single path, or all=true).".into(),
            parameters: image_unload_params,
            category: ToolCategory::ReadOnly,
        },
        ToolSpec {
            name: "computer_use".into(),
            description: "Control the user's screen and input. Prefer batch mode (actions array) to perform a sequence of actions in one call; every screenshot in a batch is attached. Actions: screenshot (optional region {x,y,width,height}; small regions are upscaled for readability and return `scale`, `imageWidth`, `imageHeight` — logical width/height stay in full-screen units), click/double_click/right_click, move/move_relative, drag (from_x/from_y/to_x/to_y/steps/duration_ms), path (points: [[x,y],...] — one continuous press-move-release stroke for freehand drawing, curves and polygon outlines), type, key (chords like 'ctrl+l' or 'ctrl+shift+t'), key_down/key_up, scroll (x,y, amount vertical positive=up/negative=down, h_amount positive=right/negative=left, optional direction), wait, clipboard_set/clipboard_get (read the selection after Ctrl+C / Copy link address), paste, cursor_position, screen_size, launch, windows, focus. Click/move/drag/path/scroll coordinates are always full-screen logical pixels matching a full screenshot's width and height. A region screenshot returns only the cropped image, includes its requested region/scale metadata; to map a pixel inside the crop back to full-screen coordinates use x = region.x + pixel_x / scale, y = region.y + pixel_y / scale. For small targets (tool palette icons, status bars, sidebar links, menus) take one region screenshot around the area instead of probing controls one by one. Screenshots are normalized to the screen's logical resolution and older screenshots are automatically pruned from context.".into(),
            parameters: computer_params,
            category: ToolCategory::ComputerUse,
        },
        ToolSpec {
            name: "spawn_subagent".into(),
            description: "Run a focused subagent turn in the same workspace and return its final answer. The subagent's work is visible in the chat's Subagents view.".into(),
            parameters: subagent_params,
            category: ToolCategory::Subagent,
        },
    ]
}

pub fn tool_request_for(name: &str) -> Option<ToolRequest> {
    let spec = local_tool_specs().into_iter().find(|s| s.name == name);
    if let Some(spec) = spec {
        return Some(ToolRequest {
            tool_name: spec.name,
            category: spec.category,
            description: spec.description,
            read_only: spec.category == ToolCategory::ReadOnly,
            side_effects: matches!(spec.category, ToolCategory::Shell | ToolCategory::WorkspaceWrite),
        });
    }
    if name.starts_with("mcp__") {
        return Some(ToolRequest {
            tool_name: name.to_string(),
            category: ToolCategory::Mcp,
            description: format!("MCP tool {name}"),
            read_only: false,
            side_effects: true,
        });
    }
    if name.starts_with("cloud_") {
        let read_only = [
            "cloud_file_read",
            "cloud_file_list",
            "cloud_file_info",
            "cloud_search_files",
            "cloud_generic_read",
            "cloud_pdf_check",
            "cloud_pptx_check",
            "cloud_web_search",
            "cloud_web_fetch",
            "cloud_image_analyze",
            "cloud_ocr_file",
            "cloud_audio_analyze",
            "cloud_video_analyze",
            "cloud_notes_read",
            "cloud_list_files",
        ]
        .contains(&name);
        return Some(ToolRequest {
            tool_name: name.to_string(),
            category: if read_only { ToolCategory::ReadOnly } else { ToolCategory::Cloud },
            description: format!("Cloud workspace tool {name}"),
            read_only,
            side_effects: !read_only,
        });
    }
    None
}

pub fn approval_detail(tool_name: &str, args: &Value) -> String {
    let compact_args = || {
        let raw = serde_json::to_string(args).unwrap_or_else(|_| args.to_string());
        let clamped = truncate_chars(&raw, 500);
        clamped
    };
    match tool_name {
        "shell" => {
            let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
            let cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
            if cwd.is_empty() {
                format!("command: {command}")
            } else {
                format!("command: {command}\ncwd: {cwd}")
            }
        }
        "file_read" | "file_write" | "file_edit" | "file_delete" => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            format!("path: {path}")
        }
        "file_list" => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
            format!("path: {path}")
        }
        "file_search" => {
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
            format!("query: {query}\npath: {path}")
        }
        "image_load" | "image_analyze" | "image_unload" => {
            let paths = args
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|v| !v.is_empty())
                .or_else(|| args.get("path").and_then(|v| v.as_str()).map(str::to_string))
                .unwrap_or_default();
            if paths.is_empty() {
                compact_args()
            } else {
                format!("paths: {}", truncate_chars(&paths, 400))
            }
        }
        "computer_use" => {
            if let Some(actions) = args.get("actions").and_then(|v| v.as_array()) {
                let names: Vec<String> = actions
                    .iter()
                    .map(|a| {
                        a.get("action")
                            .and_then(|v| v.as_str())
                            .unwrap_or("?")
                            .to_string()
                    })
                    .collect();
                return format!("actions: {}", names.join(" -> "));
            }
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let mut parts = vec![format!("action: {action}")];
            if let Some(x) = args.get("x").and_then(|v| v.as_i64()) {
                if let Some(y) = args.get("y").and_then(|v| v.as_i64()) {
                    parts.push(format!("position: {x},{y}"));
                } else {
                    parts.push(format!("x: {x}"));
                }
            }
            if let Some(button) = args.get("button").and_then(|v| v.as_str()) {
                parts.push(format!("button: {button}"));
            }
            if let Some(text) = args.get("text").and_then(|v| v.as_str()) {
                parts.push(format!("text: {}", truncate_chars(text, 200)));
            }
            if let Some(keys) = args.get("keys").and_then(|v| v.as_str()) {
                parts.push(format!("keys: {keys}"));
            }
            if let Some(amount) = args.get("amount").and_then(|v| v.as_i64()) {
                parts.push(format!("amount: {amount}"));
            }
            parts.join(", ")
        }
        name if name.starts_with("cloud_") || name.starts_with("mcp__") => compact_args(),
        _ => compact_args(),
    }
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max_chars).collect();
    out.push('…');
    out
}

pub struct LocalToolExecutor {
    pub workspace: Workspace,
}

impl LocalToolExecutor {
    pub fn new(workspace: Workspace) -> Self {
        Self { workspace }
    }

    pub fn execute(&self, name: &str, args: &Value) -> ToolResult {
        self.execute_with_abort(name, args, &|| false)
    }

    pub fn execute_with_abort(
        &self,
        name: &str,
        args: &Value,
        abort: &dyn Fn() -> bool,
    ) -> ToolResult {
        let mut result = match name {
            "file_read" => self.file_read(args),
            "file_write" => self.file_write(args),
            "file_edit" => self.file_edit(args),
            "file_list" => self.file_list(args),
            "file_search" => self.file_search(args),
            "file_delete" => self.file_delete(args),
            "shell" => self.shell(args, abort),
            other => ToolResult::err(format!("unknown local tool: {other}"), None),
        };
        result.output = self.workspace.redact_paths(&result.output);
        if let Some(error) = &mut result.error {
            *error = self.workspace.redact_paths(error);
        }
        if let Some(hint) = &mut result.recovery_hint {
            *hint = self.workspace.redact_paths(hint);
        }
        result
    }

    fn file_read(&self, args: &Value) -> ToolResult {
        let Some(path) = args.get("path").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'path'", None);
        };
        let full = match self.workspace.resolve_existing(path) {
            Ok(p) => p,
            Err(e) => return ToolResult::err(e, None),
        };
        if !full.is_file() {
            return ToolResult::err("path is not a file", None);
        }
        let bytes = match fs::read(&full) {
            Ok(b) => b,
            Err(e) => return ToolResult::err(format!("read failed: {e}"), None),
        };
        if bytes.len() > MAX_READ_BYTES {
            return ToolResult::err(
                format!("file is too large ({} bytes > {MAX_READ_BYTES})", bytes.len()),
                Some("use file_search or a shell command to inspect a slice"),
            );
        }
        let text = String::from_utf8_lossy(&bytes).to_string();
        let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
        let count = args.get("line_count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        if start > 1 || count > 0 {
            let lines: Vec<&str> = text.lines().collect();
            let from = start.saturating_sub(1).min(lines.len());
            let to = if count == 0 {
                lines.len()
            } else {
                (from + count).min(lines.len())
            };
            let slice = lines[from..to]
                .iter()
                .enumerate()
                .map(|(i, l)| format!("{}: {l}", from + i + 1))
                .collect::<Vec<_>>()
                .join("\n");
            return ToolResult::ok(slice);
        }
        ToolResult::ok(text)
    }

    fn file_write(&self, args: &Value) -> ToolResult {
        let Some(path) = args.get("path").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'path'", None);
        };
        let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'content'", None);
        };
        let full = match self.workspace.resolve_for_write(path) {
            Ok(p) => p,
            Err(e) => return ToolResult::err(e, None),
        };
        if let Some(parent) = full.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                return ToolResult::err(format!("mkdir failed: {e}"), None);
            }
        }
        match fs::write(&full, content.as_bytes()) {
            Ok(()) => ToolResult::ok(format!("wrote {} bytes to {path}", content.len())),
            Err(e) => ToolResult::err(format!("write failed: {e}"), None),
        }
    }

    fn file_edit(&self, args: &Value) -> ToolResult {
        let Some(path) = args.get("path").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'path'", None);
        };
        let Some(old_text) = args.get("old_text").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'old_text'", None);
        };
        let Some(new_text) = args.get("new_text").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'new_text'", None);
        };
        if old_text.is_empty() {
            return ToolResult::err("old_text cannot be empty", None);
        }
        let full = match self.workspace.resolve_for_write(path) {
            Ok(p) => p,
            Err(e) => return ToolResult::err(e, None),
        };
        let text = match fs::read_to_string(&full) {
            Ok(t) => t,
            Err(e) => return ToolResult::err(format!("read failed: {e}"), None),
        };
        let occurrences = text.matches(old_text).count();
        if occurrences == 0 {
            return ToolResult::err(
                "old_text was not found in the file",
                Some("re-read the file and copy the exact text"),
            );
        }
        if occurrences > 1 {
            return ToolResult::err(
                format!("old_text occurs {occurrences} times; refusing an ambiguous edit"),
                Some("include more surrounding lines to make it unique"),
            );
        }
        let updated = text.replacen(old_text, new_text, 1);
        match fs::write(&full, updated.as_bytes()) {
            Ok(()) => ToolResult::ok(format!("edited {path}")),
            Err(e) => ToolResult::err(format!("write failed: {e}"), None),
        }
    }

    fn file_list(&self, args: &Value) -> ToolResult {
        let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let dir = if rel.is_empty() || rel == "/" || rel == "." {
            self.workspace.root.clone()
        } else {
            match self.workspace.resolve_existing(rel) {
                Ok(p) => p,
                Err(e) => return ToolResult::err(e, None),
            }
        };
        if !dir.is_dir() {
            return ToolResult::err("path is not a directory", None);
        }
        let mut lines = Vec::new();
        let mut stack = vec![(dir.clone(), String::new())];
        while let Some((current, prefix)) = stack.pop() {
            let Ok(entries) = fs::read_dir(&current) else {
                continue;
            };
            let mut items: Vec<_> = entries.flatten().collect();
            items.sort_by_key(|e| e.file_name());
            for entry in items {
                let name = entry.file_name().to_string_lossy().to_string();
                let rel_path = if prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{prefix}/{name}")
                };
                let path = entry.path();
                if path.is_symlink() {
                    lines.push(format!("{rel_path}\t(symlink, skipped)"));
                    continue;
                }
                if path.is_dir() {
                    lines.push(format!("{rel_path}/"));
                    if lines.len() >= MAX_LIST_ENTRIES {
                        lines.push("...truncated...".into());
                        return ToolResult::ok(lines.join("\n"));
                    }
                    stack.push((path, rel_path));
                } else {
                    let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    lines.push(format!("{rel_path}\t{size} bytes"));
                    if lines.len() >= MAX_LIST_ENTRIES {
                        lines.push("...truncated...".into());
                        return ToolResult::ok(lines.join("\n"));
                    }
                }
            }
        }
        lines.sort();
        if lines.is_empty() {
            ToolResult::ok("(empty)")
        } else {
            ToolResult::ok(lines.join("\n"))
        }
    }

    fn file_search(&self, args: &Value) -> ToolResult {
        let Some(query) = args.get("query").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'query'", None);
        };
        if query.is_empty() {
            return ToolResult::err("query cannot be empty", None);
        }
        let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let root = if rel.is_empty() || rel == "/" || rel == "." {
            self.workspace.root.clone()
        } else {
            match self.workspace.resolve_existing(rel) {
                Ok(p) => p,
                Err(e) => return ToolResult::err(e, None),
            }
        };
        let mut matches = Vec::new();
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_symlink() {
                    continue;
                }
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                let Ok(bytes) = fs::read(&path) else {
                    continue;
                };
                if bytes.len() > MAX_READ_BYTES || bytes.contains(&0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                for (i, line) in text.lines().enumerate() {
                    if line.contains(query) {
                        let rel_path = path
                            .strip_prefix(&self.workspace.root)
                            .unwrap_or(&path)
                            .to_string_lossy()
                            .replace('\\', "/");
                        matches.push(format!("{rel_path}:{}: {}", i + 1, line.trim()));
                        if matches.len() >= 200 {
                            matches.push("...truncated...".into());
                            return ToolResult::ok(matches.join("\n"));
                        }
                    }
                }
            }
        }
        if matches.is_empty() {
            ToolResult::ok("no matches")
        } else {
            ToolResult::ok(matches.join("\n"))
        }
    }

    fn file_delete(&self, args: &Value) -> ToolResult {
        let Some(path) = args.get("path").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'path'", None);
        };
        let full = match self.workspace.resolve_for_write(path) {
            Ok(p) => p,
            Err(e) => return ToolResult::err(e, None),
        };
        if !full.exists() {
            return ToolResult::err("file not found", None);
        }
        if full == self.workspace.root {
            return ToolResult::err("refusing to delete the workspace root", None);
        }
        let result = if full.is_dir() {
            fs::remove_dir_all(&full)
        } else {
            fs::remove_file(&full)
        };
        match result {
            Ok(()) => ToolResult::ok(format!("deleted {path}")),
            Err(e) => ToolResult::err(format!("delete failed: {e}"), None),
        }
    }

    fn shell(&self, args: &Value, abort: &dyn Fn() -> bool) -> ToolResult {
        let Some(command) = args.get("command").and_then(|v| v.as_str()) else {
            return ToolResult::err("missing 'command'", None);
        };
        let cwd = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
        let dir = if cwd.is_empty() {
            self.workspace.root.clone()
        } else {
            match self.workspace.resolve_existing(cwd) {
                Ok(p) if p.is_dir() => p,
                Ok(_) => return ToolResult::err("cwd is not a directory", None),
                Err(e) => return ToolResult::err(e, None),
            }
        };
        // Portable timeout: macOS/Windows may not ship coreutils `timeout`,
        // so enforce the deadline in-process while draining both pipes.
        // Windows has no `sh`; use the native command interpreter there.
        let mut cmd = if cfg!(windows) {
            Command::new(std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into()))
        } else {
            Command::new("sh")
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.raw_arg(format!("/C {command}"));
        }
        #[cfg(not(windows))]
        {
            cmd.arg("-c").arg(command);
        }
        let mut child = match cmd
            .current_dir(&dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => return ToolResult::err(format!("spawn failed: {e}"), None),
        };
        let stdout_reader = child.stdout.take().map(|mut pipe| {
            thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        });
        let stderr_reader = child.stderr.take().map(|mut pipe| {
            thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        });
        let deadline = Instant::now() + Duration::from_secs(SHELL_TIMEOUT_SECS);
        let mut timed_out = false;
        let mut aborted = false;
        let status = loop {
            if abort() {
                aborted = true;
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        timed_out = true;
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return ToolResult::err(format!("wait failed: {e}"), None),
            }
        };
        let stdout_bytes = stdout_reader
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let stderr_bytes = stderr_reader
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let mut combined = String::new();
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        if !stdout.is_empty() {
            combined.push_str(&stdout);
        }
        if !stderr.is_empty() {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str("[stderr] ");
            combined.push_str(&stderr);
        }
        let mut combined = self.workspace.redact_paths(&combined);
        if combined.len() > MAX_OUTPUT_BYTES {
            let end = safe_truncate_boundary(&combined, MAX_OUTPUT_BYTES);
            combined.truncate(end);
            combined.push_str("\n...output truncated...");
        }
        if aborted {
            return ToolResult::err(
                format!("command cancelled by user\n{combined}"),
                None,
            );
        }
        if timed_out {
            return ToolResult::err(
                format!("command timed out after {SHELL_TIMEOUT_SECS}s\n{combined}"),
                Some("use a shorter command or pass cwd to narrow the work"),
            );
        }
        if status.map(|s| s.success()).unwrap_or(false) {
            ToolResult::ok(combined)
        } else {
            let code = status
                .and_then(|s| s.code())
                .map(|c| c.to_string())
                .unwrap_or_else(|| "signal".into());
            ToolResult::err(
                format!("command exited with {code}\n{combined}"),
                Some("inspect stderr and retry with a corrected command"),
            )
        }
    }
}

pub fn shell_quote(input: &str) -> String {
    format!("'{}'", input.replace('\'', "'\\''"))
}

/// Largest byte index <= `max_bytes` that lies on a UTF-8 character boundary.
pub fn safe_truncate_boundary(input: &str, max_bytes: usize) -> usize {
    if input.len() <= max_bytes {
        return input.len();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    end
}

/// Guard against accidental huge durations in tests/usages (unused otherwise).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(SHELL_TIMEOUT_SECS);

/// Convert a parent-directory traversal check into a boolean helper for callers.
pub fn is_safe_relative(rel: &str) -> bool {
    !rel.split('/').any(|s| s == ".." || s.is_empty())
        && Path::new(rel)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
