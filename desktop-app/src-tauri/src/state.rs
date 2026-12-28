use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use agentchat_core::mcp::{McpClient, McpServerConfig};
use agentchat_core::permissions::ApprovalDecision;
use agentchat_core::store::LocalStore;

pub const APP_VERSION: &str = "0.1.1";
pub const KEYSERVICE: &str = "agentchat-desktop";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    /// "dark" | "light" | "system"
    pub theme: String,
    /// "minimal" | "classic" | "glass" | "compact" | "editorial"
    #[serde(default = "default_ui_style")]
    pub ui_style: String,
    /// Collapse tool calls into a single expandable activity block.
    #[serde(default = "default_true")]
    pub collapse_tool_calls: bool,
    /// "local" | "mixed" | "cloud"
    pub default_mode: String,
    pub default_model: String,
    pub reasoning_effort: String,
    pub permission_mode: String,
    pub base_url: String,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerConfig>,
    #[serde(default)]
    pub computer_use_consent: bool,
    #[serde(default = "default_true")]
    pub show_reasoning: bool,
    #[serde(default = "default_true")]
    pub auto_title: bool,
    pub install_id: String,
    pub device_name: String,
    /// Optional one-time legacy mobile token import.
    #[serde(default)]
    pub imported_mobile_token: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_ui_style() -> String {
    "minimal".into()
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            theme: "dark".into(),
            ui_style: default_ui_style(),
            collapse_tool_calls: true,
            default_mode: "local".into(),
            default_model: String::new(),
            reasoning_effort: "medium".into(),
            permission_mode: "ask".into(),
            base_url: String::new(),
            mcp_servers: Vec::new(),
            computer_use_consent: false,
            show_reasoning: true,
            auto_title: true,
            install_id: String::new(),
            device_name: hostname(),
            imported_mobile_token: None,
        }
    }
}

pub fn hostname() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Desktop".into())
}

