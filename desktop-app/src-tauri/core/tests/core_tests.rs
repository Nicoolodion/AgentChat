use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use agentchat_core::checkpoint::CheckpointStore;
use agentchat_core::computer::{execute_computer_action, ComputerUseBackend, Screenshot};
use agentchat_core::engine::{
    compact_messages, local_tool_definitions, run_turn, EngineEvent, EngineHost, ModelGateway,
    ModelRequest, ModelResponse, TurnInput,
};
use agentchat_core::mcp::{McpClient, McpServerConfig};
use agentchat_core::permissions::{
    ApprovalDecision, EffectivePolicy, PermissionMode, PermissionOutcome, PolicyCeiling,
    ToolCategory, ToolRequest,
};
use agentchat_core::protocol::*;
use agentchat_core::store::{now_iso, LocalCloudTaskRecord, LocalHandoffRecord, LocalStore};
use agentchat_core::sync::{import_handoff_files, scan_workspace, stage_files};
use agentchat_core::tools::{tool_request_for, LocalToolExecutor, ToolResult, Workspace};
use agentchat_core::engine::EngineToolCall;

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/native-protocol/fixtures")
        .join(name)
}

fn read_fixture(name: &str) -> String {
    std::fs::read_to_string(fixture_path(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("agentchat-core-{label}-{nanos}"));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn rust_mirror_deserializes_every_typescript_fixture() {
    assert_eq!(NATIVE_PROTOCOL_VERSION, 1);
    assert_eq!(NATIVE_PROTOCOL_HEADER, "x-agentchat-protocol");

    let bootstrap: NativeBootstrapResponse =
        serde_json::from_str(&read_fixture("bootstrap.json")).unwrap();
    assert_eq!(bootstrap.protocol_version, 1);
    assert_eq!(bootstrap.native.allowed_modes, vec!["local", "mixed", "cloud"]);
    assert!(bootstrap.policy.require_computer_use_grant);
    assert!(bootstrap.capabilities.cloud_tools);
    assert_eq!(bootstrap.native.limits.inference.max_output_tokens, 32768);
    assert!(bootstrap.user.is_admin);

    let login: NativeLoginResponse =
        serde_json::from_str(&read_fixture("login-response.json")).unwrap();
    assert_eq!(login.tokens.token_type, "Bearer");
    assert_ne!(login.tokens.access_token, login.tokens.refresh_token);
    assert_eq!(login.device.platform, "linux");
    assert_eq!(login.protocol_version, 1);

    let transcript: Transcript = serde_json::from_str(&read_fixture("transcript.json")).unwrap();
    assert_eq!(transcript.version, 1);
    assert_eq!(transcript.messages.len(), 2);
    let assistant = &transcript.messages[1];
    assert_eq!(assistant.role, "assistant");
    let calls = assistant.tool_calls.as_ref().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].execution.as_deref(), Some("cloud"));
    assert_eq!(calls[1].execution.as_deref(), Some("local"));
    assert_eq!(assistant.content_segments.as_ref().unwrap()[0].before_tool_index, 2);
    assert_eq!(assistant.usage.as_ref().unwrap().total_tokens, Some(1620));
    assert_eq!(transcript.files.as_ref().unwrap().len(), 2);
    // Round-trip serialization preserves the camelCase wire shape.
    let round = serde_json::to_value(&transcript).unwrap();
    assert!(round["messages"][1]["toolCalls"][0]["toolCallId"] == "call_1");
    assert!(round["exportedAt"].is_string());

    let events: Vec<InferenceEventFixture> =
        serde_json::from_str(&read_fixture("inference-events.json")).unwrap();
    assert!(events.iter().any(|e| e.event == "tool_call" && e.data["name"] == "file_read"));
    assert!(events.iter().any(|e| e.event == "usage" && e.data["totalTokens"] == 125));

    let catalog: CloudToolsCatalogResponse =
        serde_json::from_str(&read_fixture("cloud-tools.json")).unwrap();
    let read = catalog.tools.iter().find(|t| t.name == "cloud_file_read").unwrap();
    assert!(read.read_only);
    assert_eq!(read.tool_name, "file_read");
    let email = catalog
        .tools
        .iter()
        .find(|t| t.name == "cloud_send_email")
        .unwrap();
    assert!(email.side_effects);

    let task_event: NativeEvent<CloudTaskCompletedPayload> =
        serde_json::from_str(&read_fixture("cloud-task-event.json")).unwrap();
    assert_eq!(task_event.event_type, "cloud_task.completed");
    assert_eq!(task_event.payload.task.status, "done");
    assert_eq!(task_event.payload.artifact_count, 1);

    let handoff: CreateHandoffResponse =
        serde_json::from_str(&read_fixture("handoff.json")).unwrap();
    assert_eq!(handoff.handoff.direction, "to_cloud");
    assert_eq!(handoff.handoff.manifest.files.len(), 1);
    assert!(handoff.files.upload_url.unwrap().contains(&handoff.handoff.id));

    let envelope: NativeErrorEnvelope =
        serde_json::from_str(&read_fixture("error.json")).unwrap();
    assert_eq!(envelope.error.code, "chat_owned_by_desktop");
    assert_eq!(
        envelope.error.details.unwrap()["ownerDeviceId"],
        json!("dev_fixture")
    );
}

