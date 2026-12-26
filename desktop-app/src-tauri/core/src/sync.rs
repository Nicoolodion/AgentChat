//! Workspace manifest / hashing helpers shared by handoff and cloud staging.

use std::fs;
use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::protocol::{HandoffManifest, HandoffManifestFile};
use crate::tools::Workspace;

pub fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut file = fs::File::open(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    let digest = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok((total, digest))
}

pub fn guess_mime(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_string_lossy().to_lowercase();
    let mime = match ext.as_str() {
        "txt" | "md" | "log" | "csv" | "tsv" => "text/plain",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "html" | "htm" => "text/html",
        "xml" => "application/xml",
        "zip" => "application/zip",
        _ => return None,
    };
    Some(mime.to_string())
}

/// Build a recursive manifest of workspace files (symlinks skipped, temp
/// upload files ignored), sorted by relative path, capped by limits.
pub fn scan_workspace(
    workspace: &Workspace,
    max_files: usize,
    max_total_bytes: u64,
) -> Result<HandoffManifest, String> {
    let mut files: Vec<HandoffManifestFile> = Vec::new();
    let mut total: u64 = 0;
    let mut stack = vec![workspace.root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| format!("read_dir: {e}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(".upload-") && name.ends_with(".tmp") {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let rel = path
                .strip_prefix(&workspace.root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            let (size, sha) = sha256_file(&path)?;
            total = total.saturating_add(size);
            files.push(HandoffManifestFile {
                path: rel,
                size,
                sha256: Some(sha),
                mime_type: guess_mime(&path),
            });
            if files.len() > max_files {
                return Err(format!("workspace has more than {max_files} files"));
            }
            if total > max_total_bytes {
                return Err(format!("workspace exceeds {max_total_bytes} bytes"));
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(HandoffManifest {
        files,
        total_bytes: total,
        partial: None,
    })
}

/// Copy a list of relative paths from `src_workspace` into a staging transfer
/// directory, preserving relative paths and verifying SHA-256.
pub fn stage_files(
    src_workspace: &Workspace,
    dest_dir: &Path,
    paths: &[String],
) -> Result<Vec<HandoffManifestFile>, String> {
    fs::create_dir_all(dest_dir).map_err(|e| format!("create staging dir: {e}"))?;
    let mut out = Vec::new();
    for rel in paths {
        let full = src_workspace.resolve_existing(rel)?;
        if !full.is_file() {
            return Err(format!("{rel} is not a file"));
        }
        let (size, sha) = sha256_file(&full)?;
        let target = dest_dir.join(Workspace::safe_relative(rel)?);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(&full, &target).map_err(|e| format!("copy {rel}: {e}"))?;
        out.push(HandoffManifestFile {
            path: rel.clone(),
            size,
            sha256: Some(sha),
            mime_type: guess_mime(&full),
        });
    }
    Ok(out)
}

/// Copy handoff files into a local chat workspace, returning the manifest of
/// what was written. Paths are validated before writing.
pub fn import_handoff_files(
    staging_dir: &Path,
    dest_workspace: &Workspace,
    manifest: &HandoffManifest,
) -> Result<Vec<String>, String> {
    let staging_canon =
        fs::canonicalize(staging_dir).map_err(|e| format!("staging dir: {e}"))?;
    let mut written = Vec::new();
    for file in &manifest.files {
        let rel = Workspace::safe_relative(&file.path)?;
        let src = staging_dir.join(&rel);
        let meta = fs::symlink_metadata(&src)
            .map_err(|_| format!("missing handoff file {}", file.path))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!("missing handoff file {}", file.path));
        }
        let src_canon =
            fs::canonicalize(&src).map_err(|e| format!("handoff file {}: {e}", file.path))?;
        if !src_canon.starts_with(&staging_canon) {
            return Err(format!("handoff file {} escapes staging", file.path));
        }
        let (size, sha) = sha256_file(&src_canon)?;
        if size != file.size {
            return Err(format!("size mismatch for {}", file.path));
        }
        if let Some(expected) = &file.sha256 {
            if expected.to_lowercase() != sha {
                return Err(format!("sha256 mismatch for {}", file.path));
            }
        }
        let dst = dest_workspace.resolve_for_write(&file.path)?;
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(&src_canon, &dst).map_err(|e| format!("copy {}: {e}", file.path))?;
        written.push(file.path.clone());
    }
    Ok(written)
}
