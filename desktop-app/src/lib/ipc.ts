import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";

export type PermissionMode = "ask" | "accept_edits" | "plan" | "full_access";
export type RuntimeMode = "local" | "mixed" | "cloud";
export type ReasoningEffort = "low" | "medium" | "high" | "max";

export type DesktopSettings = {
  theme: "dark" | "light" | "system" | string;
  defaultMode: RuntimeMode | string;
  defaultModel: string;
  reasoningEffort: ReasoningEffort | string;
  permissionMode: PermissionMode | string;
  baseUrl: string;
  mcpServers: McpServerConfig[];
  computerUseConsent: boolean;
  showReasoning: boolean;
  autoTitle: boolean;
  installId: string;
  deviceName: string;
  importedMobileToken: string | null;
};

export type McpServerConfig = {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
};

export type StoredAuth = {
  baseUrl: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  userId: string;
  username: string;
  isAdmin: boolean;
  deviceId: string;
  installId: string;
  deviceName: string;
  appVersion: string;
};

export type AuthStatus = {
  loggedIn: boolean;
  auth: StoredAuth | null;
  baseUrl: string;
  cachedBootstrap: {
    policy?: {
      allowFullAccess: boolean;
      allowMcp: boolean;
      allowSubagents: boolean;
      requireComputerUseGrant: boolean;
      allowCloudTasks: boolean;
      allowAgentInitiatedMigration: boolean;
      allowComputerUse: boolean;
      allowAutomaticContinuation: boolean;
      maxSubagentParallelism: number;
    };
    capabilities?: Record<string, boolean>;
    defaultModel?: string;
    titleModel?: string;
    allowedModes?: string[];
    minAppVersion?: string;
  };
};

export type LocalChat = {
  id: string;
  title: string;
  model: string;
  mode: RuntimeMode | string;
  createdAt: string;
  updatedAt: string;
  cloudChatId: string | null;
  ownerState: "local" | "on_cloud" | "migrating" | string;
  permissionMode: PermissionMode | string;
  reasoningEffort: string | null;
};

export type LocalToolCall = {
  toolCallId: string;
  toolName: string;
  status: "running" | "success" | "error";
  arguments?: Record<string, unknown>;
  output?: string;
  error?: string;
  durationMs?: number;
};

export type LocalMessage = {
  id: string;
  chatId: string;
  role: string;
  content: string;
  reasoning: string | null;
  reasoningSegments: { text: string; beforeToolIndex: number }[];
  contentSegments: { text: string; beforeToolIndex: number }[];
  toolPayload: string | null;
  toolCalls: LocalToolCall[];
  usage: Record<string, number | string | null> | null;
  hidden: boolean;
  createdAt: string;
};