#[test]
fn store_roundtrips_chats_messages_transcripts_and_handoff_records() {
    let store = LocalStore::in_memory().unwrap();
    let chat = store.create_chat("My first local chat", "cmd:model", "local", "ask").unwrap();
    assert_eq!(chat.mode, "local");
    assert_eq!(store.list_chats(false).unwrap().len(), 1);

    let segment = TranscriptSegment {
        text: "Thinking".into(),
        before_tool_index: 0,
    };
    let call = TranscriptToolCall {
        tool_call_id: "call_1".into(),
        tool_name: "file_read".into(),
        status: "success".into(),
        arguments: Some(json!({"path": "upload/a.txt"})),
        output: Some("hi".into()),
        execution: Some("local".into()),
        ..Default::default()
    };
    store
        .append_message(
            &chat.id,
            "user",
            "Read a.txt",
            None,
            &[],
            &[],
            None,
            &[],
            None,
            false,
        )
        .unwrap();
    store
        .append_message(
            &chat.id,
            "assistant",
            "It says hi",
            Some("Thinking"),
            &[segment],
            &[TranscriptSegment { text: "It says hi".into(), before_tool_index: 1 }],
            None,
            &[call],
            Some(&TranscriptUsage {
                prompt_tokens: Some(10),
                completion_tokens: Some(5),
                total_tokens: Some(15),
                ..Default::default()
            }),
            false,
        )
        .unwrap();
    let transcript = store
        .chat_transcript(
            &chat.id,
            vec![TranscriptFileRef {
                path: "upload/a.txt".into(),
                size: Some(2),
                ..Default::default()
            }],
        )
        .unwrap();
    assert_eq!(transcript.messages.len(), 2);
    assert_eq!(transcript.messages[1].tool_calls.as_ref().unwrap()[0].tool_name, "file_read");
    assert_eq!(transcript.files.unwrap().len(), 1);

    let updated = store
        .update_chat(
            &chat.id,
            Some("Renamed"),
            None,
            Some("mixed"),
            Some("on_cloud"),
            Some(Some("cloud_chat_1")),
            Some("accept_edits"),
            None,
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated.title, "Renamed");
    assert_eq!(updated.owner_state, "on_cloud");
    assert_eq!(updated.cloud_chat_id.as_deref(), Some("cloud_chat_1"));

    let record = LocalHandoffRecord {
        id: "h1".into(),
        direction: "to_cloud".into(),
        local_chat_id: chat.id.clone(),
        chat_id: None,
        status: "uploading".into(),
        idempotency_key: "idem-1".into(),
        manifest: HandoffManifest {
            files: vec![HandoffManifestFile {
                path: "upload/a.txt".into(),
                size: 2,
                sha256: Some("abc".into()),
                mime_type: Some("text/plain".into()),
            }],
            total_bytes: 2,
            partial: None,
        },
        auto_continue: true,
        resume_instruction: Some("continue".into()),
        error: None,
        created_at: now_iso(),
        updated_at: now_iso(),
    };
    store.save_handoff(&record).unwrap();
    let handoffs = store.list_handoffs(Some(&chat.id)).unwrap();
    assert_eq!(handoffs.len(), 1);
    assert_eq!(handoffs[0].manifest.files[0].path, "upload/a.txt");

    store
        .upsert_cloud_task(&LocalCloudTaskRecord {
            task_id: "t1".into(),
            parent_local_chat_id: chat.id.clone(),
            title: Some("Research".into()),
            status: "queued".into(),
            cloud_chat_id: None,
            created_at: now_iso(),
            updated_at: now_iso(),
            error: None,
        })
        .unwrap();
    assert_eq!(store.list_cloud_tasks().unwrap().len(), 1);
    assert_eq!(store.event_cursor("events").unwrap(), 0);
    store.set_event_cursor("events", 42).unwrap();
    assert_eq!(store.event_cursor("events").unwrap(), 42);

    store.set_meta("settings", "{\"theme\":\"dark\"}").unwrap();
    assert_eq!(store.get_meta("settings").unwrap().unwrap(), "{\"theme\":\"dark\"}");
}

#[test]
fn permissions_apply_ceiling_modes_grants_and_session_allows() {
    let write_req = tool_request_for("file_write").unwrap();
    let read_req = tool_request_for("file_read").unwrap();
    let shell_req = tool_request_for("shell").unwrap();
    let comp_req = ToolRequest {
        tool_name: "computer_use".into(),
        category: ToolCategory::ComputerUse,
        description: "screen".into(),
        read_only: false,
        side_effects: true,
    };
    let mcp_req = ToolRequest {
        tool_name: "mcp__x".into(),
        category: ToolCategory::Mcp,
        description: "mcp".into(),
        read_only: true,
        side_effects: false,
    };

    // Ask: reads allowed, writes/shell need approval.
    let mut ask = EffectivePolicy::new(PermissionMode::Ask, PolicyCeiling::default());
    assert_eq!(ask.check(&read_req), PermissionOutcome::Allowed);
    assert!(matches!(ask.check(&write_req), PermissionOutcome::NeedsApproval { .. }));
    ask.allow_for_session("file_write");
    assert_eq!(ask.check(&write_req), PermissionOutcome::Allowed);

    // AcceptEdits: workspace writes auto, shell asks.
    let accept = EffectivePolicy::new(PermissionMode::AcceptEdits, PolicyCeiling::default());
    assert_eq!(accept.check(&write_req), PermissionOutcome::Allowed);
    assert!(matches!(accept.check(&shell_req), PermissionOutcome::NeedsApproval { .. }));

    // Plan: read only.
    let plan = EffectivePolicy::new(PermissionMode::Plan, PolicyCeiling::default());
    assert_eq!(plan.check(&read_req), PermissionOutcome::Allowed);
    assert!(matches!(plan.check(&write_req), PermissionOutcome::Denied { .. }));

    // Full access downgraded when the admin ceiling forbids it.
    let mut restricted = PolicyCeiling::default();
    restricted.allow_full_access = false;
    let full = EffectivePolicy::new(PermissionMode::FullAccess, restricted);
    assert_eq!(full.effective_mode(), PermissionMode::Ask);
    assert!(matches!(full.check(&write_req), PermissionOutcome::NeedsApproval { .. }));

    // Full access allowed by default.
    let full_ok = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
    assert_eq!(full_ok.check(&shell_req), PermissionOutcome::Allowed);

    // Computer use needs ceiling + explicit grant when required.
    let mut comp = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
    assert!(matches!(comp.check(&comp_req), PermissionOutcome::NeedsApproval { .. }));
    comp.grant_computer_use();
    assert_eq!(comp.check(&comp_req), PermissionOutcome::Allowed);
    let mut no_comp_ceiling = PolicyCeiling::default();
    no_comp_ceiling.allow_computer_use = false;
    let no_comp = EffectivePolicy::new(PermissionMode::FullAccess, no_comp_ceiling);
    assert!(matches!(no_comp.check(&comp_req), PermissionOutcome::Denied { .. }));

    // MCP ceiling.
    let mut no_mcp_ceiling = PolicyCeiling::default();
    no_mcp_ceiling.allow_mcp = false;
    let no_mcp = EffectivePolicy::new(PermissionMode::FullAccess, no_mcp_ceiling);
    assert!(matches!(no_mcp.check(&mcp_req), PermissionOutcome::Denied { .. }));
}

