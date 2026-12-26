//! Workspace checkpoints (snapshot before a local turn + restore on demand).

use std::fs;
use std::path::{Path, PathBuf};

use crate::store::now_iso;
use crate::tools::Workspace;

pub struct CheckpointStore {
    pub base_dir: PathBuf,
}

impl CheckpointStore {
    pub fn new(base_dir: impl Into<PathBuf>) -> Result<Self, String> {
        let base_dir = base_dir.into();
        fs::create_dir_all(&base_dir).map_err(|e| format!("checkpoint dir: {e}"))?;
        Ok(Self { base_dir })
    }

    fn chat_dir(&self, chat_id: &str) -> PathBuf {
        self.base_dir.join(chat_id)
    }

    /// Snapshot the workspace into a new timestamped checkpoint directory.
    pub fn create(&self, chat_id: &str, workspace: &Workspace) -> Result<String, String> {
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
        Ok(target
            .strip_prefix(&self.base_dir)
            .unwrap_or(&target)
            .to_string_lossy()
            .replace('\\', "/"))
    }

    pub fn list(&self, chat_id: &str) -> Result<Vec<String>, String> {
        let dir = self.chat_dir(chat_id);
        if !dir.exists() {
            return Ok(vec![]);
        }
        let mut out = Vec::new();
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
            let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if meta.is_dir() && !meta.file_type().is_symlink() {
                out.push(
                    entry
                        .path()
                        .strip_prefix(&self.base_dir)
                        .unwrap_or(&entry.path())
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            }
        }
        out.sort();
        out.reverse(); // newest-ish first (timestamp sortable)
        Ok(out)
    }

    /// Restore a checkpoint into the workspace (current workspace contents are
    /// replaced).
    pub fn restore(&self, workspace: &Workspace, checkpoint: &str) -> Result<(), String> {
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
        workspace.clear_contents()?;
        copy_tree(&src_canon, &workspace.root)?;
        Ok(())
    }
}

fn copy_tree(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {e}", dest.display()))?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let from = entry.path();
        if from.is_symlink() {
            continue;
        }
        let to = dest.join(entry.file_name());
        if from.is_dir() {
            copy_tree(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| format!("copy {}: {e}", from.display()))?;
        }
    }
    Ok(())
}