pub fn platform_name() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "other"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAuth {
    pub base_url: String,
    pub access_token: String,
    pub refresh_token: String,
    pub access_expires_at: String,
    pub refresh_expires_at: String,
    pub user_id: String,
    pub username: String,
    pub is_admin: bool,
    pub device_id: String,
    pub install_id: String,
    pub device_name: String,
    pub app_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CachedBootstrap {
    pub policy: Option<agentchat_core::protocol::DesktopPolicy>,
    pub capabilities: Option<agentchat_core::protocol::NativeCapabilities>,
    pub default_model: Option<String>,
    pub title_model: Option<String>,
    pub allowed_modes: Option<Vec<String>>,
    pub min_app_version: Option<String>,
}

pub struct RunControl {
    pub abort: Arc<AtomicBool>,
    pub approvals: Arc<Mutex<HashMap<String, std::sync::mpsc::Sender<ApprovalDecision>>>>,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub store: Arc<Mutex<LocalStore>>,
    pub settings: Arc<Mutex<DesktopSettings>>,
    pub auth: Arc<Mutex<Option<StoredAuth>>>,
    /// Last observed mtime of auth.json so external rotations (e.g. live-cli)
    /// are picked up instead of replaying a stale single-use refresh token.
    pub auth_mtime: Arc<Mutex<Option<std::time::SystemTime>>>,
    pub bootstrap: Arc<Mutex<CachedBootstrap>>,
    pub runs: Arc<Mutex<HashMap<String, RunControl>>>,
    pub sse_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    pub mcp: Arc<Mutex<HashMap<String, Arc<Mutex<McpClient>>>>>,
    /// Serializes refresh-token rotation: server refresh tokens are single-use
    /// and concurrent replays revoke the whole device.
    pub refresh_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AppState {
    pub fn init(data_dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
        std::fs::create_dir_all(data_dir.join("workspaces")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(data_dir.join("checkpoints")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(data_dir.join("handoff-staging")).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(data_dir.join("logs")).map_err(|e| e.to_string())?;
        let store_path = data_dir.join("local.db");
        let store = LocalStore::open(&store_path)?;

        let settings = load_settings(&data_dir);
        let saved = load_file_json::<StoredAuth>(&data_dir.join("auth.json"));
        let auth_mtime = std::fs::metadata(data_dir.join("auth.json"))
            .and_then(|m| m.modified())
            .ok();
        let bootstrap = load_file_json::<CachedBootstrap>(&data_dir.join("bootstrap.json"))
            .unwrap_or_default();

        Ok(Self {
            data_dir,
            store: Arc::new(Mutex::new(store)),
            settings: Arc::new(Mutex::new(settings)),
            auth: Arc::new(Mutex::new(saved)),
            auth_mtime: Arc::new(Mutex::new(auth_mtime)),
            bootstrap: Arc::new(Mutex::new(bootstrap)),
            runs: Arc::new(Mutex::new(HashMap::new())),
            sse_cancels: Arc::new(Mutex::new(HashMap::new())),
            mcp: Arc::new(Mutex::new(HashMap::new())),
            refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    pub fn workspace_dir(&self, chat_id: &str) -> PathBuf {
        self.data_dir.join("workspaces").join(chat_id)
    }

    pub fn handoff_dir(&self, handoff_id: &str) -> PathBuf {
        self.data_dir.join("handoff-staging").join(handoff_id)
    }

    pub fn settings_snapshot(&self) -> DesktopSettings {
        self.settings.lock().unwrap().clone()
    }

    pub fn persist_settings(&self, next: &DesktopSettings) -> Result<(), String> {
        let path = self.data_dir.join("settings.json");
        write_file_json(&path, next)?;
        *self.settings.lock().unwrap() = next.clone();
        Ok(())
    }

    /// Reload auth.json when it changed on disk outside this process (for
    /// example a live-cli run rotating the single-use refresh token). Without
    /// this, the desktop app's cached copy would replay the stale token and the
    /// server would revoke the device.
    pub fn sync_auth_from_disk(&self) {
        let path = self.data_dir.join("auth.json");
        let stamp = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        let mut stored_stamp = self.auth_mtime.lock().unwrap();
        if *stored_stamp == stamp {
            return;
        }
        if stamp.is_some() {
            let Some(loaded) = load_file_json::<StoredAuth>(&path) else {
                // Atomic writes should never expose partial JSON, but if we
                // catch one, retry on the next call instead of marking it seen.
                return;
            };
            *stored_stamp = stamp;
            *self.auth.lock().unwrap() = Some(loaded);
        } else {
            *stored_stamp = None;
            *self.auth.lock().unwrap() = None;
        }
    }

    pub fn save_auth(&self, auth: Option<&StoredAuth>) -> Result<(), String> {
        let path = self.data_dir.join("auth.json");
        match auth {
            Some(a) => {
                write_file_json(&path, a)?;
                *self.auth.lock().unwrap() = Some(a.clone());
                *self.auth_mtime.lock().unwrap() = std::fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok();
                // Best-effort OS keychain mirror of the refresh token.
                if let Ok(entry) = keyring::Entry::new(KEYSERVICE, &format!("refresh:{}", a.device_id)) {
                    let _ = entry.set_password(&a.refresh_token);
                }
            }
            None => {
                let _ = std::fs::remove_file(&path);
                *self.auth.lock().unwrap() = None;
                *self.auth_mtime.lock().unwrap() = None;
            }
        }
        Ok(())
    }

    pub fn save_bootstrap(&self, b: CachedBootstrap) -> Result<(), String> {
        write_file_json(&self.data_dir.join("bootstrap.json"), &b)?;
        *self.bootstrap.lock().unwrap() = b;
        Ok(())
    }
}

pub fn load_settings(data_dir: &std::path::Path) -> DesktopSettings {
    let path = data_dir.join("settings.json");
    let mut settings = load_file_json::<DesktopSettings>(&path).unwrap_or_default();
    if settings.install_id.trim().is_empty() {
        settings.install_id = uuid::Uuid::new_v4().to_string();
    }
    if settings.device_name.trim().is_empty() {
        settings.device_name = hostname();
    }
    settings
}

pub fn load_file_json<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_file_json<T: Serialize>(path: &std::path::Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp = path.with_file_name(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, text).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("rename: {e}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_auth(refresh: &str) -> StoredAuth {
        StoredAuth {
            base_url: "http://127.0.0.1:9".into(),
            access_token: format!("access-{refresh}"),
            refresh_token: refresh.into(),
            access_expires_at: "2099-01-01T00:00:00.000Z".into(),
            refresh_expires_at: "2099-01-01T00:00:00.000Z".into(),
            user_id: "u1".into(),
            username: "tester".into(),
            is_admin: false,
            device_id: "d1".into(),
            install_id: "i1".into(),
            device_name: "test".into(),
            app_version: "test".into(),
        }
    }

    #[test]
    fn sync_auth_reloads_external_rotation_and_removal() {
        let dir = std::env::temp_dir().join(format!("agentchat-auth-sync-{}", uuid::Uuid::new_v4()));
        let state = AppState::init(dir.clone()).unwrap();
        let path = dir.join("auth.json");

        write_file_json(&path, &sample_auth("first-refresh")).unwrap();
        state.sync_auth_from_disk();
        let loaded = state.auth.lock().unwrap().clone().unwrap();
        assert_eq!(loaded.refresh_token, "first-refresh");

        std::thread::sleep(std::time::Duration::from_millis(20));
        write_file_json(&path, &sample_auth("second-refresh")).unwrap();
        state.sync_auth_from_disk();
        let loaded = state.auth.lock().unwrap().clone().unwrap();
        assert_eq!(loaded.refresh_token, "second-refresh");

        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::remove_file(&path).unwrap();
        state.sync_auth_from_disk();
        assert!(state.auth.lock().unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