#[test]
fn workspace_tools_confine_paths_and_manipulate_files() {
    let root = temp_dir("workspace");
    let ws = Workspace::new(&root).unwrap();
    let tools = LocalToolExecutor::new(Workspace::new(&root).unwrap());

    let r = tools.execute("file_write", &json!({"path": "output/a.txt", "content": "hello world"}));
    assert!(r.ok, "{:?}", r.error);
    let r = tools.execute("file_read", &json!({"path": "output/a.txt"}));
    assert!(r.ok);
    assert_eq!(r.output, "hello world");
    let r = tools.execute(
        "file_edit",
        &json!({"path": "output/a.txt", "old_text": "world", "new_text": "there"}),
    );
    assert!(r.ok);
    assert_eq!(std::fs::read_to_string(root.join("output/a.txt")).unwrap(), "hello there");
    let r = tools.execute("file_search", &json!({"query": "there"}));
    assert!(r.ok && r.output.contains("output/a.txt:1:"));
    let r = tools.execute("file_list", &json!({}));
    assert!(r.ok && r.output.contains("output/a.txt"));

    for bad in ["../escape.txt", "output/../../escape.txt", "/etc/passwd", "output\\a", ""] {
        let res = tools.execute("file_read", &json!({"path": bad}));
        assert!(!res.ok, "path {bad} should fail");
    }
    let res = tools.execute("file_write", &json!({"path": "output/.upload-x.tmp", "content": "x"}));
    assert!(!res.ok);

    // Symlink escaping the workspace is blocked.
    let outside = temp_dir("outside");
    std::fs::write(outside.join("secret.txt"), "secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("output/link.txt")).unwrap();
        let res = tools.execute("file_read", &json!({"path": "output/link.txt"}));
        assert!(!res.ok);
        let res = tools.execute("file_write", &json!({"path": "output/link.txt", "content": "pwn"}));
        assert!(!res.ok);
    }

    let res = tools.execute("file_delete", &json!({"path": "output/a.txt"}));
    assert!(res.ok);
    assert!(!root.join("output/a.txt").exists());
    let res = tools.execute("shell", &json!({"command": "echo shell-ok"}));
    assert!(res.ok && res.output.contains("shell-ok"));
    assert_eq!(local_tool_definitions().len(), 9);
    assert!(local_tool_definitions()
        .iter()
        .any(|d| d["function"]["name"] == "file_read"));
    assert!(local_tool_definitions()
        .iter()
        .any(|d| d["function"]["name"] == "computer_use"));
    assert!(local_tool_definitions()
        .iter()
        .any(|d| d["function"]["name"] == "spawn_subagent"));
    let _ = ws;
}