export type LocalChatDetail = {
  chat: LocalChat;
  messages: LocalMessage[];
  handoffs: Array<{
    id: string;
    direction: string;
    localChatId: string;
    chatId: string | null;
    status: string;
    autoContinue: boolean;
    error: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
  checkpoints: string[];
};

export type EngineEvent =
  | { type: "status"; status: string; step?: string }
  | { type: "content"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; toolCallId: string; toolName: string; arguments: Record<string, unknown> }
  | { type: "tool_output"; toolCallId: string; output: string }
  | { type: "tool_done"; toolCallId: string; toolName: string; ok: boolean; durationMs: number; error?: string }
  | { type: "approval_request"; toolCallId: string; toolName: string; description: string }
  | { type: "artifact"; name: string; size: number; path: string }
  | { type: "error"; message: string }
  | { type: "done"; content: string; reasoning?: string; toolCalls: number; durationMs: number };

export type ApiResponse = { status: number; body: Record<string, unknown> };
export type SsePayload = { requestId: string; type: string; data: unknown };

export type AppInfo = {
  version: string;
  platform: string;
  dataDir: string;
  protocolVersion: number;
};

export type CloudTool = {
  name: string;
  toolName: string;
  description: string;
  parameters: Record<string, unknown>;
  category: string;
  sideEffects: boolean;
  readOnly: boolean;
};

export type CloudTask = {
  id: string;
  title: string | null;
  status: string;
  parentLocalChatId: string;
  cloudChatId: string | null;
  agentSessionId: string | null;
  wakeOnComplete: boolean;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
};

export const ipc = {
  appInfo: () => invoke<AppInfo>("app_info"),
  settingsGet: () => invoke<DesktopSettings>("settings_get"),
  settingsUpdate: (settings: DesktopSettings) => invoke<DesktopSettings>("settings_update", { settings }),
  authStatus: () => invoke<AuthStatus>("auth_status"),
  authLogin: (baseUrl: string, username: string, password: string) =>
    invoke<StoredAuth>("auth_login", { baseUrl, username, password }),
  authRefresh: () => invoke<StoredAuth>("auth_refresh"),
  authLogout: () => invoke<void>("auth_logout"),
  bootstrapGet: () => invoke<Record<string, unknown>>("bootstrap_get"),
  cloudApi: (method: string, path: string, body?: unknown) =>
    invoke<ApiResponse>("cloud_api", { method, path, body: body ?? null }),
  cloudSsePost: (requestId: string, path: string, body: unknown) =>
    invoke<void>("cloud_sse_post", { requestId, path, body }),
  cloudSseGet: (requestId: string, path: string) =>
    invoke<void>("cloud_sse_get", { requestId, path }),
  cloudSseCancel: (requestId: string) => invoke<void>("cloud_sse_cancel", { requestId }),
  cloudAttachmentUpload: (filePaths: string[]) =>
    invoke<Array<Record<string, unknown>>>("cloud_attachment_upload", { filePaths }),
  cloudAttachmentDownload: (attachmentId: string, destPath: string) =>
    invoke<string>("cloud_attachment_download", { attachmentId, destPath }),
  cloudDownloadFile: (path: string, destPath: string) =>
    invoke<string>("cloud_download_file", { path, destPath }),
  localChatsList: () => invoke<LocalChat[]>("local_chats_list"),
  localChatCreate: (title?: string, model?: string, mode?: string) =>
    invoke<LocalChat>("local_chat_create", { title: title ?? null, model: model ?? null, mode: mode ?? null }),
  localChatGet: (chatId: string) => invoke<LocalChatDetail>("local_chat_get", { chatId }),
  localChatUpdate: (input: {
    chatId: string;
    title?: string | null;
    model?: string | null;
    mode?: string | null;
    permissionMode?: string | null;
    reasoningEffort?: string | null;
  }) =>
    invoke<LocalChat>("local_chat_update", {
      chatId: input.chatId,
      title: input.title ?? null,
      model: input.model ?? null,
      mode: input.mode ?? null,
      permissionMode: input.permissionMode ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
    }),
  localChatLinkCloud: (chatId: string, cloudChatId: string | null, ownerState?: string | null) =>
    invoke<LocalChat>("local_chat_link_cloud", {
      chatId,
      cloudChatId,
      ownerState: ownerState ?? null,
    }),
  localChatDelete: (chatId: string) => invoke<void>("local_chat_delete", { chatId }),
  localAttachFiles: (chatId: string, filePaths: string[]) =>
    invoke<Array<Record<string, unknown>>>("local_attach_files", { chatId, filePaths }),
  localWorkspaceFiles: (chatId: string) =>
    invoke<Record<string, unknown>>("local_workspace_files", { chatId }),
  localChatSend: (chatId: string, prompt: string) =>
    invoke<Record<string, unknown>>("local_chat_send", { chatId, prompt }),
  localApprove: (chatId: string, toolCallId: string, decision: "allow_once" | "allow_session" | "deny") =>
    invoke<void>("local_approve", { chatId, toolCallId, decision }),
  localCancel: (chatId: string) => invoke<void>("local_cancel", { chatId }),
  localTaskWake: (chatId: string, taskId: string, wakeOnComplete: boolean) =>
    invoke<Record<string, unknown>>("local_task_wake", { chatId, taskId, wakeOnComplete }),
  localHandoffPush: (chatId: string, autoContinue: boolean, resumeInstruction?: string) =>
    invoke<Record<string, unknown>>("local_handoff_push", {
      chatId,
      autoContinue,
      resumeInstruction: resumeInstruction ?? null,
    }),
  localHandoffPull: (cloudChatId: string, localChatId?: string | null, autoContinue?: boolean) =>
    invoke<Record<string, unknown>>("local_handoff_pull", {
      cloudChatId,
      localChatId: localChatId ?? null,
      autoContinue: autoContinue ?? false,
    }),
  localHandoffList: (chatId?: string) =>
    invoke<Array<Record<string, unknown>>>("local_handoff_list", { chatId: chatId ?? null }),
  localCloudTasksList: () =>
    invoke<Array<Record<string, unknown>>>("local_cloud_tasks_list"),
  checkpointList: (chatId: string) => invoke<string[]>("checkpoint_list", { chatId }),
  checkpointRestore: (chatId: string, checkpoint: string) =>
    invoke<Record<string, unknown>>("checkpoint_restore", { chatId, checkpoint }),
  nativeEventsCursorGet: () => invoke<number>("native_events_cursor_get"),
  nativeEventsCursorSet: (cursor: number) => invoke<void>("native_events_cursor_set", { cursor }),
  mcpTest: (server: McpServerConfig) => invoke<string[]>("mcp_test", { server }),
  logClient: (level: string, message: string) => invoke<void>("log_client", { level, message }),
};

export const events = {
  onAgentEvent: (cb: (payload: { chatId: string; event: EngineEvent; checkpoint?: string }) => void) =>
    listen<{ chatId: string; event: EngineEvent; checkpoint?: string }>("agent://event", (e) => cb(e.payload)),
  onAgentComplete: (
    cb: (payload: {
      chatId: string;
      ok: boolean;
      error?: string;
      content?: string;
      reasoning?: string;
      toolCalls?: LocalToolCall[];
      usage?: Record<string, unknown>;
      durationMs?: number;
    }) => void,
  ) => listen("agent://complete", (e) => cb(e.payload as never)),
  onCloudSse: (cb: (payload: SsePayload) => void) =>
    listen<SsePayload>("cloud://sse", (e) => cb(e.payload)),
  onHandoffUpdated: (cb: (payload: Record<string, unknown>) => void) =>
    listen<Record<string, unknown>>("handoff://updated", (e) => cb(e.payload)),
  onCloudTaskCompleted: (cb: (payload: Record<string, unknown>) => void) =>
    listen<Record<string, unknown>>("cloud-task://completed", (e) => cb(e.payload)),
  onNewChat: (cb: () => void) => listen("app://new-chat", () => cb()),
  onMcpError: (cb: (payload: { errors: string[] }) => void) =>
    listen<{ errors: string[] }>("mcp://error", (e) => cb(e.payload)),
  onSignedOut: (cb: (payload: { reason?: string }) => void) =>
    listen<{ reason?: string }>("auth://signed-out", (e) => cb(e.payload)),
};

export async function openFiles(): Promise<string[]> {
  const picked = await openDialog({ multiple: true, title: "Attach files" });
  if (!picked) return [];
  return Array.isArray(picked) ? picked : [picked];
}

export async function pickSavePath(defaultName: string): Promise<string | null> {
  const picked = await saveDialog({ defaultPath: defaultName, title: "Save file" });
  return typeof picked === "string" ? picked : null;
}

export type { UnlistenFn };
