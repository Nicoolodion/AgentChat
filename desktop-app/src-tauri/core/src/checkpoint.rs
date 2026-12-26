//! Workspace + transcript checkpoints (snapshot before a local turn + restore on demand).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::store::{format_unix_iso, now_iso, LocalMessage};
use crate::tools::Workspace;

pub const CHECKPOINT_META_FILE: &str = "checkpoint.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointInfo {
    pub id: String,
    pub created_at: String,
    pub message_count: Option<usize>,
    pub legacy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointMeta {
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    message_count: usize,
    #[serde(default)]
    messages: Vec<LocalMessage>,
}

#[derive(Debug, Clone)]
pub struct CheckpointRestore {
    pub legacy: bool,
    pub messages: Option<Vec<LocalMessage>>,
}

pub struct CheckpointStore {
    pub base_dir: PathBuf,
}

impl CheckpointStore {
    pub fn new(base_dir: impl Into<PathBuf>) -> Result<Self, String> {
        let base_dir = base_dir.into();
        fs::create_dir_all(&base_dir).map_err(|e| format!("checkpoint dir: {e}"))?;
        // Canonicalize the store root once so every id path (created or listed
        // via read_dir / canonicalize) shares the same prefix on Windows too.
        let base_dir = fs::canonicalize(&base_dir).map_err(|e| format!("checkpoint dir: {e}"))?;
        Ok(Self { base_dir })
    }

    fn chat_dir(&self, chat_id: &str) -> PathBuf {
        self.base_dir.join(chat_id)
    }

    fn relative_id(&self, path: &Path) -> String {
        path.strip_prefix(&self.base_dir)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    }

    fn read_info(&self, dir: &Path) -> Result<CheckpointInfo, String> {
        let id = self.relative_id(dir);
        let meta_path = dir.join(CHECKPOINT_META_FILE);
        if meta_path.is_file() {
            let text = fs::read_to_string(&meta_path)
                .map_err(|e| format!("read checkpoint metadata: {e}"))?;
            let meta: CheckpointMeta = serde_json::from_str(&text)
                .map_err(|e| format!("parse checkpoint metadata: {e}"))?;
            return Ok(CheckpointInfo {
                id,
                created_at: if meta.created_at.trim().is_empty() {
                    now_iso()
                } else {
                    meta.created_at
                },
                message_count: Some(meta.message_count),
                legacy: false,
            });
        }
        let created_at = fs::metadata(dir)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| format_unix_iso(d.as_secs()))
            .unwrap_or_else(now_iso);
        Ok(CheckpointInfo {
            id,
            created_at,
            message_count: None,
            legacy: true,
        })
    }

    fn read_meta(&self, dir: &Path) -> Result<Option<CheckpointMeta>, String> {
        let meta_path = dir.join(CHECKPOINT_META_FILE);
        if !meta_path.is_file() {
            return Ok(None);
        }
        let text = fs::read_to_string(&meta_path)
            .map_err(|e| format!("read checkpoint metadata: {e}"))?;
        let meta: CheckpointMeta = serde_json::from_str(&text)
            .map_err(|e| format!("parse checkpoint metadata: {e}"))?;
        Ok(Some(meta))
    }

    /// Snapshot the workspace and chat messages into a new timestamped
    /// checkpoint directory.
    pub fn create(
        &self,
        chat_id: &str,
        workspace: &Workspace,
        messages: &[LocalMessage],
    ) -> Result<String, String> {
        let dir = self.chat_dir(chat_id);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stamp = now_iso().replace([':', '.'], "-");
        let target = dir.join(format!("cp-{stamp}"));
        let mut n = 1;
        let mut target = target;
        while target.exists() {
            target = dir.join(format!("cp-{stamp}-{n}"));
            n += 1;
        }
        copy_tree(&workspace.root, &target)?;
        let meta = CheckpointMeta {
            created_at: now_iso(),
            message_count: messages.len(),
            messages: messages.to_vec(),
        };
        let meta_json =
            serde_json::to_string_pretty(&meta).map_err(|e| format!("checkpoint metadata: {e}"))?;
        if let Err(e) = fs::write(target.join(CHECKPOINT_META_FILE), meta_json) {
            let _ = fs::remove_dir_all(&target);
            return Err(format!("write checkpoint metadata: {e}"));
        }
        Ok(self.relative_id(&target))
    }

    pub fn list(&self, chat_id: &str) -> Result<Vec<CheckpointInfo>, String> {
        let dir = self.chat_dir(chat_id);
        if !dir.exists() {
            return Ok(vec![]);
        }
        let mut out = Vec::new();
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
            let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if meta.is_dir() && !meta.file_type().is_symlink() {
                out.push(self.read_info(&entry.path())?);
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out.reverse(); // newest-ish first (timestamp sortable)
        Ok(out)
    }

    pub fn info(&self, checkpoint: &str) -> Result<CheckpointInfo, String> {
        let rel = Workspace::safe_relative(checkpoint)?;
        let base_canon = fs::canonicalize(&self.base_dir).map_err(|e| e.to_string())?;
        let src = self.base_dir.join(rel);
        if !src.is_dir() {
            return Err("checkpoint not found".into());
        }
        let src_canon = fs::canonicalize(&src).map_err(|e| e.to_string())?;
        if !src_canon.starts_with(&base_canon) {
            return Err("checkpoint escapes the checkpoint store".into());
        }
        self.read_info(&src_canon)
    }

    /// Restore a checkpoint into the workspace (current workspace contents are
    /// replaced safely via staging + backup). Returns the stored message
    /// snapshot when the checkpoint has metadata; legacy workspace-only
    /// checkpoints return `legacy: true` and no messages.
    pub fn restore(
        &self,
        workspace: &Workspace,
        checkpoint: &str,
    ) -> Result<CheckpointRestore, String> {
        let rel = Workspace::safe_relative(checkpoint)?;
        let base_canon = fs::canonicalize(&self.base_dir).map_err(|e| e.to_string())?;
        let src = self.base_dir.join(rel);
        if !src.is_dir() {
            return Err("checkpoint not found".into());
        }
        let src_canon = fs::canonicalize(&src).map_err(|e| e.to_string())?;
        if !src_canon.starts_with(&base_canon) {
            return Err("checkpoint escapes the checkpoint store".into());
        }
        let meta = self.read_meta(&src_canon)?;
        restore_workspace_safely(&src_canon, workspace)?;
        Ok(CheckpointRestore {
            legacy: meta.is_none(),
            messages: meta.map(|m| m.messages),
        })
    }
}