#[test]
fn engine_runs_tool_loop_respects_permissions_and_emits_events() {
    let root = temp_dir("engine");
    let tools = LocalToolExecutor::new(Workspace::new(&root).unwrap());

    struct FakeGateway {
        responses: Mutex<VecDeque<ModelResponse>>,
        requests: Mutex<Vec<ModelRequest>>,
    }
    impl ModelGateway for FakeGateway {
        fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String> {
            self.requests.lock().unwrap().push(request.clone());
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| "no more fake responses".to_string())
        }
    }

    struct FakeHost {
        events: Mutex<Vec<EngineEvent>>,
        decision: ApprovalDecision,
    }
    impl EngineHost for FakeHost {
        fn emit(&self, event: EngineEvent) {
            self.events.lock().unwrap().push(event);
        }
        fn request_approval(&self, _tool_call_id: &str, _request: &ToolRequest) -> ApprovalDecision {
            self.decision
        }
        fn execute_cloud(&self, tool: &str, _args: &Value) -> Result<Value, String> {
            Ok(json!({"result": format!("cloud:{tool}")}))
        }
        fn computer_use(&self, _args: &Value) -> ToolResult {
            ToolResult::ok("computer")
        }
        fn spawn_subagent(&self, prompt: &str) -> Result<String, String> {
            Ok(format!("subagent:{prompt}"))
        }
    }

    let gateway = FakeGateway {
        responses: Mutex::new(VecDeque::from(vec![
            ModelResponse {
                content: String::new(),
                reasoning: Some("I should write a file.".into()),
                tool_calls: vec![EngineToolCall {
                    id: "call_1".into(),
                    name: "file_write".into(),
                    arguments: json!({"path": "output/hello.txt", "content": "from engine"}).to_string(),
                }],
                finish_reason: Some("tool_calls".into()),
                usage: Some(TranscriptUsage {
                    prompt_tokens: Some(10),
                    completion_tokens: Some(4),
                    total_tokens: Some(14),
                    ..Default::default()
                }),
            },
            ModelResponse {
                content: "Wrote the file.".into(),
                reasoning: None,
                tool_calls: vec![],
                finish_reason: Some("stop".into()),
                usage: Some(TranscriptUsage {
                    prompt_tokens: Some(20),
                    completion_tokens: Some(3),
                    total_tokens: Some(23),
                    ..Default::default()
                }),
            },
        ])),
        requests: Mutex::new(Vec::new()),
    };
    let host = FakeHost {
        events: Mutex::new(Vec::new()),
        decision: ApprovalDecision::AllowOnce,
    };
    let mut policy = EffectivePolicy::new(PermissionMode::AcceptEdits, PolicyCeiling::default());
    let outcome = run_turn(
        &TurnInput {
            chat_id: "c1".into(),
            model: "test/model".into(),
            user_message: "Write hello.txt".into(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: 5,
            system_prompt: None,
            workspace_manifest: None,
        },
        &host,
        &gateway,
        &tools,
        &mut policy,
        None,
    )
    .unwrap();
    assert_eq!(outcome.content, "Wrote the file.");
    assert_eq!(outcome.reasoning.as_deref(), Some("I should write a file."));
    assert_eq!(outcome.tool_calls.len(), 1);
    assert_eq!(outcome.tool_calls[0].status, "success");
    assert_eq!(outcome.usage.unwrap().total_tokens, Some(37));
    assert_eq!(std::fs::read_to_string(root.join("output/hello.txt")).unwrap(), "from engine");
    let events = host.events.lock().unwrap();
    assert!(events.iter().any(|e| matches!(e, EngineEvent::ToolDone { ok: true, .. })));
    assert!(events.iter().any(|e| matches!(e, EngineEvent::Content { text } if text == "Wrote the file.")));
    assert!(events.iter().any(|e| matches!(e, EngineEvent::Done { tool_calls: 1, .. })));
    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].tools.iter().any(|t| t["function"]["name"] == "file_write"));
    let second_messages = &requests[1].messages;
    assert!(second_messages.iter().any(|m| m["role"] == "tool" && m["tool_call_id"] == "call_1"));

    // Denied write in Ask mode is reported to the model as an error tool result.
    let gateway2 = FakeGateway {
        responses: Mutex::new(VecDeque::from(vec![
            ModelResponse {
                content: String::new(),
                reasoning: None,
                tool_calls: vec![EngineToolCall {
                    id: "call_2".into(),
                    name: "file_write".into(),
                    arguments: json!({"path": "output/denied.txt", "content": "no"}).to_string(),
                }],
                finish_reason: None,
                usage: None,
            },
            ModelResponse {
                content: "Could not write.".into(),
                reasoning: None,
                tool_calls: vec![],
                finish_reason: Some("stop".into()),
                usage: None,
            },
        ])),
        requests: Mutex::new(Vec::new()),
    };
    let denied_host = FakeHost {
        events: Mutex::new(Vec::new()),
        decision: ApprovalDecision::Deny,
    };
    let mut ask = EffectivePolicy::new(PermissionMode::Ask, PolicyCeiling::default());
    let outcome2 = run_turn(
        &TurnInput {
            chat_id: "c2".into(),
            model: "test/model".into(),
            user_message: "Write denied.txt".into(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: 5,
            system_prompt: None,
            workspace_manifest: None,
        },
        &denied_host,
        &gateway2,
        &tools,
        &mut ask,
        None,
    )
    .unwrap();
    assert_eq!(outcome2.content, "Could not write.");
    assert!(!root.join("output/denied.txt").exists());
    assert!(denied_host
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, EngineEvent::ApprovalRequest { .. })));

    // Compaction keeps the system message and newest turns.
    let mut messages: Vec<Value> = vec![json!({"role": "system", "content": "sys"})];
    for i in 0..20 {
        messages.push(json!({"role": "user", "content": format!("message {i} {}", "x".repeat(200))}));
    }
    compact_messages(&mut messages, 2000);
    assert_eq!(messages[0]["content"], "sys");
    assert!(messages.len() < 20);
    assert!(messages.iter().any(|m| m["content"].as_str().unwrap_or("").contains("compacted")));
}

struct MockComputer;
impl ComputerUseBackend for MockComputer {
    fn screenshot(&self) -> Result<Screenshot, String> {
        Ok(Screenshot {
            mime_type: "image/png".into(),
            data_base64: "AAAA".into(),
            width: Some(800),
            height: Some(600),
        })
    }
    fn click(&self, _x: i32, _y: i32, _button: &str) -> Result<(), String> {
        Ok(())
    }
    fn move_to(&self, _x: i32, _y: i32) -> Result<(), String> {
        Ok(())
    }
    fn type_text(&self, _text: &str) -> Result<(), String> {
        Ok(())
    }
    fn key(&self, _keys: &str) -> Result<(), String> {
        Ok(())
    }
    fn scroll(&self, _x: i32, _y: i32, _amount: i32) -> Result<(), String> {
        Ok(())
    }
}

#[test]
fn computer_use_actions_dispatch_to_backend() {
    let shot = execute_computer_action(&MockComputer, &json!({"action": "screenshot"}));
    assert!(shot.ok);
    assert!(shot.output.contains("\"mimeType\":\"image/png\""));
    let click = execute_computer_action(&MockComputer, &json!({"action": "click", "x": 10, "y": 20}));
    assert!(click.ok);
    let typed = execute_computer_action(&MockComputer, &json!({"action": "type", "text": "hello"}));
    assert!(typed.ok);
    let bad = execute_computer_action(&MockComputer, &json!({"action": "launch_missiles"}));
    assert!(!bad.ok);
}

#[test]
fn checkpoints_snapshot_and_restore_workspace() {
    let root = temp_dir("checkpoint-ws");
    let cp_dir = temp_dir("checkpoints");
    let ws = Workspace::new(&root).unwrap();
    std::fs::write(root.join("output/file.txt"), "v1").unwrap();
    let store = CheckpointStore::new(&cp_dir).unwrap();
    let cp = store.create("chat 1", &ws).unwrap();
    assert_eq!(store.list("chat 1").unwrap().len(), 1);
    std::fs::write(root.join("output/file.txt"), "v2").unwrap();
    std::fs::write(root.join("upload/new.txt"), "added later").unwrap();
    store.restore(&ws, &cp).unwrap();
    assert_eq!(std::fs::read_to_string(root.join("output/file.txt")).unwrap(), "v1");
    assert!(!root.join("upload/new.txt").exists());
    assert!(ws.root.join("upload").is_dir());
}

