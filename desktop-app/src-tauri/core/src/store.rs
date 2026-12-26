//! Local SQLite store for chats, transcripts, handoffs, cloud task links,
//! attachments metadata and key/value settings.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};

use crate::protocol::{
    HandoffManifest, HandoffSummary, Transcript, TranscriptFileRef, TranscriptMessage,
    TranscriptSegment, TranscriptToolCall, TranscriptUsage,
};

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // RFC3339-ish UTC timestamp without chrono.
    format_unix_iso(secs)
}

pub fn format_unix_iso(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn new_id(prefix: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_{millis:x}{n:x}")
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalChat {
    pub id: String,
    pub title: String,
    pub model: String,
    /// "local" | "mixed" | "cloud"
    pub mode: String,
    pub created_at: String,
    pub updated_at: String,
    pub cloud_chat_id: Option<String>,
    /// "local" | "on_cloud" | "migrating"
    pub owner_state: String,
    pub permission_mode: String,
    pub reasoning_effort: Option<String>,
    /// Custom agent bound to this chat (web UI agents are synced locally).
    pub custom_agent_id: Option<String>,
    /// Snapshot of the bound agent's extra system instructions.
    pub custom_agent_prompt: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMessage {
    pub id: String,
    pub chat_id: String,
    pub role: String,
    pub content: String,
    pub reasoning: Option<String>,
    pub reasoning_segments: Vec<TranscriptSegment>,
    pub content_segments: Vec<TranscriptSegment>,
    pub tool_payload: Option<String>,
    pub tool_calls: Vec<TranscriptToolCall>,
    pub usage: Option<TranscriptUsage>,
    pub hidden: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHandoffRecord {
    pub id: String,
    pub direction: String,
    pub local_chat_id: String,
    pub chat_id: Option<String>,
    pub status: String,
    pub idempotency_key: String,
    pub manifest: HandoffManifest,
    pub auto_continue: bool,
    pub resume_instruction: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCloudTaskRecord {
    pub task_id: String,
    pub parent_local_chat_id: String,
    pub title: Option<String>,
    pub status: String,
    pub cloud_chat_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSubagentRun {
    pub id: String,
    pub chat_id: String,
    pub parent_tool_call_id: String,
    pub prompt: String,
    pub status: String,
    pub events: Vec<serde_json::Value>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

pub struct LocalStore {
    conn: Connection,
    pub path: Option<PathBuf>,
}

impl LocalStore {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create db dir: {e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("open db: {e}"))?;
        let store = Self {
            conn,
            path: Some(path.to_path_buf()),
        };
        store.migrate()?;
        Ok(store)
    }

    pub fn in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("open memory db: {e}"))?;
        let store = Self { conn, path: None };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                r#"
                PRAGMA foreign_keys = ON;
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS chats (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    model TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'local',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    cloud_chat_id TEXT,
                    owner_state TEXT NOT NULL DEFAULT 'local',
                    permission_mode TEXT NOT NULL DEFAULT 'ask',
                    reasoning_effort TEXT,
                    archived INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    reasoning TEXT,
                    reasoning_segments TEXT,
                    content_segments TEXT,
                    tool_payload TEXT,
                    tool_calls TEXT,
                    usage TEXT,
                    hidden INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_messages_chat_created ON messages(chat_id, created_at);
                CREATE TABLE IF NOT EXISTS handoffs (
                    id TEXT PRIMARY KEY,
                    direction TEXT NOT NULL,
                    local_chat_id TEXT NOT NULL,
                    chat_id TEXT,
                    status TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    manifest_json TEXT NOT NULL,
                    auto_continue INTEGER NOT NULL DEFAULT 0,
                    resume_instruction TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(direction, local_chat_id, idempotency_key)
                );
                CREATE TABLE IF NOT EXISTS cloud_tasks (
                    task_id TEXT PRIMARY KEY,
                    parent_local_chat_id TEXT NOT NULL,
                    title TEXT,
                    status TEXT NOT NULL,
                    cloud_chat_id TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    error TEXT
                );
                CREATE TABLE IF NOT EXISTS kv (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS subagent_runs (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    parent_tool_call_id TEXT NOT NULL,
                    prompt TEXT NOT NULL,
                    status TEXT NOT NULL,
                    events_json TEXT,
                    result TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_subagent_runs_chat ON subagent_runs(chat_id, created_at);
                "#,
            )
            .map_err(|e| format!("migrate: {e}"))?;
        // Additive migrations for existing local databases.
        let _ = self.conn.execute(
            "ALTER TABLE chats ADD COLUMN custom_agent_id TEXT",
            [],
        );
        let _ = self.conn.execute(
            "ALTER TABLE chats ADD COLUMN custom_agent_prompt TEXT",
            [],
        );
        Ok(())
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|e| format!("set_meta: {e}"))?;
        Ok(())
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(|e| format!("get_meta: {e}"))
    }

    pub fn create_chat(
        &self,
        title: &str,
        model: &str,
        mode: &str,
        permission_mode: &str,
    ) -> Result<LocalChat, String> {
        let id = new_id("chat");
        let now = now_iso();
        let truncated: String = title.chars().take(80).collect();
        self.conn
            .execute(
                "INSERT INTO chats(id, title, model, mode, created_at, updated_at, permission_mode)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)",
                params![id, truncated, model, mode, now, permission_mode],
            )
            .map_err(|e| format!("create_chat: {e}"))?;
        self.get_chat(&id)?.ok_or_else(|| "chat not found after create".to_string())
    }

    pub fn get_chat(&self, id: &str) -> Result<Option<LocalChat>, String> {
        self.conn
            .query_row(
                "SELECT id, title, model, mode, created_at, updated_at, cloud_chat_id, owner_state, permission_mode, reasoning_effort,
                        custom_agent_id, custom_agent_prompt
                 FROM chats WHERE id = ?1",
                params![id],
                row_to_chat,
            )
            .optional()
            .map_err(|e| format!("get_chat: {e}"))
    }

    pub fn list_chats(&self, include_archived: bool) -> Result<Vec<LocalChat>, String> {
        let sql = if include_archived {
            "SELECT id, title, model, mode, created_at, updated_at, cloud_chat_id, owner_state, permission_mode, reasoning_effort,
                    custom_agent_id, custom_agent_prompt
             FROM chats ORDER BY updated_at DESC"
        } else {
            "SELECT id, title, model, mode, created_at, updated_at, cloud_chat_id, owner_state, permission_mode, reasoning_effort,
                    custom_agent_id, custom_agent_prompt
             FROM chats WHERE archived = 0 ORDER BY updated_at DESC"
        };
        let mut stmt = self.conn.prepare(sql).map_err(|e| format!("list_chats: {e}"))?;
        let rows = stmt
            .query_map([], row_to_chat)
            .map_err(|e| format!("list_chats: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| format!("list_chats row: {e}"))?);
        }
        Ok(out)
    }

    pub fn update_chat(
        &self,
        id: &str,
        title: Option<&str>,
        model: Option<&str>,
        mode: Option<&str>,
        owner_state: Option<&str>,
        cloud_chat_id: Option<Option<&str>>,
        permission_mode: Option<&str>,
        reasoning_effort: Option<Option<&str>>,
        custom_agent_id: Option<Option<&str>>,
        custom_agent_prompt: Option<Option<&str>>,
    ) -> Result<Option<LocalChat>, String> {
        let Some(mut chat) = self.get_chat(id)? else {
            return Ok(None);
        };
        if let Some(title) = title {
            chat.title = title.chars().take(80).collect();
        }
        if let Some(model) = model {
            chat.model = model.to_string();
        }
        if let Some(mode) = mode {
            chat.mode = mode.to_string();
        }
        if let Some(state) = owner_state {
            chat.owner_state = state.to_string();
        }
        if let Some(cloud) = cloud_chat_id {
            chat.cloud_chat_id = cloud.map(|s| s.to_string());
        }
        if let Some(perm) = permission_mode {
            chat.permission_mode = perm.to_string();
        }
        if let Some(effort) = reasoning_effort {
            chat.reasoning_effort = effort.map(|s| s.to_string());
        }
        if let Some(agent_id) = custom_agent_id {
            chat.custom_agent_id = agent_id.map(|s| s.to_string());
        }
        if let Some(agent_prompt) = custom_agent_prompt {
            chat.custom_agent_prompt = agent_prompt.map(|s| s.to_string());
        }
        chat.updated_at = now_iso();
        self.conn
            .execute(
                "UPDATE chats SET title=?2, model=?3, mode=?4, owner_state=?5, cloud_chat_id=?6,
                 permission_mode=?7, reasoning_effort=?8, custom_agent_id=?9, custom_agent_prompt=?10,
                 updated_at=?11 WHERE id=?1",
                params![
                    id,
                    chat.title,
                    chat.model,
                    chat.mode,
                    chat.owner_state,
                    chat.cloud_chat_id,
                    chat.permission_mode,
                    chat.reasoning_effort,
                    chat.custom_agent_id,
                    chat.custom_agent_prompt,
                    chat.updated_at
                ],
            )
            .map_err(|e| format!("update_chat: {e}"))?;
        self.get_chat(id)
    }

    pub fn delete_chat(&self, id: &str) -> Result<bool, String> {
        let n = self
            .conn
            .execute("DELETE FROM chats WHERE id = ?1", params![id])
            .map_err(|e| format!("delete_chat: {e}"))?;
        Ok(n > 0)
    }

    pub fn append_message(
        &self,
        chat_id: &str,
        role: &str,
        content: &str,
        reasoning: Option<&str>,
        reasoning_segments: &[TranscriptSegment],
        content_segments: &[TranscriptSegment],
        tool_payload: Option<&str>,
        tool_calls: &[TranscriptToolCall],
        usage: Option<&TranscriptUsage>,
        hidden: bool,
    ) -> Result<LocalMessage, String> {
        let id = new_id("msg");
        let now = now_iso();
        let rs = if reasoning_segments.is_empty() {
            None
        } else {
            Some(serde_json::to_string(reasoning_segments).map_err(|e| e.to_string())?)
        };
        let cs = if content_segments.is_empty() {
            None
        } else {
            Some(serde_json::to_string(content_segments).map_err(|e| e.to_string())?)
        };
        let tc = if tool_calls.is_empty() {
            None
        } else {
            Some(serde_json::to_string(tool_calls).map_err(|e| e.to_string())?)
        };
        let us = match usage {
            Some(u) => Some(serde_json::to_string(u).map_err(|e| e.to_string())?),
            None => None,
        };
        self.conn
            .execute(
                "INSERT INTO messages(id, chat_id, role, content, reasoning, reasoning_segments, content_segments,
                 tool_payload, tool_calls, usage, hidden, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                params![
                    id,
                    chat_id,
                    role,
                    content,
                    reasoning,
                    rs,
                    cs,
                    tool_payload,
                    tc,
                    us,
                    if hidden { 1 } else { 0 },
                    now
                ],
            )
            .map_err(|e| format!("append_message: {e}"))?;
        self.conn
            .execute(
                "UPDATE chats SET updated_at = ?2 WHERE id = ?1",
                params![chat_id, now],
            )
            .map_err(|e| format!("touch chat: {e}"))?;
        Ok(LocalMessage {
            id,
            chat_id: chat_id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            reasoning: reasoning.map(|s| s.to_string()),
            reasoning_segments: reasoning_segments.to_vec(),
            content_segments: content_segments.to_vec(),
            tool_payload: tool_payload.map(|s| s.to_string()),
            tool_calls: tool_calls.to_vec(),
            usage: usage.cloned(),
            hidden,
            created_at: now,
        })
    }

    pub fn is_chat_archived(&self, id: &str) -> Result<bool, String> {
        self.conn
            .query_row(
                "SELECT archived FROM chats WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| format!("is_chat_archived: {e}"))
            .map(|v| v.unwrap_or(0) != 0)
    }

    /// Replace all messages of a chat atomically, preserving original ids,
    /// metadata and insertion order.
    pub fn replace_messages(
        &self,
        chat_id: &str,
        messages: &[LocalMessage],
    ) -> Result<(), String> {
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| format!("replace_messages begin: {e}"))?;
        tx.execute("DELETE FROM messages WHERE chat_id = ?1", params![chat_id])
            .map_err(|e| format!("replace_messages delete: {e}"))?;
        for m in messages {
            let rs = if m.reasoning_segments.is_empty() {
                None
            } else {
                Some(
                    serde_json::to_string(&m.reasoning_segments)
                        .map_err(|e| e.to_string())?,
                )
            };
            let cs = if m.content_segments.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&m.content_segments).map_err(|e| e.to_string())?)
            };
            let tc = if m.tool_calls.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&m.tool_calls).map_err(|e| e.to_string())?)
            };
            let us = match &m.usage {
                Some(u) => Some(serde_json::to_string(u).map_err(|e| e.to_string())?),
                None => None,
            };
            tx.execute(
                "INSERT INTO messages(id, chat_id, role, content, reasoning, reasoning_segments, content_segments,
                 tool_payload, tool_calls, usage, hidden, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                params![
                    m.id,
                    chat_id,
                    m.role,
                    m.content,
                    m.reasoning,
                    rs,
                    cs,
                    m.tool_payload,
                    tc,
                    us,
                    if m.hidden { 1 } else { 0 },
                    m.created_at
                ],
            )
            .map_err(|e| format!("replace_messages insert: {e}"))?;
        }
        tx.execute(
            "UPDATE chats SET updated_at = ?2 WHERE id = ?1",
            params![chat_id, now_iso()],
        )
        .map_err(|e| format!("replace_messages touch chat: {e}"))?;
        tx.commit()
            .map_err(|e| format!("replace_messages commit: {e}"))?;
        Ok(())
    }

    pub fn list_messages(&self, chat_id: &str) -> Result<Vec<LocalMessage>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, chat_id, role, content, reasoning, reasoning_segments, content_segments,
                 tool_payload, tool_calls, usage, hidden, created_at
                 FROM messages WHERE chat_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| format!("list_messages: {e}"))?;
        let rows = stmt
            .query_map(params![chat_id], |row| {
                let rs: Option<String> = row.get(5)?;
                let cs: Option<String> = row.get(6)?;
                let tc: Option<String> = row.get(8)?;
                let us: Option<String> = row.get(9)?;
                Ok(LocalMessage {
                    id: row.get(0)?,
                    chat_id: row.get(1)?,
                    role: row.get(2)?,
                    content: row.get(3)?,
                    reasoning: row.get(4)?,
                    reasoning_segments: rs
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    content_segments: cs
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    tool_payload: row.get(7)?,
                    tool_calls: tc
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    usage: us.and_then(|s| serde_json::from_str(&s).ok()),
                    hidden: row.get::<_, i64>(10)? != 0,
                    created_at: row.get(11)?,
                })
            })
            .map_err(|e| format!("list_messages: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| format!("message row: {e}"))?);
        }
        Ok(out)
    }

    pub fn clear_messages(&self, chat_id: &str) -> Result<u64, String> {
        let n = self
            .conn
            .execute("DELETE FROM messages WHERE chat_id = ?1", params![chat_id])
            .map_err(|e| format!("clear_messages: {e}"))?;
        Ok(n as u64)
    }

    pub fn chat_transcript(
        &self,
        chat_id: &str,
        workspace_files: Vec<TranscriptFileRef>,
    ) -> Result<Transcript, String> {
        let chat = self
            .get_chat(chat_id)?
            .ok_or_else(|| "chat not found".to_string())?;
        let messages = self.list_messages(chat_id)?;
        let transcript_messages = messages
            .into_iter()
            .map(|m| TranscriptMessage {
                id: m.id,
                role: m.role,
                content: m.content,
                reasoning: m.reasoning,
                reasoning_segments: if m.reasoning_segments.is_empty() {
                    None
                } else {
                    Some(m.reasoning_segments)
                },
                content_segments: if m.content_segments.is_empty() {
                    None
                } else {
                    Some(m.content_segments)
                },
                tool_payload: m.tool_payload,
                tool_calls: if m.tool_calls.is_empty() {
                    None
                } else {
                    Some(m.tool_calls)
                },
                attachments: None,
                files: None,
                usage: m.usage,
                provider_model: None,
                ttft_ms: None,
                avg_tokens_per_second: None,
                hidden: if m.hidden { Some(true) } else { None },
                created_at: m.created_at,
            })
            .collect();
        Ok(Transcript {
            version: 1,
            chat_id: Some(chat.id),
            title: Some(chat.title),
            model: Some(chat.model),
            mode: Some(chat.mode),
            files: if workspace_files.is_empty() {
                None
            } else {
                Some(workspace_files)
            },
            messages: transcript_messages,
            exported_at: now_iso(),
            metadata: None,
        })
    }

    pub fn save_handoff(&self, record: &LocalHandoffRecord) -> Result<(), String> {
        let manifest = serde_json::to_string(&record.manifest).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO handoffs(id, direction, local_chat_id, chat_id, status, idempotency_key, manifest_json,
                 auto_continue, resume_instruction, error, created_at, updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
                 ON CONFLICT(id) DO UPDATE SET chat_id=excluded.chat_id, status=excluded.status,
                 manifest_json=excluded.manifest_json, error=excluded.error, updated_at=excluded.updated_at",
                params![
                    record.id,
                    record.direction,
                    record.local_chat_id,
                    record.chat_id,
                    record.status,
                    record.idempotency_key,
                    manifest,
                    if record.auto_continue { 1 } else { 0 },
                    record.resume_instruction,
                    record.error,
                    record.created_at,
                    record.updated_at
                ],
            )
            .map_err(|e| format!("save_handoff: {e}"))?;
        Ok(())
    }

    pub fn list_handoffs(&self, local_chat_id: Option<&str>) -> Result<Vec<LocalHandoffRecord>, String> {
        let map = |row: &rusqlite::Row<'_>| -> rusqlite::Result<LocalHandoffRecord> {
            let manifest_json: String = row.get(6)?;
            Ok(LocalHandoffRecord {
                id: row.get(0)?,
                direction: row.get(1)?,
                local_chat_id: row.get(2)?,
                chat_id: row.get(3)?,
                status: row.get(4)?,
                idempotency_key: row.get(5)?,
                manifest: serde_json::from_str(&manifest_json).unwrap_or(HandoffManifest {
                    files: vec![],
                    total_bytes: 0,
                    partial: None,
                }),
                auto_continue: row.get::<_, i64>(7)? != 0,
                resume_instruction: row.get(8)?,
                error: row.get(9)?,
                created_at: row.get(10)?,
                updated_at: row.get(11)?,
            })
        };
        let mut out = Vec::new();
        if let Some(chat_id) = local_chat_id {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, direction, local_chat_id, chat_id, status, idempotency_key, manifest_json,
                     auto_continue, resume_instruction, error, created_at, updated_at
                     FROM handoffs WHERE local_chat_id = ?1 ORDER BY created_at ASC",
                )
                .map_err(|e| format!("list_handoffs: {e}"))?;
            for row in stmt.query_map(params![chat_id], map).map_err(|e| e.to_string())? {
                out.push(row.map_err(|e| e.to_string())?);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT id, direction, local_chat_id, chat_id, status, idempotency_key, manifest_json,
                     auto_continue, resume_instruction, error, created_at, updated_at
                     FROM handoffs ORDER BY created_at ASC",
                )
                .map_err(|e| format!("list_handoffs: {e}"))?;
            for row in stmt.query_map([], map).map_err(|e| e.to_string())? {
                out.push(row.map_err(|e| e.to_string())?);
            }
        }
        Ok(out)
    }

    pub fn upsert_cloud_task(&self, record: &LocalCloudTaskRecord) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO cloud_tasks(task_id, parent_local_chat_id, title, status, cloud_chat_id, created_at, updated_at, error)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
                 ON CONFLICT(task_id) DO UPDATE SET title=excluded.title, status=excluded.status,
                 cloud_chat_id=excluded.cloud_chat_id, updated_at=excluded.updated_at, error=excluded.error",
                params![
                    record.task_id,
                    record.parent_local_chat_id,
                    record.title,
                    record.status,
                    record.cloud_chat_id,
                    record.created_at,
                    record.updated_at,
                    record.error
                ],
            )
            .map_err(|e| format!("upsert_cloud_task: {e}"))?;
        Ok(())
    }

    pub fn list_cloud_tasks(&self) -> Result<Vec<LocalCloudTaskRecord>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT task_id, parent_local_chat_id, title, status, cloud_chat_id, created_at, updated_at, error
                 FROM cloud_tasks ORDER BY created_at DESC",
            )
            .map_err(|e| format!("list_cloud_tasks: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(LocalCloudTaskRecord {
                    task_id: row.get(0)?,
                    parent_local_chat_id: row.get(1)?,
                    title: row.get(2)?,
                    status: row.get(3)?,
                    cloud_chat_id: row.get(4)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                    error: row.get(7)?,
                })
            })
            .map_err(|e| format!("list_cloud_tasks: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn event_cursor(&self, key: &str) -> Result<i64, String> {
        self.conn
            .query_row("SELECT value FROM kv WHERE key = ?1", params![key], |row| {
                let v: String = row.get(0)?;
                Ok(v.parse::<i64>().unwrap_or(0))
            })
            .optional()
            .map_err(|e| format!("event_cursor: {e}"))
            .map(|v| v.unwrap_or(0))
    }

    pub fn set_event_cursor(&self, key: &str, value: i64) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO kv(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value
                 WHERE CAST(excluded.value AS INTEGER) > CAST(kv.value AS INTEGER)",
                params![key, value.to_string()],
            )
            .map_err(|e| format!("set_event_cursor: {e}"))?;
        Ok(())
    }

    pub fn kv_get(&self, key: &str) -> Result<Option<String>, String> {
        self.conn
            .query_row(
                "SELECT value FROM kv WHERE key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("kv_get: {e}"))
    }

    pub fn kv_set(&self, key: &str, value: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO kv(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|e| format!("kv_set: {e}"))?;
        Ok(())
    }

    /// Atomically claim a key; returns true only for the first caller.
    pub fn consume_kv(&self, key: &str, value: &str) -> Result<bool, String> {
        let changed = self
            .conn
            .execute(
                "INSERT OR IGNORE INTO kv(key, value) VALUES (?1, ?2)",
                params![key, value],
            )
            .map_err(|e| format!("consume_kv: {e}"))?;
        Ok(changed > 0)
    }

    pub fn create_subagent_run(
        &self,
        id: &str,
        chat_id: &str,
        parent_tool_call_id: &str,
        prompt: &str,
    ) -> Result<(), String> {
        let now = now_iso();
        self.conn
            .execute(
                "INSERT INTO subagent_runs(id, chat_id, parent_tool_call_id, prompt, status, events_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'running', '[]', ?5, ?5)",
                params![id, chat_id, parent_tool_call_id, prompt, now],
            )
            .map_err(|e| format!("create_subagent_run: {e}"))?;
        Ok(())
    }

    pub fn finish_subagent_run(
        &self,
        id: &str,
        status: &str,
        events: &[serde_json::Value],
        result: Option<&str>,
        error: Option<&str>,
    ) -> Result<(), String> {
        let events_json = serde_json::to_string(events).map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "UPDATE subagent_runs SET status=?2, events_json=?3, result=?4, error=?5, updated_at=?6 WHERE id=?1",
                params![id, status, events_json, result, error, now_iso()],
            )
            .map_err(|e| format!("finish_subagent_run: {e}"))?;
        Ok(())
    }

    pub fn list_subagent_runs(&self, chat_id: &str) -> Result<Vec<LocalSubagentRun>, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, chat_id, parent_tool_call_id, prompt, status, events_json, result, error, created_at, updated_at
                 FROM subagent_runs WHERE chat_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| format!("list_subagent_runs: {e}"))?;
        let rows = stmt
            .query_map(params![chat_id], |row| {
                let events_json: Option<String> = row.get(5)?;
                Ok(LocalSubagentRun {
                    id: row.get(0)?,
                    chat_id: row.get(1)?,
                    parent_tool_call_id: row.get(2)?,
                    prompt: row.get(3)?,
                    status: row.get(4)?,
                    events: events_json
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default(),
                    result: row.get(6)?,
                    error: row.get(7)?,
                    created_at: row.get(8)?,
                    updated_at: row.get(9)?,
                })
            })
            .map_err(|e| format!("list_subagent_runs: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }
}

fn row_to_chat(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalChat> {
    Ok(LocalChat {
        id: row.get(0)?,
        title: row.get(1)?,
        model: row.get(2)?,
        mode: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        cloud_chat_id: row.get(6)?,
        owner_state: row.get(7)?,
        permission_mode: row.get(8)?,
        reasoning_effort: row.get(9)?,
        custom_agent_id: row.get(10)?,
        custom_agent_prompt: row.get(11)?,
    })
}

/// Convert a stored handoff record to the protocol summary (manifest included).
pub fn handoff_record_summary(record: &LocalHandoffRecord) -> HandoffSummary {
    HandoffSummary {
        id: record.id.clone(),
        direction: record.direction.clone(),
        local_chat_id: record.local_chat_id.clone(),
        chat_id: record.chat_id.clone(),
        status: record.status.clone(),
        auto_continue: record.auto_continue,
        manifest: record.manifest.clone(),
        total_bytes: record.manifest.total_bytes,
        file_count: record.manifest.files.len() as u32,
        lease_expires_at: record.updated_at.clone(),
        expires_at: record.updated_at.clone(),
        created_at: record.created_at.clone(),
        completed_at: if record.status == "completed" {
            Some(record.updated_at.clone())
        } else {
            None
        },
        error: record.error.clone(),
    }
}