fn restore_workspace_safely(src: &Path, workspace: &Workspace) -> Result<(), String> {
    let staging = temp_sibling(&workspace.root, "restore-staging")?;
    if let Err(e) = copy_tree_filtered(src, &staging, &[CHECKPOINT_META_FILE]) {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    let backup = temp_sibling(&workspace.root, "restore-backup")?;
    if let Err(e) = copy_tree(&workspace.root, &backup) {
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_dir_all(&backup);
        return Err(e);
    }
    let result = (|| -> Result<(), String> {
        workspace.clear_contents()?;
        copy_tree(&staging, &workspace.root)?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = workspace.clear_contents();
        let _ = copy_tree(&backup, &workspace.root);
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_dir_all(&backup);
        return Err(e);
    }
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&backup);
    Ok(())
}

fn temp_sibling(workspace_root: &Path, label: &str) -> Result<PathBuf, String> {
    let parent = workspace_root
        .parent()
        .ok_or_else(|| "workspace has no parent directory".to_string())?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = parent.join(format!(
        ".agentchat-{label}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).map_err(|e| format!("create staging dir: {e}"))?;
    Ok(dir)
}

fn copy_tree(src: &Path, dest: &Path) -> Result<(), String> {
    copy_tree_filtered(src, dest, &[])
}

fn copy_tree_filtered(src: &Path, dest: &Path, skip_root_names: &[&str]) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {e}", dest.display()))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let from = entry.path();
        if from.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if from.parent() == Some(src) && skip_root_names.contains(&name.as_str()) {
            continue;
        }
        let to = dest.join(entry.file_name());
        if from.is_dir() {
            copy_tree_filtered(&from, &to, &[])?;
        } else {
            fs::copy(&from, &to).map_err(|e| format!("copy {}: {e}", from.display()))?;
        }
    }
    Ok(())
}