#[test]
fn scan_stage_and_import_handoff_files_verify_hashes() {
    let root = temp_dir("sync-ws");
    let ws = Workspace::new(&root).unwrap();
    std::fs::write(root.join("upload/a.txt"), "alpha").unwrap();
    std::fs::write(root.join("output/b.bin"), b"bravo").unwrap();
    let manifest = scan_workspace(&ws, 100, 1024 * 1024).unwrap();
    assert_eq!(manifest.files.len(), 2);
    assert_eq!(manifest.total_bytes, 10);
    assert!(manifest.files.iter().all(|f| f.sha256.as_ref().unwrap().len() == 64));

    let staging = temp_dir("staging");
    let staged = stage_files(&ws, &staging, &["upload/a.txt".into()]).unwrap();
    assert_eq!(staged.len(), 1);
    assert_eq!(staged[0].size, 5);

    let dest_root = temp_dir("dest-ws");
    let dest = Workspace::new(&dest_root).unwrap();
    let imported = import_handoff_files(&staging, &dest, &manifest).err();
    // output/b.bin was not staged -> import fails with missing file.
    assert!(imported.unwrap().contains("missing handoff file"));
    stage_files(&ws, &staging, &["output/b.bin".into()]).unwrap();
    let written = import_handoff_files(&staging, &dest, &manifest).unwrap();
    assert_eq!(written.len(), 2);
    assert_eq!(std::fs::read_to_string(dest_root.join("upload/a.txt")).unwrap(), "alpha");
    assert_eq!(std::fs::read(dest_root.join("output/b.bin")).unwrap(), b"bravo");
}

#[test]
fn protocol_serialization_omits_null_optional_fields_and_commit_response() {
    let manifest = HandoffManifest {
        files: vec![HandoffManifestFile {
            path: "upload/unknown.zz".into(),
            size: 3,
            sha256: Some("a".repeat(64)),
            mime_type: None,
        }],
        total_bytes: 3,
        partial: None,
    };
    let encoded = serde_json::to_value(&manifest).unwrap();
    assert!(encoded.get("partial").is_none());
    assert!(encoded["files"][0].get("mimeType").is_none());
    assert!(encoded["files"][0]["sha256"].is_string());

    let transcript = Transcript {
        version: 1,
        chat_id: None,
        title: None,
        model: Some("test/model".into()),
        mode: Some("local".into()),
        files: None,
        messages: vec![TranscriptMessage {
            id: "m1".into(),
            role: "assistant".into(),
            content: "hi".into(),
            reasoning: None,
            reasoning_segments: None,
            content_segments: None,
            tool_payload: None,
            tool_calls: None,
            attachments: None,
            files: None,
            usage: Some(TranscriptUsage {
                total_tokens: Some(12),
                ..Default::default()
            }),
            provider_model: Some("p".into()),
            ttft_ms: Some(10),
            avg_tokens_per_second: Some(20.0),
            hidden: None,
            created_at: "2026-12-26T00:00:00.000Z".into(),
        }],
        exported_at: "2026-12-26T00:00:00.000Z".into(),
        metadata: None,
    };
    let wire = serde_json::to_value(&transcript).unwrap();
    assert!(wire.get("chatId").is_none());
    assert!(wire.get("files").is_none());
    let msg = &wire["messages"][0];
    assert!(msg.get("hidden").is_none());
    assert!(msg.get("reasoning").is_none());
    assert!(msg["usage"].get("completionTokens").is_none());
    assert!(msg["usage"].get("energyJoules").is_none());

    let commit: HandoffCommitResponse = serde_json::from_value(json!({
        "handoff": {
            "id": "hnd_1",
            "direction": "to_cloud",
            "localChatId": "chat_1",
            "chatId": "srv_1",
            "status": "completed",
            "autoContinue": false,
            "manifest": {"files": [], "totalBytes": 0},
            "totalBytes": 0,
            "fileCount": 0,
            "leaseExpiresAt": "2026-12-26T00:00:00.000Z",
            "expiresAt": "2026-12-27T00:00:00.000Z",
            "createdAt": "2026-12-26T00:00:00.000Z",
            "completedAt": "2026-12-26T00:01:00.000Z",
            "error": null
        },
        "chatId": "srv_1",
        "continuationStarted": false,
        "agentSessionId": null
    }))
    .unwrap();
    assert_eq!(commit.chat_id.as_deref(), Some("srv_1"));
    assert!(!commit.continuation_started);
}

#[test]
fn workspace_clear_and_symlink_containment_and_unicode_truncation() {
    let root = temp_dir("containment");
    let ws = Workspace::new(&root).unwrap();
    let outside = temp_dir("containment-outside");
    std::fs::write(outside.join("keep.txt"), "keep").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("output/dirlink")).unwrap();
        // Writing through a symlinked directory must be refused.
        assert!(ws.resolve_for_write("output/dirlink/escape.txt").is_err());
    }

    // Editing through a symlinked file must also be refused (no write through symlink).
    #[cfg(unix)]
    {
        let file_src = outside.join("keep.txt");
        std::os::unix::fs::symlink(&file_src, root.join("upload/editlink.txt")).unwrap();
        let executor = LocalToolExecutor::new(Workspace::new(&root).unwrap());
        let res = executor.execute(
            "file_edit",
            &json!({"path": "upload/editlink.txt", "old_text": "keep", "new_text": "hacked"}),
        );
        assert!(!res.ok);
        assert_eq!(std::fs::read_to_string(&file_src).unwrap(), "keep");
    }

    // clear_contents unlinks the symlink without touching the target's files.
    ws.clear_contents().unwrap();
    assert!(!std::fs::symlink_metadata(root.join("output/dirlink")).is_ok());
    assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
    assert!(root.join("upload").is_dir());
    assert!(root.join("output").is_dir());
    assert!(root.join("temp").is_dir());

    let s = "aé😀z";
    assert_eq!(agentchat_core::tools::safe_truncate_boundary(s, 4), 3);
    assert_eq!(agentchat_core::tools::safe_truncate_boundary(s, 100), s.len());
}

