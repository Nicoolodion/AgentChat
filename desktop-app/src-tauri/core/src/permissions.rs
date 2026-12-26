//! Desktop permission modes + server-policy ceiling + approval bookkeeping.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::protocol::DesktopPolicy;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    /// Ask before any non-read action.
    Ask,
    /// Auto-approve edits inside the workspace; shell/network still ask.
    AcceptEdits,
    /// Read-only planning; all writes/shell/network denied.
    Plan,
    /// Auto-approve everything the ceiling allows.
    FullAccess,
}

impl PermissionMode {
    pub fn parse(value: &str) -> Self {
        match value {
            "accept_edits" => Self::AcceptEdits,
            "plan" => Self::Plan,
            "full_access" => Self::FullAccess,
            _ => Self::Ask,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::AcceptEdits => "accept_edits",
            Self::Plan => "plan",
            Self::FullAccess => "full_access",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolCategory {
    ReadOnly,
    WorkspaceWrite,
    Shell,
    Network,
    ComputerUse,
    Mcp,
    Subagent,
    Cloud,
    ExternalSideEffect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolRequest {
    pub tool_name: String,
    pub category: ToolCategory,
    pub description: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub side_effects: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyCeiling {
    pub allow_full_access: bool,
    pub allow_mcp: bool,
    pub allow_subagents: bool,
    pub require_computer_use_grant: bool,
    pub allow_cloud_tasks: bool,
    pub allow_agent_initiated_migration: bool,
    pub allow_computer_use: bool,
    pub allow_automatic_continuation: bool,
    pub max_subagent_parallelism: u32,
}

impl Default for PolicyCeiling {
    fn default() -> Self {
        Self {
            allow_full_access: true,
            allow_mcp: true,
            allow_subagents: true,
            require_computer_use_grant: true,
            allow_cloud_tasks: true,
            allow_agent_initiated_migration: true,
            allow_computer_use: true,
            allow_automatic_continuation: true,
            max_subagent_parallelism: 3,
        }
    }
}

impl From<&DesktopPolicy> for PolicyCeiling {
    fn from(policy: &DesktopPolicy) -> Self {
        Self {
            allow_full_access: policy.allow_full_access,
            allow_mcp: policy.allow_mcp,
            allow_subagents: policy.allow_subagents,
            require_computer_use_grant: policy.require_computer_use_grant,
            allow_cloud_tasks: policy.allow_cloud_tasks,
            allow_agent_initiated_migration: policy.allow_agent_initiated_migration,
            allow_computer_use: policy.allow_computer_use,
            allow_automatic_continuation: policy.allow_automatic_continuation,
            max_subagent_parallelism: policy.max_subagent_parallelism,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionOutcome {
    Allowed,
    NeedsApproval { reason: String },
    Denied { reason: String },
}

pub struct EffectivePolicy {
    pub mode: PermissionMode,
    pub ceiling: PolicyCeiling,
    pub computer_use_granted: bool,
    pub session_allowed: HashSet<String>,
}

impl EffectivePolicy {
    pub fn new(mode: PermissionMode, ceiling: PolicyCeiling) -> Self {
        Self {
            mode,
            ceiling,
            computer_use_granted: false,
            session_allowed: HashSet::new(),
        }
    }

    pub fn grant_computer_use(&mut self) {
        self.computer_use_granted = true;
    }

    pub fn revoke_computer_use(&mut self) {
        self.computer_use_granted = false;
    }

    pub fn allow_for_session(&mut self, tool_name: &str) {
        self.session_allowed.insert(tool_name.to_string());
    }

    pub fn clear_session_allows(&mut self) {
        self.session_allowed.clear();
    }

    /// Whether FullAccess is effective (ceiling allows it and it was requested).
    pub fn effective_mode(&self) -> PermissionMode {
        match self.mode {
            PermissionMode::FullAccess if !self.ceiling.allow_full_access => PermissionMode::Ask,
            other => other,
        }
    }

    pub fn check(&self, request: &ToolRequest) -> PermissionOutcome {
        // Ceiling hard limits first.
        match request.category {
            ToolCategory::Mcp if !self.ceiling.allow_mcp => {
                return PermissionOutcome::Denied {
                    reason: "MCP servers are disabled by the administrator policy.".into(),
                }
            }
            ToolCategory::Subagent if !self.ceiling.allow_subagents => {
                return PermissionOutcome::Denied {
                    reason: "Subagents are disabled by the administrator policy.".into(),
                }
            }
            ToolCategory::ComputerUse => {
                if !self.ceiling.allow_computer_use {
                    return PermissionOutcome::Denied {
                        reason: "Computer use is disabled by the administrator policy.".into(),
                    };
                }
                if self.ceiling.require_computer_use_grant && !self.computer_use_granted {
                    return PermissionOutcome::NeedsApproval {
                        reason: "Computer use requires an explicit grant in this session.".into(),
                    };
                }
            }
            _ => {}
        }
        if request.tool_name == "cloud_create_task" && !self.ceiling.allow_cloud_tasks {
            return PermissionOutcome::Denied {
                reason: "Cloud tasks are disabled by the administrator policy.".into(),
            };
        }

        let mode = self.effective_mode();
        if mode == PermissionMode::Plan && request.category != ToolCategory::ReadOnly && !request.read_only {
            return PermissionOutcome::Denied {
                reason: "Plan mode is read-only. Switch permission mode to make changes.".into(),
            };
        }
        if self.session_allowed.contains(&request.tool_name) {
            return PermissionOutcome::Allowed;
        }
        // Computer use is a session-level takeover: once the user approves the
        // first computer_use call (or enables computer-use consent), every
        // later action in this run/session is allowed without prompting again.
        if request.category == ToolCategory::ComputerUse
            && self.computer_use_granted
            && mode != PermissionMode::Plan
        {
            return PermissionOutcome::Allowed;
        }

        match mode {
            PermissionMode::Plan => {
                if request.category == ToolCategory::ReadOnly || request.read_only {
                    PermissionOutcome::Allowed
                } else {
                    PermissionOutcome::Denied {
                        reason: "Plan mode is read-only.".into(),
                    }
                }
            }
            PermissionMode::FullAccess => PermissionOutcome::Allowed,
            PermissionMode::AcceptEdits => match request.category {
                ToolCategory::ReadOnly => PermissionOutcome::Allowed,
                ToolCategory::WorkspaceWrite => PermissionOutcome::Allowed,
                _ => PermissionOutcome::NeedsApproval {
                    reason: format!("{} requires approval in Accept edits mode.", request.tool_name),
                },
            },
            PermissionMode::Ask => {
                if request.category == ToolCategory::ReadOnly || request.read_only {
                    PermissionOutcome::Allowed
                } else {
                    PermissionOutcome::NeedsApproval {
                        reason: format!("{} requires approval.", request.tool_name),
                    }
                }
            }
        }
    }
}
