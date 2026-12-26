//! AgentChat desktop core library.
//!
//! Contains everything that must be unit-testable without a Tauri runtime:
//! the protocol mirror, SQLite store, local tools, permissions, the local agent
//! engine, MCP client, computer-use abstraction, checkpoints and workspace
//! sync/scanner helpers.

pub mod checkpoint;
pub mod computer;
pub mod engine;
pub mod mcp;
pub mod permissions;
pub mod protocol;
pub mod store;
pub mod sync;
pub mod tools;

pub use permissions::{ApprovalDecision, EffectivePolicy, PermissionMode, PolicyCeiling, ToolCategory, ToolRequest};
pub use protocol::*;
pub use store::LocalStore;
pub use tools::{LocalToolExecutor, ToolResult, Workspace};