#[test]
fn checkpoint_restore_unlinks_workspace_symlinks_safely() {
    let root = temp_dir("cp-symlink-ws");
    let cp_dir = temp_dir("cp-symlink-store");
    let ws = Workspace::new(&root).unwrap();
    std::fs::write(root.join("output/file.txt"), "v1").unwrap();
    let store = CheckpointStore::new(&cp_dir).unwrap();
    let cp = store.create("chat_symlink", &ws).unwrap();

    let outside = temp_dir("cp-outside");
    std::fs::write(outside.join("victim.txt"), "victim").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("output/linkdir")).unwrap();
    store.restore(&ws, &cp).unwrap();
    assert!(!std::fs::symlink_metadata(root.join("output/linkdir")).is_ok());
    assert_eq!(std::fs::read_to_string(outside.join("victim.txt")).unwrap(), "victim");
    assert!(store.restore(&ws, "../escape").is_err());
}

#[test]
fn sync_import_rejects_bad_hashes_and_symlink_escape() {
    let root = temp_dir("sync-tamper-ws");
    let ws = Workspace::new(&root).unwrap();
    std::fs::write(root.join("upload/a.txt"), "alpha").unwrap();
    let manifest = scan_workspace(&ws, 100, 1024 * 1024).unwrap();
    // Unknown extension (b.bin was absent here); manifest serializes no nulls.
    let wire = serde_json::to_value(&manifest).unwrap();
    assert!(wire.get("partial").is_none());
    for f in wire["files"].as_array().unwrap() {
        assert!(f.get("mimeType").map(|v| !v.is_null()).unwrap_or(true));
    }

    let staging = temp_dir("sync-tamper-staging");
    stage_files(&ws, &staging, &["upload/a.txt".into()]).unwrap();
    let dest_root = temp_dir("sync-tamper-dest");
    let dest = Workspace::new(&dest_root).unwrap();
    let mut bad = manifest.clone();
    bad.files[0].sha256 = Some("0".repeat(64));
    let err = import_handoff_files(&staging, &dest, &bad).unwrap_err();
    assert!(err.contains("sha256 mismatch"));
    assert!(!dest_root.join("upload/a.txt").exists());

    #[cfg(unix)]
    {
        let outside = temp_dir("sync-outside");
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        let staging2 = temp_dir("sync-link-staging");
        std::fs::create_dir_all(staging2.join("upload")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), staging2.join("upload/link.txt"))
            .unwrap();
        let link_manifest = HandoffManifest {
            files: vec![HandoffManifestFile {
                path: "upload/link.txt".into(),
                size: 6,
                sha256: None,
                mime_type: None,
            }],
            total_bytes: 6,
            partial: None,
        };
        let err = import_handoff_files(&staging2, &dest, &link_manifest).unwrap_err();
        assert!(err.contains("missing handoff file"));
        assert!(!dest_root.join("upload/link.txt").exists());
    }
}

#[test]
fn permissions_cover_mcp_subagent_computer_cloud_tasks_and_readonly_cloud_tools() {
    // New local categories come from tool_request_for.
    assert_eq!(
        tool_request_for("computer_use").unwrap().category,
        ToolCategory::ComputerUse
    );
    assert_eq!(
        tool_request_for("spawn_subagent").unwrap().category,
        ToolCategory::Subagent
    );
    assert_eq!(
        tool_request_for("mcp__demo__echo").unwrap().category,
        ToolCategory::Mcp
    );
    // Upstream read-only cloud tools are recognized as read-only.
    let pdf = tool_request_for("cloud_pdf_check").unwrap();
    assert!(pdf.read_only && pdf.category == ToolCategory::ReadOnly);
    let plan = EffectivePolicy::new(PermissionMode::Plan, PolicyCeiling::default());
    assert!(matches!(plan.check(&pdf), PermissionOutcome::Allowed));

    // Ceilings deny mcp/subagent/computer/cloud task tools.
    let mut ceiling = PolicyCeiling::default();
    ceiling.allow_mcp = false;
    ceiling.allow_subagents = false;
    ceiling.allow_computer_use = false;
    ceiling.allow_cloud_tasks = false;
    let full = EffectivePolicy::new(PermissionMode::FullAccess, ceiling);
    for name in [
        "mcp__demo__echo",
        "spawn_subagent",
        "computer_use",
        "cloud_create_task",
    ] {
        let req = tool_request_for(name).unwrap();
        assert!(
            matches!(full.check(&req), PermissionOutcome::Denied { .. }),
            "{name} should be denied by ceiling"
        );
    }

    // Computer use ceiling with explicit grant requirement prompts, then grants.
    let mut req_grant = PolicyCeiling::default();
    req_grant.allow_computer_use = true;
    req_grant.require_computer_use_grant = true;
    let mut policy = EffectivePolicy::new(PermissionMode::FullAccess, req_grant);
    let req = tool_request_for("computer_use").unwrap();
    assert!(matches!(policy.check(&req), PermissionOutcome::NeedsApproval { .. }));
    policy.grant_computer_use();
    assert!(matches!(policy.check(&req), PermissionOutcome::Allowed));
    assert!(matches!(
        policy.check(&tool_request_for("spawn_subagent").unwrap()),
        PermissionOutcome::Allowed
    ));
    assert!(matches!(
        policy.check(&tool_request_for("mcp__demo__echo").unwrap()),
        PermissionOutcome::Allowed
    ));

    // Cloud task ceiling denied even in FullAccess.
    let mut no_tasks = PolicyCeiling::default();
    no_tasks.allow_cloud_tasks = false;
    let p2 = EffectivePolicy::new(PermissionMode::FullAccess, no_tasks);
    assert!(matches!(
        p2.check(&tool_request_for("cloud_create_task").unwrap()),
        PermissionOutcome::Denied { .. }
    ));
    let mut allow = PolicyCeiling::default();
    allow.allow_cloud_tasks = true;
    let p3 = EffectivePolicy::new(PermissionMode::FullAccess, allow);
    assert!(matches!(
        p3.check(&tool_request_for("cloud_create_task").unwrap()),
        PermissionOutcome::Allowed
    ));
}

#[test]
fn engine_tool_call_message_content_is_string_and_unicode_output_is_safely_truncated() {
    let root = temp_dir("engine-unicode");
    let tools = LocalToolExecutor::new(Workspace::new(&root).unwrap());
    let big = "😀".repeat(8_000); // 32k UTF-8 bytes, would split a char at 24k
    std::fs::write(root.join("upload/big.txt"), &big).unwrap();

    struct FakeGateway {
        responses: Mutex<VecDeque<ModelResponse>>,
        requests: Mutex<Vec<ModelRequest>>,
    }
    impl ModelGateway for FakeGateway {
        fn complete(&self, request: &ModelRequest) -> Result<ModelResponse, String> {
            self.requests.lock().unwrap().push(request.clone());
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| "no more fake responses".to_string())
        }
    }
    struct FakeHost {
        events: Mutex<Vec<EngineEvent>>,
        abort: bool,
    }
    impl EngineHost for FakeHost {
        fn emit(&self, event: EngineEvent) {
            self.events.lock().unwrap().push(event);
        }
        fn request_approval(&self, _tool_call_id: &str, _request: &ToolRequest) -> ApprovalDecision {
            ApprovalDecision::AllowOnce
        }
        fn execute_cloud(&self, _tool: &str, _args: &Value) -> Result<Value, String> {
            Ok(json!({"result": "ok"}))
        }
        fn computer_use(&self, _args: &Value) -> ToolResult {
            ToolResult::ok("computer")
        }
        fn spawn_subagent(&self, _prompt: &str) -> Result<String, String> {
            Ok("subagent".into())
        }
        fn should_abort(&self) -> bool {
            self.abort
        }
    }

    let gateway = FakeGateway {
        responses: Mutex::new(VecDeque::from(vec![
            ModelResponse {
                content: String::new(),
                reasoning: None,
                tool_calls: vec![EngineToolCall {
                    id: "call_big".into(),
                    name: "file_read".into(),
                    arguments: json!({"path": "upload/big.txt"}).to_string(),
                }],
                finish_reason: Some("tool_calls".into()),
                usage: None,
            },
            ModelResponse {
                content: "done".into(),
                reasoning: None,
                tool_calls: vec![],
                finish_reason: Some("stop".into()),
                usage: None,
            },
        ])),
        requests: Mutex::new(Vec::new()),
    };
    let host = FakeHost {
        events: Mutex::new(Vec::new()),
        abort: false,
    };
    let mut policy = EffectivePolicy::new(PermissionMode::AcceptEdits, PolicyCeiling::default());
    let outcome = run_turn(
        &TurnInput {
            chat_id: "c-unicode".into(),
            model: "test/model".into(),
            user_message: "read big".into(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: 4,
            system_prompt: None,
            workspace_manifest: None,
        },
        &host,
        &gateway,
        &tools,
        &mut policy,
        None,
    )
    .unwrap();
    assert_eq!(outcome.content, "done");
    let requests = gateway.requests.lock().unwrap();
    let second = &requests[1].messages;
    let assistant = second
        .iter()
        .find(|m| m["role"] == "assistant" && m.get("tool_calls").is_some())
        .expect("assistant tool-call message present");
    assert!(
        assistant["content"].is_string(),
        "assistant tool-call content must be a string, not null"
    );
    let tool_msg = second
        .iter()
        .find(|m| m["role"] == "tool" && m["tool_call_id"] == "call_big")
        .unwrap();
    let tool_content = tool_msg["content"].as_str().unwrap();
    assert!(tool_content.ends_with("… [truncated]"));
    assert!(std::str::from_utf8(tool_content.as_bytes()).is_ok());

    // Abort after the model response prevents executing the tool.
    let root2 = temp_dir("engine-abort");
    let tools2 = LocalToolExecutor::new(Workspace::new(&root2).unwrap());
    let gateway2 = FakeGateway {
        responses: Mutex::new(VecDeque::from(vec![ModelResponse {
            content: String::new(),
            reasoning: None,
            tool_calls: vec![EngineToolCall {
                id: "call_abort".into(),
                name: "file_write".into(),
                arguments: json!({"path": "output/x.txt", "content": "x"}).to_string(),
            }],
            finish_reason: None,
            usage: None,
        }])),
        requests: Mutex::new(Vec::new()),
    };
    let abort_host = FakeHost {
        events: Mutex::new(Vec::new()),
        abort: true,
    };
    let mut p = EffectivePolicy::new(PermissionMode::FullAccess, PolicyCeiling::default());
    let err = run_turn(
        &TurnInput {
            chat_id: "c-abort".into(),
            model: "test/model".into(),
            user_message: "write".into(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: 4,
            system_prompt: None,
            workspace_manifest: None,
        },
        &abort_host,
        &gateway2,
        &tools2,
        &mut p,
        None,
    )
    .unwrap_err();
    assert!(err.contains("cancelled"));
    assert!(!root2.join("output/x.txt").exists());
}

#[test]
fn engine_gateway_error_emits_error_without_done() {
    struct FailingGateway;
    impl ModelGateway for FailingGateway {
        fn complete(&self, _request: &ModelRequest) -> Result<ModelResponse, String> {
            Err("provider exploded".into())
        }
    }
    struct RecordingHost {
        events: Mutex<Vec<EngineEvent>>,
    }
    impl EngineHost for RecordingHost {
        fn emit(&self, event: EngineEvent) {
            self.events.lock().unwrap().push(event);
        }
        fn request_approval(&self, _tool_call_id: &str, _request: &ToolRequest) -> ApprovalDecision {
            ApprovalDecision::AllowOnce
        }
        fn execute_cloud(&self, _tool: &str, _args: &Value) -> Result<Value, String> {
            Err("unused".into())
        }
        fn computer_use(&self, _args: &Value) -> ToolResult {
            ToolResult::err("unused", None)
        }
        fn spawn_subagent(&self, _prompt: &str) -> Result<String, String> {
            Err("unused".into())
        }
    }
    let root = temp_dir("engine-gw-error");
    let tools = LocalToolExecutor::new(Workspace::new(&root).unwrap());
    let host = RecordingHost {
        events: Mutex::new(Vec::new()),
    };
    let mut policy = EffectivePolicy::new(PermissionMode::Ask, PolicyCeiling::default());
    let err = run_turn(
        &TurnInput {
            chat_id: "c-gw".into(),
            model: "test/model".into(),
            user_message: "hi".into(),
            prior_messages: vec![],
            reasoning_effort: None,
            max_iterations: 2,
            system_prompt: Some("sys".into()),
            workspace_manifest: None,
        },
        &host,
        &FailingGateway,
        &tools,
        &mut policy,
        None,
    )
    .unwrap_err();
    assert_eq!(err, "provider exploded");
    let events = host.events.lock().unwrap();
    assert!(events
        .iter()
        .any(|e| matches!(e, EngineEvent::Error { message } if message == "provider exploded")));
    assert!(!events.iter().any(|e| matches!(e, EngineEvent::Done { .. })));
    assert!(!events.iter().any(|e| matches!(e, EngineEvent::ToolStart { .. })));
}

#[test]
fn mcp_client_reports_timeouts_errors_and_tool_is_error() {
    let dir = temp_dir("mcp-errors");
    let silent = dir.join("silent.py");
    std::fs::write(
        &silent,
        "import sys, time\nfor line in sys.stdin:\n    time.sleep(10)\n",
    )
    .unwrap();
    let silent_cfg = McpServerConfig {
        id: "silent".into(),
        name: "Silent".into(),
        command: "python3".into(),
        args: vec![silent.to_string_lossy().to_string()],
        env: Default::default(),
        enabled: true,
    };
    let start = std::time::Instant::now();
    let err = McpClient::connect_with_timeout(&silent_cfg, Duration::from_millis(250))
        .err()
        .expect("silent server should time out");
    assert!(err.contains("timed out"), "unexpected error: {err}");
    assert!(start.elapsed() < Duration::from_secs(5));

    let error_script = dir.join("errors.py");
    std::fs::write(
        &error_script,
        r#"
import sys, json
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": "2024-11-05", "capabilities": {}, "serverInfo": {"name": "t", "version": "1"}}}
    elif method == "tools/list":
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": [{"name": "fail", "inputSchema": {"type": "object"}}]}}
    elif method == "tools/call":
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"isError": True, "content": [{"type": "text", "text": "tool boom"}]}}
    else:
        continue
    print(json.dumps(resp), flush=True)
"#,
    )
    .unwrap();
    let cfg = McpServerConfig {
        id: "errs".into(),
        name: "Errors".into(),
        command: "python3".into(),
        args: vec![error_script.to_string_lossy().to_string()],
        env: Default::default(),
        enabled: true,
    };
    let mut client = McpClient::connect(&cfg).unwrap();
    let err = client.call_tool("fail", json!({})).unwrap_err();
    assert!(err.contains("tool boom"));

    let err_script = dir.join("init_error.py");
    std::fs::write(
        &err_script,
        r#"
import sys, json
for line in sys.stdin:
    msg = json.loads(line)
    print(json.dumps({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32603, "message": "init fail"}}), flush=True)
"#,
    )
    .unwrap();
    let err_cfg = McpServerConfig {
        id: "bad".into(),
        name: "Bad".into(),
        command: "python3".into(),
        args: vec![err_script.to_string_lossy().to_string()],
        env: Default::default(),
        enabled: true,
    };
    let err = McpClient::connect_with_timeout(&err_cfg, Duration::from_secs(2))
        .err()
        .expect("error initialize must fail");
    assert!(err.contains("mcp error"));
}

#[test]
fn mcp_client_handshakes_lists_and_calls_tools() {
    let dir = temp_dir("mcp");
    let script = dir.join("server.py");
    std::fs::write(
        &script,
        r#"
import sys, json
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"protocolVersion": "2024-11-05", "capabilities": {}, "serverInfo": {"name": "t", "version": "1"}}}
    elif method == "tools/list":
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": [{"name": "echo", "description": "Echo text", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}}]}}
    elif method == "tools/call":
        args = msg.get("params", {}).get("arguments", {})
        resp = {"jsonrpc": "2.0", "id": msg["id"], "result": {"content": [{"type": "text", "text": "echo:" + str(args.get("text", ""))}]}}
    else:
        continue
    print(json.dumps(resp), flush=True)
"#,
    )
    .unwrap();
    let config = McpServerConfig {
        id: "demo".into(),
        name: "Demo".into(),
        command: "python3".into(),
        args: vec![script.to_string_lossy().to_string()],
        env: Default::default(),
        enabled: true,
    };
    let mut client = McpClient::connect(&config).unwrap();
    assert_eq!(client.tools.len(), 1);
    assert_eq!(client.tools[0].qualified_name, "mcp__demo__echo");
    let out = client.call_tool("echo", json!({"text": "hello"})).unwrap();
    assert_eq!(out, "echo:hello");
}
