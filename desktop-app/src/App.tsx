import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
} from "react";

import { CopyButton } from "./components/CopyButton";
import { Dropdown, type DropdownOption } from "./components/Dropdown";
import { Markdown } from "./components/Markdown";
import { PreviewProvider, usePreview, type PreviewTarget } from "./components/PreviewContext";
import { PreviewModal } from "./components/PreviewModal";
import { isPreviewableFile } from "./lib/preview";
import { UI_STYLES, normalizeUiStyle, type UiStyleId } from "./lib/ui-styles";
import {
  events,
  ipc,
  openFiles,
  pickSavePath,
  type AgentCompletePayload,
  type AppInfo,
  type AuthStatus,
  type CheckpointInfo,
  type CloudTask,
  type CloudTool,
  type DesktopSettings,
  type EngineEvent,
  type CustomAgent,
  type LocalChat,
  type LocalChatDetail,
  type LocalMessage,
  type LocalSubagentRun,
  type LocalToolCall,
  type McpServerConfig,
  type MessageAttachment,
  type ModelInfo,
  type ProviderMeta,
  type PermissionMode,
  type RuntimeMode,
  type SsePayload,
  type StoredAuth,
} from "./lib/ipc";

type PendingApproval = {
  toolCallId: string;
  toolName: string;
  description: string;
  summary?: string;
  detail?: string;
  arguments?: Record<string, unknown>;
};

type MessagePart =
  | { kind: "reasoning"; text: string }
  | { kind: "content"; text: string }
  | { kind: "tool"; call: LocalToolCall };

type LiveRun = {
  chatId: string;
  token: string;
  parts: MessagePart[];
  status: string;
  pendingApproval?: PendingApproval;
  error?: string;
  cancelled?: boolean;
  source: "local" | "cloud";
};

type OptimisticMessage = {
  id: string;
  chatId: string;
  content: string;
  attachments: Array<{ fileName: string; size?: number; mimeType?: string; path?: string }>;
  createdAt: string;
  error?: string;
};

type CloudMessage = {
  id: string;
  role: string;
  content: string;
  reasoning?: string;
  reasoningSegments?: { text: string; beforeToolIndex: number }[];
  contentSegments?: { text: string; beforeToolIndex: number }[];
  toolCalls?: LocalToolCall[];
  attachments?: MessageAttachment[];
  createdAt: string;
  hidden?: boolean;
};

type PendingAttachment = {
  id: string;
  fileName: string;
  path?: string;
  absPath?: string;
  size?: number;
  mimeType?: string;
  cloudId?: string;
};

type Toast = { id: number; text: string; tone?: "ok" | "error" | "warn" };
type SendPayload = { prompt: string; attachments: PendingAttachment[] };
type LiveCheckpoint = { id: string; createdAt: string };
type StreamEntry = {
  kind: "events" | "cloudsend";
  chatId?: string;
  cloudChatId?: string;
  token?: string;
  cancel?: boolean;
};
type FinalizeOutcome = {
  ok?: boolean;
  cancelled?: boolean;
  error?: string;
  token?: string;
  forceClearOptimistic?: boolean;
};

const PLACEHOLDER_TITLES = new Set(["new chat", "untitled", "untitled chat", "chat"]);

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function shortDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

function prettyBytes(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const PUSH_TO_CLOUD_INSTRUCTION =
  "The user has pushed this chat to the cloud because they can no longer keep this laptop open, and wants the work to continue there. All workspace files were migrated automatically to the cloud workspace (upload/, output/, temp/). Continue the user's task right now from this exact state: review what is finished and what remains in the imported conversation and workspace, keep working on the next steps, and report a concise progress update. Do not ask the user to repeat context. If any file you still need was not in the workspace, say so clearly.";

function isChatLocked(chat: LocalChat | null | undefined): boolean {
  if (!chat) return false;
  return (
    chat.ownerState === "migrating" ||
    (chat.mode !== "cloud" && chat.ownerState === "on_cloud")
  );
}

function allowedModesFor(status: AuthStatus | null): RuntimeMode[] {
  const caps = status?.cachedBootstrap?.capabilities;
  const raw = status?.cachedBootstrap?.allowedModes;
  const base = Array.isArray(raw) && raw.length ? raw : ["local", "mixed", "cloud"];
  return base.filter((m): m is RuntimeMode => {
    if (m === "local") return caps?.localMode !== false;
    if (m === "mixed") return caps?.mixedMode !== false && caps?.cloudTools !== false;
    if (m === "cloud") return caps?.cloudMode !== false;
    return false;
  });
}

function isPlaceholderTitle(title: string): boolean {
  return PLACEHOLDER_TITLES.has(title.trim().toLowerCase());
}

function normalizeCheckpoint(cp: CheckpointInfo | string): CheckpointInfo {
  if (typeof cp === "string") {
    return { id: cp, createdAt: "", messageCount: null, legacy: true };
  }
  return {
    id: String(cp?.id ?? ""),
    createdAt: typeof cp?.createdAt === "string" ? cp.createdAt : "",
    messageCount: typeof cp?.messageCount === "number" ? cp.messageCount : null,
    legacy: Boolean(cp?.legacy),
  };
}

function normalizeCheckpoints(raw: Array<CheckpointInfo | string> | undefined | null): CheckpointInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeCheckpoint).filter((cp) => cp.id.length > 0);
}

function checkpointDisplayTime(cp: CheckpointInfo): string {
  if (cp.createdAt) {
    const date = new Date(cp.createdAt);
    if (!Number.isNaN(date.getTime())) return shortDate(cp.createdAt);
  }
  const tail = cp.id.replace(/^.*\//, "");
  const match = tail.match(/(\d{4})-(\d{2})-(\d{2})T?(\d{2})-(\d{2})-(\d{2})/);
  if (match) return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
  return tail;
}

function pastedFileName(file: File, timestamp: number, index: number): string {
  const existing = (file.name ?? "").trim();
  if (existing && /\.[A-Za-z0-9]{1,8}$/.test(existing)) return existing;
  const mime = (file.type || "").toLowerCase();
  const subtype = mime.split("/")[1]?.split(";")[0] ?? "";
  const extMap: Record<string, string> = { jpeg: "jpg", "svg+xml": "svg", plain: "txt" };
  const ext = extMap[subtype] ?? subtype.replace(/[^a-z0-9]/g, "");
  const finalExt = ext || (mime.startsWith("image/") ? "png" : "bin");
  const prefix = mime.startsWith("image/") ? "pasted-image" : "pasted-file";
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `${prefix}-${timestamp}${suffix}.${finalExt}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read pasted file"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.files && data.files.length) {
    for (const file of Array.from(data.files)) files.push(file);
  }
  if (!files.length && data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

function appendDelta(parts: MessagePart[], kind: "reasoning" | "content", text: string): MessagePart[] {
  if (!text) return parts;
  const last = parts[parts.length - 1];
  if (last && last.kind === kind) {
    const merged: MessagePart =
      kind === "reasoning"
        ? { kind: "reasoning", text: last.text + text }
        : { kind: "content", text: last.text + text };
    return [...parts.slice(0, -1), merged];
  }
  const appended: MessagePart = kind === "reasoning" ? { kind: "reasoning", text } : { kind: "content", text };
  return [...parts, appended];
}

function updateToolPart(
  parts: MessagePart[],
  toolCallId: string,
  updater: (call: LocalToolCall) => LocalToolCall,
): MessagePart[] {
  let changed = false;
  const next = parts.map((part) => {
    if (part.kind === "tool" && part.call.toolCallId === toolCallId) {
      changed = true;
      return { ...part, call: updater(part.call) };
    }
    return part;
  });
  return changed ? next : parts;
}

function applyEngineEvent(run: LiveRun, ev: EngineEvent): LiveRun {
  switch (ev.type) {
    case "status":
      return { ...run, status: ev.status === "completed" ? "completed" : ev.status };
    case "content":
      return { ...run, parts: appendDelta(run.parts, "content", ev.text) };
    case "reasoning":
      return { ...run, parts: appendDelta(run.parts, "reasoning", ev.text) };
    case "tool_start":
      return {
        ...run,
        parts: [
          ...run.parts,
          {
            kind: "tool",
            call: {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              status: "running",
              arguments: ev.arguments,
            },
          },
        ],
      };
    case "tool_output":
      return {
        ...run,
        parts: updateToolPart(run.parts, ev.toolCallId, (call) => ({
          ...call,
          output: (call.output ?? "") + ev.output,
        })),
      };
    case "tool_done":
      return {
        ...run,
        parts: updateToolPart(run.parts, ev.toolCallId, (call) => ({
          ...call,
          status: ev.ok ? "success" : "error",
          durationMs: ev.durationMs,
          ...(ev.error ? { error: ev.error } : {}),
        })),
      };
    case "approval_request":
      return {
        ...run,
        pendingApproval: {
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          description: ev.description,
          summary: ev.summary,
          detail: ev.detail,
          arguments: ev.arguments,
        },
      };
    case "error":
      return { ...run, error: ev.message };
    case "done":
      return { ...run, status: "completed" };
    default:
      return run;
  }
}

function applyCloudSseEvent(run: LiveRun, type: string, data: unknown): LiveRun {
  const d = (data ?? {}) as Record<string, unknown>;
  switch (type) {
    case "status":
      return { ...run, status: String(d.status ?? run.status) };
    case "content":
      return { ...run, parts: appendDelta(run.parts, "content", String(d.text ?? "")) };
    case "reasoning":
      return { ...run, parts: appendDelta(run.parts, "reasoning", String(d.text ?? "")) };
    case "tool_start":
      return {
        ...run,
        parts: [
          ...run.parts,
          {
            kind: "tool",
            call: {
              toolCallId: String(d.toolCallId ?? ""),
              toolName: String(d.toolName ?? ""),
              status: "running",
              arguments: (d.arguments as Record<string, unknown>) ?? {},
            },
          },
        ],
      };
    case "tool_output":
      return {
        ...run,
        parts: updateToolPart(run.parts, String(d.toolCallId ?? ""), (call) => ({
          ...call,
          output: (call.output ?? "") + String(d.output ?? ""),
        })),
      };
    case "tool_done": {
      const toolCallId = String(d.toolCallId ?? "");
      return {
        ...run,
        parts: updateToolPart(run.parts, toolCallId, (call) => ({
          ...call,
          status: d.ok ? "success" : "error",
          ...(typeof d.durationMs === "number" ? { durationMs: d.durationMs } : {}),
          ...(d.error ? { error: String(d.error) } : {}),
        })),
      };
    }
    case "error": {
      const inner = (d.error as { message?: string } | undefined)?.message;
      const message = String(d.message ?? inner ?? "Error");
      return { ...run, status: "error", error: message };
    }
    case "done":
      return { ...run, status: "completed" };
    default:
      return run;
  }
}

function runContentOf(run: LiveRun): string {
  let content = "";
  for (const part of run.parts) {
    if (part.kind === "content") content += part.text;
  }
  return content;
}

function runReasoningOf(run: LiveRun): string {
  let reasoning = "";
  for (const part of run.parts) {
    if (part.kind === "reasoning") reasoning += part.text;
  }
  return reasoning;
}

function runHasPartial(run: LiveRun): boolean {
  return run.parts.some(
    (part) =>
      part.kind === "tool" ||
      (part.kind === "content" && part.text.trim().length > 0) ||
      (part.kind === "reasoning" && part.text.trim().length > 0),
  );
}

function contentMatchesPrompt(content: string, prompt: string): boolean {
  const c = content.trim();
  const p = prompt.trim();
  if (!p) return true;
  return c === p || c.startsWith(`${p}\n`) || c.startsWith(`${p} `);
}

function detailHasPartial(messages: Array<LocalMessage | CloudMessage>, run: LiveRun): boolean {
  const content = runContentOf(run).trim();
  const reasoning = runReasoningOf(run).trim();
  const toolIds = run.parts
    .filter((part): part is Extract<MessagePart, { kind: "tool" }> => part.kind === "tool")
    .map((part) => part.call.toolCallId)
    .filter(Boolean);
  const assistants = messages.filter((message) => message.role === "assistant");
  return assistants.some((message) => {
    if (content && String(message.content ?? "").includes(content)) return true;
    const msgReasoning =
      (message as LocalMessage).reasoning ?? (message as CloudMessage).reasoning ?? "";
    if (reasoning && msgReasoning.includes(reasoning)) return true;
    if (toolIds.length) {
      const calls = message.toolCalls ?? [];
      if (calls.some((call) => toolIds.includes(call.toolCallId))) return true;
    }
    return false;
  });
}

function mergeCompletionIntoRun(run: LiveRun, payload: AgentCompletePayload): LiveRun {
  let parts = run.parts;
  if (!runContentOf(run) && payload.content) parts = appendDelta(parts, "content", payload.content);
  if (!runReasoningOf(run) && payload.reasoning) parts = appendDelta(parts, "reasoning", payload.reasoning);
  const existingIds = new Set(
    parts
      .filter((part): part is Extract<MessagePart, { kind: "tool" }> => part.kind === "tool")
      .map((part) => part.call.toolCallId),
  );
  const extraTools = (payload.toolCalls ?? []).filter(
    (call) => call.toolCallId && !existingIds.has(call.toolCallId),
  );
  if (extraTools.length) {
    parts = [...parts, ...extraTools.map((call): MessagePart => ({ kind: "tool", call }))];
  }
  return parts === run.parts ? run : { ...run, parts };
}

function completionRun(chatId: string, payload: AgentCompletePayload): LiveRun | null {
  const parts: MessagePart[] = [];
  if (payload.reasoning) parts.push({ kind: "reasoning", text: payload.reasoning });
  if (payload.content) parts.push({ kind: "content", text: payload.content });
  for (const call of payload.toolCalls ?? []) parts.push({ kind: "tool", call });
  if (!parts.length && !(payload.error && !payload.ok && !payload.cancelled)) return null;
  return {
    chatId,
    token: uid("run"),
    parts,
    status: payload.cancelled ? "stopped" : payload.ok ? "completed" : "error",
    error: payload.cancelled ? undefined : payload.error,
    cancelled: Boolean(payload.cancelled),
    source: "local",
  };
}

function buildMessageParts(message: LocalMessage | CloudMessage): MessagePart[] {
  const toolCalls = message.toolCalls ?? [];
  const reasoningSegments = message.reasoningSegments ?? [];
  const contentSegments = message.contentSegments ?? [];
  const hasSegments = reasoningSegments.length > 0 || contentSegments.length > 0;
  const legacyReasoning = (message as LocalMessage).reasoning ?? (message as CloudMessage).reasoning ?? "";
  if (!hasSegments) {
    const parts: MessagePart[] = [];
    if (legacyReasoning.trim().length > 0) parts.push({ kind: "reasoning", text: legacyReasoning });
    if (message.content.trim().length > 0) parts.push({ kind: "content", text: message.content });
    for (const call of toolCalls) parts.push({ kind: "tool", call });
    return parts;
  }
  const parts: MessagePart[] = [];
  const maxIndex = Math.max(
    toolCalls.length,
    ...reasoningSegments.map((segment) => segment.beforeToolIndex + 1),
    ...contentSegments.map((segment) => segment.beforeToolIndex + 1),
    0,
  );
  let renderedContent = false;
  let renderedReasoning = false;
  for (let i = 0; i < maxIndex; i += 1) {
    for (const segment of reasoningSegments) {
      if (segment.beforeToolIndex === i && segment.text.trim().length > 0) {
        parts.push({ kind: "reasoning", text: segment.text });
        renderedReasoning = true;
      }
    }
    for (const segment of contentSegments) {
      if (segment.beforeToolIndex === i && segment.text.trim().length > 0) {
        parts.push({ kind: "content", text: segment.text });
        renderedContent = true;
      }
    }
    const call = toolCalls[i];
    if (call) parts.push({ kind: "tool", call });
  }
  if (!renderedContent && message.content.trim().length > 0) {
    parts.push({ kind: "content", text: message.content });
  }
  if (!renderedReasoning && legacyReasoning.trim().length > 0) {
    parts.unshift({ kind: "reasoning", text: legacyReasoning });
  }
  return parts;
}

function resolveApprovalDetails(approval: PendingApproval, parts: MessagePart[]) {
  const toolPart = parts.find(
    (part): part is Extract<MessagePart, { kind: "tool" }> =>
      part.kind === "tool" && part.call.toolCallId === approval.toolCallId,
  );
  const args = approval.arguments ?? toolPart?.call.arguments;
  const argSummary =
    args && typeof args.summary === "string" && args.summary.trim().length > 0
      ? args.summary.trim()
      : "";
  const summary = argSummary || approval.summary?.trim() || approval.description?.trim() || "";
  const commandArg = args
    ? typeof args.command === "string"
      ? args.command
      : typeof args.cmd === "string"
        ? args.cmd
        : ""
    : "";
  const pathArg = args
    ? typeof args.path === "string"
      ? args.path
      : typeof args.file === "string"
        ? args.file
        : ""
    : "";
  const detail = approval.detail?.trim() ?? "";
  const command = commandArg;
  const path = pathArg;
  const actionText = detail || command || path || (args ? JSON.stringify(args, null, 2) : "");
  return { summary, command, path, detail, actionText, args };
}

export default function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [chats, setChats] = useState<LocalChat[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [detail, setDetail] = useState<LocalChatDetail | null>(null);
  const [cloudMessages, setCloudMessages] = useState<CloudMessage[]>([]);
  const [cloudMessagesChatId, setCloudMessagesChatId] = useState<string | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [providerMeta, setProviderMeta] = useState<ProviderMeta[]>([]);
  const [customAgents, setCustomAgents] = useState<CustomAgent[]>([]);
  const [cloudTools, setCloudTools] = useState<CloudTool[]>([]);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRun>>({});
  const [optimisticByChat, setOptimisticByChat] = useState<Record<string, OptimisticMessage>>({});
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [input, setInput] = useState("");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("agentchat.desktop.inspector") === "1";
    } catch {
      return false;
    }
  });
  const [tasks, setTasks] = useState<CloudTask[]>([]);
  const [taskResult, setTaskResult] = useState<Record<string, unknown> | null>(null);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskWakeOnComplete, setTaskWakeOnComplete] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [inspectorFiles, setInspectorFiles] = useState<Array<{ path: string; size: number }>>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [liveCheckpoints, setLiveCheckpoints] = useState<Record<string, LiveCheckpoint>>({});
  const [restoreTarget, setRestoreTarget] = useState<CheckpointInfo | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [loading, setLoading] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [subagentRunsByChat, setSubagentRunsByChat] = useState<Record<string, LocalSubagentRun[]>>({});
  const [subagentModalChatId, setSubagentModalChatId] = useState<string | null>(null);
  const [subagentSelectedId, setSubagentSelectedId] = useState<string | null>(null);
  const [confirmDeleteChatId, setConfirmDeleteChatId] = useState<string | null>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);

  const activeChatIdRef = useRef<string | null>(null);
  const activeChatRef = useRef<LocalChat | null>(null);
  const settingsRef = useRef<DesktopSettings | null>(null);
  const authStatusRef = useRef<AuthStatus | null>(null);
  const chatsRef = useRef<LocalChat[]>([]);
  const liveRunsRef = useRef<Record<string, LiveRun>>({});
  const eventCursorRef = useRef(0);
  const streamsRef = useRef<Record<string, StreamEntry>>({});
  const eventsStreamRef = useRef<{ requestId: string; cancel: boolean } | null>(null);
  const eventsReconnectTimerRef = useRef<number | null>(null);
  const startEventsStreamRef = useRef<() => void>(() => undefined);
  const cursorWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const titleSyncRef = useRef<Promise<unknown>>(Promise.resolve());
  const notifiedCloudTaskRef = useRef<Set<string>>(new Set());
  const lastEventsErrorToastRef = useRef(0);
  const sendLockRef = useRef(false);
  const pendingSendRef = useRef<Record<string, SendPayload>>({});
  const tasksOpenRef = useRef(false);
  const signOutRef = useRef<() => void>(() => undefined);
  const toastSeq = useRef(1);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const previewCacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    try {
      window.localStorage.setItem("agentchat.desktop.inspector", inspectorOpen ? "1" : "0");
    } catch {
      // localStorage unavailable; preference is in-memory only.
    }
  }, [inspectorOpen]);

  activeChatIdRef.current = activeChatId;
  settingsRef.current = settings;
  authStatusRef.current = authStatus;
  chatsRef.current = chats;
  liveRunsRef.current = liveRuns;
  tasksOpenRef.current = tasksOpen;

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? detail?.chat ?? null,
    [chats, activeChatId, detail],
  );
  activeChatRef.current = activeChat;
  const liveRun = activeChatId ? liveRuns[activeChatId] : undefined;

  const toast = useCallback((text: string, tone: Toast["tone"] = "ok") => {
    const id = toastSeq.current++;
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5500);
  }, []);

  const openPreview = useCallback((target: PreviewTarget) => {
    const normalized = target.path
      .replace(/^workspace[\\/]/i, "")
      .replace(/^\.\//, "");
    const chatId = target.chatId ?? activeChatIdRef.current;
    const name = target.name ?? normalized.split("/").pop() ?? normalized;
    // Files that cannot be previewed inline (docx, xlsx, archives, binaries,
    // unknown extensions) should open directly in the OS default application
    // instead of showing raw bytes in a preview modal.
    if (chatId && !target.base64 && !target.cloudAttachmentId && !isPreviewableFile(name, target.mimeType)) {
      void ipc.localFileAction(chatId, normalized, "open").catch((err) => {
        toast(err instanceof Error ? err.message : String(err), "error");
      });
      return;
    }
    setPreviewTarget({
      ...target,
      path: normalized,
      chatId,
    });
  }, [toast]);

  const resolveLocalFileUrl = useCallback(async (rawPath: string) => {
    const chatId = activeChatIdRef.current;
    if (!chatId) return null;
    const path = rawPath.replace(/^workspace[\\/]/i, "").replace(/^\.\//, "");
    const key = `${chatId}:${path}`;
    const cached = previewCacheRef.current.get(key);
    if (cached) return cached;
    try {
      const res = await ipc.localWorkspaceFileRead(chatId, path);
      const url = `data:${res.mimeType};base64,${res.base64}`;
      previewCacheRef.current.set(key, url);
      if (previewCacheRef.current.size > 60) {
        const first = previewCacheRef.current.keys().next().value;
        if (first) previewCacheRef.current.delete(first);
      }
      return url;
    } catch {
      return null;
    }
  }, []);

  const previewContextValue = useMemo(
    () => ({ openPreview, resolveLocalFileUrl }),
    [openPreview, resolveLocalFileUrl],
  );

  const scrollToBottom = useCallback((smooth = false) => {
    const el = transcriptRef.current;
    if (!el) return;
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    stickToBottomRef.current = nearBottom;
    setShowScrollBtn(!nearBottom);
  }, []);

  const scrollSignal = useMemo(() => {
    const partsSignal = (run: LiveRun | undefined) =>
      run
        ? run.parts
            .map((part) =>
              part.kind === "tool"
                ? `t:${part.call.toolCallId}:${part.call.status}:${part.call.output?.length ?? 0}`
                : `${part.kind}:${part.text.length}`,
            )
            .join("|")
        : "";
    const lastLocal = detail?.messages?.[detail.messages.length - 1];
    const lastCloud = cloudMessages[cloudMessages.length - 1];
    return [
      activeChatId ?? "",
      detail?.messages?.length ?? 0,
      lastLocal ? `${String(lastLocal.content ?? "").length}:${lastLocal.toolCalls?.length ?? 0}` : "",
      cloudMessages.length,
      lastCloud ? String(lastCloud.content ?? "").length : "",
      partsSignal(liveRun),
      optimisticByChat[activeChatId ?? ""]?.content.length ?? 0,
      checkpoints.length,
    ].join(";");
  }, [
    activeChatId,
    detail,
    cloudMessages,
    liveRun,
    optimisticByChat,
    checkpoints.length,
  ]);

  useEffect(() => {
    if (!activeChatId) return;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    const raf = requestAnimationFrame(() => scrollToBottom(false));
    return () => cancelAnimationFrame(raf);
  }, [activeChatId, scrollToBottom]);

  useEffect(() => {
    if (!activeChatId) return;
    if (!stickToBottomRef.current) return;
    const raf = requestAnimationFrame(() => scrollToBottom(false));
    return () => cancelAnimationFrame(raf);
  }, [scrollSignal, activeChatId, scrollToBottom]);

  const refreshSubagents = useCallback(async (chatId: string) => {
    try {
      const runs = await ipc.localSubagentList(chatId);
      if (activeChatIdRef.current === chatId) {
        setSubagentRunsByChat((prev) => ({ ...prev, [chatId]: runs.filter(Boolean) }));
      }
    } catch {
      /* best effort */
    }
  }, []);

  const openSubagentModal = useCallback(
    (chatId: string, parentToolCallId?: string) => {
      setSubagentModalChatId(chatId);
      const runs = subagentRunsByChat[chatId] ?? [];
      const found = parentToolCallId
        ? runs.find((r) => r.parentToolCallId === parentToolCallId)
        : runs[runs.length - 1];
      setSubagentSelectedId(found?.id ?? null);
    },
    [subagentRunsByChat],
  );

  const applyTheme = useCallback((theme: string) => {
    const resolved =
      theme === "system"
        ? window.matchMedia?.("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark"
        : theme;
    document.documentElement.dataset.theme = resolved === "light" ? "light" : "dark";
  }, []);

  const applyUiStyle = useCallback((style: string) => {
    const next = normalizeUiStyle(style);
    const root = document.documentElement;
    if (normalizeUiStyle(root.dataset.style) === next && root.dataset.style) return;
    const commit = () => {
      root.dataset.style = next;
    };
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const doc = document as Document & {
      startViewTransition?: (update: () => void) => { finished?: Promise<void> };
    };
    if (doc.startViewTransition && !reduced) {
      doc.startViewTransition(commit);
      return;
    }
    root.classList.remove("style-switching");
    commit();
    if (reduced) return;
    // Force a reflow so the fallback transition restarts on rapid switches.
    void root.offsetWidth;
    root.classList.add("style-switching");
    window.setTimeout(() => root.classList.remove("style-switching"), 650);
  }, []);

  const refreshModels = useCallback(async () => {
    const res = await ipc.cloudApi("GET", "/api/native/v1/models");
    if (res.status < 400) {
      const list = (res.body.models as ModelInfo[]) ?? [];
      setModels(list.filter((m) => m && m.id));
      const providers = (res.body.providers as ProviderMeta[]) ?? [];
      setProviderMeta(providers.filter((p) => p && p.id));
    }
  }, []);

  const refreshAgents = useCallback(async () => {
    try {
      const res = await ipc.cloudApi("GET", "/api/native/v1/custom-agents");
      if (res.status < 400) {
        const list = (res.body.agents as CustomAgent[]) ?? [];
        setCustomAgents(list.filter((a) => a && a.id));
      }
    } catch {
      // Agents are optional; keep the picker usable without them.
    }
  }, []);

  const refreshCloudTools = useCallback(async () => {
    const res = await ipc.cloudApi("GET", "/api/native/v1/cloud/tools");
    if (res.status < 400) {
      setCloudTools(((res.body.tools as CloudTool[]) ?? []).filter(Boolean));
    }
  }, []);

  const clearOptimisticIfPersisted = useCallback(
    (chatId: string, messages: Array<{ role: string; content: string }> | undefined | null) => {
      setOptimisticByChat((prev) => {
        const optimistic = prev[chatId];
        if (!optimistic || !messages) return prev;
        const persisted = messages.some(
          (m) => m.role === "user" && contentMatchesPrompt(String(m.content ?? ""), optimistic.content),
        );
        if (!persisted) return prev;
        const copy = { ...prev };
        delete copy[chatId];
        return copy;
      });
    },
    [],
  );

  const applyLocalTitleState = useCallback((chatId: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, title: clean } : c)));
    setDetail((prev) =>
      prev && prev.chat.id === chatId ? { ...prev, chat: { ...prev.chat, title: clean } } : prev,
    );
  }, []);

  const persistLocalTitle = useCallback(
    async (chatId: string, title: string) => {
      const clean = title.trim();
      if (!clean) return;
      applyLocalTitleState(chatId, clean);
      const updatePromise = ipc
        .localChatUpdate({ chatId, title: clean })
        .then((updated) => {
          setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
          setDetail((prev) =>
            prev && prev.chat.id === updated.id ? { ...prev, chat: updated } : prev,
          );
        })
        .catch(() => undefined);
      titleSyncRef.current = titleSyncRef.current.then(() => updatePromise);
      await updatePromise;
    },
    [applyLocalTitleState],
  );

  const loadChats = useCallback(async () => {
    await titleSyncRef.current.catch(() => undefined);
    const list = await ipc.localChatsList();
    setChats(list);
    return list;
  }, []);

  const refreshWorkspaceFiles = useCallback(async (chatId: string) => {
    try {
      const files = await ipc.localWorkspaceFiles(chatId);
      if (activeChatIdRef.current !== chatId) return;
      const list = (files.files as Array<{ path: string; size: number }>) ?? [];
      setInspectorFiles(list);
    } catch {
      if (activeChatIdRef.current === chatId) setInspectorFiles([]);
    }
  }, []);

  const loadCloudDetail = useCallback(
    async (
      cloudChatId: string,
      localChatId?: string,
    ): Promise<{ messages: CloudMessage[]; title?: string } | null> => {
      const res = await ipc.cloudApi(
        "GET",
        `/api/native/v1/chats/${encodeURIComponent(cloudChatId)}`,
      );
      if (res.status >= 400 || !res.body.chat) return null;
      const chat = res.body.chat as { title?: string; messages?: CloudMessage[] };
      const messages = Array.isArray(chat.messages) ? chat.messages : [];
      const title = typeof chat.title === "string" ? chat.title.trim() : "";
      const activeMatch = !localChatId || activeChatIdRef.current === localChatId;
      if (activeMatch) {
        setCloudMessages(messages);
        setCloudMessagesChatId(localChatId ?? cloudChatId);
        if (localChatId) {
          clearOptimisticIfPersisted(localChatId, messages);
          const terminalRun = liveRunsRef.current[localChatId];
          if (
            terminalRun &&
            terminalRun.source === "cloud" &&
            terminalRun.status !== "thinking" &&
            terminalRun.status !== "stopping" &&
            detailHasPartial(messages, terminalRun)
          ) {
            setLiveRuns((prev) => {
              const current = prev[localChatId];
              if (!current || current.token !== terminalRun.token) return prev;
              const copy = { ...prev };
              delete copy[localChatId];
              return copy;
            });
          }
        }
        if (title && !isPlaceholderTitle(title) && localChatId) {
          const existing = chatsRef.current.find((c) => c.id === localChatId);
          if (!existing || existing.title !== title) {
            void persistLocalTitle(localChatId, title);
          }
        }
      }
      return { messages, title: title || undefined };
    },
    [clearOptimisticIfPersisted, persistLocalTitle],
  );

  const loadDetail = useCallback(
    async (chatId: string) => {
      const d = await ipc.localChatGet(chatId);
      if (activeChatIdRef.current !== chatId) return d;
      setDetail(d);
      setCheckpoints(normalizeCheckpoints(d.checkpoints as Array<CheckpointInfo | string>));
      clearOptimisticIfPersisted(chatId, d.messages);
      const terminalRun = liveRunsRef.current[chatId];
      if (
        terminalRun &&
        terminalRun.source === "local" &&
        terminalRun.status !== "thinking" &&
        terminalRun.status !== "stopping" &&
        detailHasPartial(d.messages, terminalRun)
      ) {
        setLiveRuns((prev) => {
          const current = prev[chatId];
          if (!current || current.token !== terminalRun.token) return prev;
          const copy = { ...prev };
          delete copy[chatId];
          return copy;
        });
      }
      setLiveCheckpoints((prev) => {
        if (!prev[chatId]) return prev;
        const copy = { ...prev };
        delete copy[chatId];
        return copy;
      });
      const chat = d.chat;
      if (chat.mode === "cloud" && chat.cloudChatId) {
        await loadCloudDetail(chat.cloudChatId, chat.id);
      } else {
        setCloudMessages([]);
        setCloudMessagesChatId(null);
      }
      await refreshWorkspaceFiles(chatId);
      await refreshSubagents(chatId);
      return d;
    },
    [clearOptimisticIfPersisted, loadCloudDetail, refreshSubagents, refreshWorkspaceFiles],
  );

  const openChat = useCallback(
    async (chatId: string) => {
      activeChatIdRef.current = chatId;
      setActiveChatId(chatId);
      setLocalError(null);
      setInput("");
      setAttachments([]);
      setRestoreTarget(null);
      setPreviewTarget(null);
      setSubagentModalChatId(null);
      setSubagentSelectedId(null);
      previewCacheRef.current.clear();
      try {
        await loadDetail(chatId);
      } catch (err) {
        if (activeChatIdRef.current === chatId) {
          setLocalError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [loadDetail],
  );

  const refreshTasks = useCallback(async () => {
    try {
      const res = await ipc.cloudApi("GET", "/api/native/v1/cloud/tasks");
      if (res.status < 400) {
        setTasks(((res.body.tasks as CloudTask[]) ?? []).filter(Boolean));
      }
    } catch {
      // Best effort; opening the dialog also refreshes.
    }
  }, []);

    const scheduleEventsReconnect = useCallback((delay: number) => {
    if (eventsReconnectTimerRef.current) {
      window.clearTimeout(eventsReconnectTimerRef.current);
      eventsReconnectTimerRef.current = null;
    }
    void cursorWriteChainRef.current.finally(() => {
      if (!authStatusRef.current?.loggedIn) return;
      if (eventsReconnectTimerRef.current) {
        window.clearTimeout(eventsReconnectTimerRef.current);
      }
      eventsReconnectTimerRef.current = window.setTimeout(() => {
        eventsReconnectTimerRef.current = null;
        startEventsStreamRef.current();
      }, delay);
    });
  }, []);

  const startEventsStream = useCallback(() => {
    if (!authStatusRef.current?.loggedIn) return;
    if (eventsStreamRef.current && !eventsStreamRef.current.cancel) return;
    const requestId = uid("events");
    eventsStreamRef.current = { requestId, cancel: false };
    streamsRef.current[requestId] = { kind: "events", cancel: false };
    const path = `/api/native/v1/events?after=${eventCursorRef.current}`;
    const onEnd = () => {
      const current = eventsStreamRef.current;
      if (!current || current.requestId !== requestId) return;
      if (current.cancel) return;
      delete streamsRef.current[requestId];
      eventsStreamRef.current = null;
      scheduleEventsReconnect(2500);
    };
    void ipc.cloudSseGet(requestId, path).then(onEnd, onEnd);
  }, [scheduleEventsReconnect]);
  startEventsStreamRef.current = startEventsStream;

  const stopEventsStream = useCallback(() => {
    if (eventsReconnectTimerRef.current) {
      window.clearTimeout(eventsReconnectTimerRef.current);
      eventsReconnectTimerRef.current = null;
    }
    const current = eventsStreamRef.current;
    if (current) {
      current.cancel = true;
      const stream = streamsRef.current[current.requestId];
      if (stream) stream.cancel = true;
      delete streamsRef.current[current.requestId];
      void ipc.cloudSseCancel(current.requestId).catch(() => undefined);
      eventsStreamRef.current = null;
    }
    for (const [requestId, stream] of Object.entries(streamsRef.current)) {
      if (stream.kind === "events") {
        stream.cancel = true;
        delete streamsRef.current[requestId];
        void ipc.cloudSseCancel(requestId).catch(() => undefined);
      }
    }
  }, []);

  const finalizeRun = useCallback(
    (
      chatId: string,
      persistedMessages: Array<LocalMessage | CloudMessage> | null,
      outcome: FinalizeOutcome,
    ) => {
      setOptimisticByChat((prev) => {
        const optimistic = prev[chatId];
        if (!optimistic) return prev;
        const persisted =
          persistedMessages?.some(
            (m) => m.role === "user" && contentMatchesPrompt(String(m.content ?? ""), optimistic.content),
          ) ?? false;
        if (!persisted && !outcome.forceClearOptimistic) return prev;
        const copy = { ...prev };
        delete copy[chatId];
        return copy;
      });
      setLiveCheckpoints((prev) => {
        if (!prev[chatId]) return prev;
        const copy = { ...prev };
        delete copy[chatId];
        return copy;
      });
      setLiveRuns((prev) => {
        const run = prev[chatId];
        if (!run) return prev;
        if (outcome.token && run.token !== outcome.token) return prev;
        const hasPartial = runHasPartial(run);
        const persistedPartial = persistedMessages ? detailHasPartial(persistedMessages, run) : false;
        const cancelled = Boolean(outcome.cancelled || run.cancelled);
        const ok = outcome.ok ?? (run.status === "completed" && !run.error && !cancelled);
        const error = outcome.error ?? run.error;
        const keepPartial = hasPartial && !persistedPartial;
        const keepErrorBubble = Boolean(error) && !ok && !cancelled && !persistedPartial;
        if (keepPartial || keepErrorBubble) {
          return {
            ...prev,
            [chatId]: {
              ...run,
              status: cancelled ? "stopped" : ok ? "completed" : "error",
              cancelled,
              error: cancelled ? undefined : error,
            },
          };
        }
        const copy = { ...prev };
        delete copy[chatId];
        return copy;
      });
    },
    [],
  );

  const loadCloudForRun = useCallback(
    async (chatId: string, cloudChatId?: string) => {
      if (!cloudChatId) return null;
      try {
        const result = await loadCloudDetail(cloudChatId, chatId);
        return result?.messages ?? null;
      } catch {
        return null;
      }
    },
    [loadCloudDetail],
  );

  const reloadCloudAndFinalize = useCallback(
    async (
      chatId: string,
      cloudChatId: string | undefined,
      token: string | undefined,
      outcome: FinalizeOutcome,
    ) => {
      const messages = await loadCloudForRun(chatId, cloudChatId);
      const pending = pendingSendRef.current[chatId];
      if (pending && pending.prompt) {
        const persistedUser =
          messages?.some(
            (m) => m.role === "user" && contentMatchesPrompt(String(m.content ?? ""), pending.prompt),
          ) ?? false;
        if (!persistedUser && outcome.error && !outcome.cancelled && outcome.ok === false) {
          setOptimisticByChat((prev) =>
            prev[chatId]
              ? { ...prev, [chatId]: { ...prev[chatId], error: outcome.error } }
              : prev,
          );
          if (activeChatIdRef.current === chatId) {
            setInput((current) => (current ? current : pending.prompt));
            setAttachments((current) => (current.length ? current : pending.attachments));
          }
        }
        if (persistedUser || outcome.ok || outcome.cancelled) {
          delete pendingSendRef.current[chatId];
        }
      }
      finalizeRun(chatId, messages, { ...outcome, token });
    },
    [finalizeRun, loadCloudForRun],
  );

  const handleNativeEvent = useCallback(
    (requestId: string, type: string, data: unknown) => {
      const stream = streamsRef.current[requestId];
      if (!stream || stream.kind !== "events" || stream.cancel) return;
      const current = eventsStreamRef.current;
      if (!current || current.requestId !== requestId) return;
      if (type === "__end" || type === "__error") {
        delete streamsRef.current[requestId];
        eventsStreamRef.current = null;
        if (type === "__error") {
          const now = Date.now();
          if (now - lastEventsErrorToastRef.current > 30_000) {
            lastEventsErrorToastRef.current = now;
            toast("Event stream disconnected; retrying…", "warn");
          }
        }
        scheduleEventsReconnect(type === "__error" ? 5000 : 1500);
        return;
      }
      if (type !== "native_event") return;
      const event = data as { id: number; type: string; payload: Record<string, unknown> };
      if (typeof event.id === "number") {
        if (event.id <= eventCursorRef.current) return;
        eventCursorRef.current = Math.max(eventCursorRef.current, event.id);
        const nextCursor = eventCursorRef.current;
        cursorWriteChainRef.current = cursorWriteChainRef.current
          .then(() => ipc.nativeEventsCursorSet(nextCursor))
          .catch(() => undefined);
      }
      if (event.type === "cloud_task.completed") {
        const task = event.payload.task as CloudTask | undefined;
        const taskId = String(task?.id ?? event.payload.taskId ?? "");
        const key = `completed:${taskId || JSON.stringify(event.payload)}`;
        if (!notifiedCloudTaskRef.current.has(key)) {
          notifiedCloudTaskRef.current.add(key);
          toast(
            `Cloud task completed${task?.title ? `: ${task.title}` : taskId ? ` (${taskId})` : ""}`,
            "ok",
          );
        }
        void refreshTasks();
        void loadChats();
      } else if (event.type === "cloud_task.failed") {
        const task = event.payload.task as CloudTask | undefined;
        const taskId = String(task?.id ?? event.payload.taskId ?? "");
        const key = `failed:${taskId || JSON.stringify(event.payload)}`;
        if (!notifiedCloudTaskRef.current.has(key)) {
          notifiedCloudTaskRef.current.add(key);
          toast(
            `Cloud task failed: ${String(
              event.payload.errorMessage ?? task?.errorMessage ?? "unknown error",
            )}`,
            "error",
          );
        }
        void refreshTasks();
        void loadChats();
      } else if (event.type === "cloud_task.cancelled") {
        const taskId = String(
          event.payload.taskId ?? (event.payload.task as CloudTask | undefined)?.id ?? "",
        );
        if (taskId) notifiedCloudTaskRef.current.add(`cancelled:${taskId}`);
        void refreshTasks();
        void loadChats();
      } else if (event.type === "handoff.updated") {
        void loadChats();
        if (activeChatIdRef.current) void loadDetail(activeChatIdRef.current).catch(() => undefined);
      } else if (event.type === "device.revoked") {
        toast("This device was revoked. Please sign in again.", "error");
        void signOutRef.current();
      } else if (event.type === "system.notice") {
        const key = `notice:${String(event.id)}`;
        if (!notifiedCloudTaskRef.current.has(key)) {
          notifiedCloudTaskRef.current.add(key);
          toast(String(event.payload.message ?? "Notice"), "warn");
        }
      }
    },
    [loadChats, loadDetail, refreshTasks, scheduleEventsReconnect, toast],
  );

  const handleCloudSse = useCallback(
    (payload: SsePayload) => {
      const { requestId, type, data } = payload;
      const stream = streamsRef.current[requestId];
      if (!stream) return;
      if (stream.kind === "events") {
        handleNativeEvent(requestId, type, data);
        return;
      }
      if (stream.kind !== "cloudsend" || !stream.chatId) return;
      const chatId = stream.chatId;
      const streamCloudChatId = stream.cloudChatId;
      const streamToken = stream.token;
      const d = (data ?? {}) as Record<string, unknown>;

      if (type === "__error") {
        const msg =
          (typeof d.message === "string" ? d.message : undefined) ??
          (d.error as { message?: string; error?: { message?: string } } | undefined)?.message ??
          (d.error as { error?: { message?: string } } | undefined)?.error?.message ??
          "Cloud request failed";
        delete streamsRef.current[requestId];
        toast(msg, "error");
        setLiveRuns((prev) => {
          const run = prev[chatId];
          if (!run) return prev;
          if (streamToken && run.token !== streamToken) return prev;
          return { ...prev, [chatId]: { ...run, status: "error", error: run.error ?? msg } };
        });
        void reloadCloudAndFinalize(chatId, streamCloudChatId, streamToken, {
          ok: false,
          error: msg,
        });
        return;
      }

      if (type === "__end") {
        delete streamsRef.current[requestId];
        const run = liveRunsRef.current[chatId];
        if (streamToken && run && run.token !== streamToken) return;
        const cancelled = Boolean(stream.cancel || run?.cancelled);
        const observedOk = run
          ? run.status !== "error" && !run.error && !cancelled
          : undefined;
        const error = run?.error;
        void loadChats();
        void reloadCloudAndFinalize(chatId, streamCloudChatId, streamToken, {
          ok: cancelled ? false : observedOk,
          cancelled,
          error,
          forceClearOptimistic: observedOk === true,
        });
        return;
      }

      if (type === "title") {
        const title = String(d.title ?? "").trim();
        if (title) {
          void persistLocalTitle(chatId, title);
          void loadChats();
        }
        return;
      }

      if (type === "error") {
        const inner = (d.error as { message?: string } | undefined)?.message;
        const msg = String(d.message ?? inner ?? "Cloud error");
        toast(msg, "error");
      }

      setLiveRuns((prev) => {
        const existing = prev[chatId];
        if (existing) {
          if (streamToken && existing.token !== streamToken) return prev;
          const next = applyCloudSseEvent(existing, type, data);
          return next === existing ? prev : { ...prev, [chatId]: next };
        }
        const created: LiveRun = {
          chatId,
          token: streamToken ?? uid("run"),
          parts: [],
          status: "thinking",
          source: "cloud",
        };
        return { ...prev, [chatId]: applyCloudSseEvent(created, type, data) };
      });

      if (type === "done") {
        void loadChats();
      }
    },
    [handleNativeEvent, loadChats, persistLocalTitle, reloadCloudAndFinalize, toast],
  );

    const createChat = useCallback(async () => {
    try {
      const s = settingsRef.current;
      const allowed = allowedModesFor(authStatusRef.current);
      const preferred = (s?.defaultMode ?? "local") as RuntimeMode;
      const mode = allowed.includes(preferred) ? preferred : (allowed[0] ?? "local");
      const chat = await ipc.localChatCreate(undefined, undefined, mode);
      await loadChats();
      await openChat(chat.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [loadChats, openChat, toast]);

  const updateActiveChat = useCallback(
    async (patch: {
      title?: string;
      model?: string;
      mode?: string;
      permissionMode?: string;
      reasoningEffort?: string;
      customAgentId?: string | null;
      customAgentPrompt?: string | null;
    }) => {
      const chatId = activeChatIdRef.current;
      if (!chatId) return;
      try {
        const updated = await ipc.localChatUpdate({ chatId, ...patch });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setDetail((prev) =>
          prev && prev.chat.id === updated.id ? { ...prev, chat: updated } : prev,
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [toast],
  );

  const selectModelOrAgent = useCallback(
    async (value: string) => {
      const chat = activeChatRef.current;
      if (!chat) return;
      if (value.startsWith("agent:")) {
        const agentId = value.slice("agent:".length);
        const agent = customAgents.find((a) => a.id === agentId);
        if (!agent) {
          toast("That agent is no longer available. Refreshing agents…", "warn");
          void refreshAgents();
          return;
        }
        await updateActiveChat({
          customAgentId: agent.id,
          customAgentPrompt: agent.systemPrompt,
          model: agent.model,
        });
        if (chat.mode === "cloud" && chat.cloudChatId) {
          try {
            const res = await ipc.cloudApi(
              "PATCH",
              `/api/native/v1/chats/${encodeURIComponent(chat.cloudChatId)}`,
              { customAgentId: agent.id, model: agent.model },
            );
            if (res.status >= 400) {
              const msg =
                (res.body.error as { message?: string } | undefined)?.message ??
                "Could not bind the agent on the cloud chat";
              toast(msg, "warn");
            }
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), "warn");
          }
        }
        return;
      }
      await updateActiveChat({ model: value, customAgentId: null, customAgentPrompt: null });
      if (chat.mode === "cloud" && chat.cloudChatId) {
        try {
          const res = await ipc.cloudApi(
            "PATCH",
            `/api/native/v1/chats/${encodeURIComponent(chat.cloudChatId)}`,
            { model: value, customAgentId: null },
          );
          if (res.status >= 400) {
            const msg =
              (res.body.error as { message?: string } | undefined)?.message ??
              "Could not update the cloud chat model";
            toast(msg, "warn");
          }
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "warn");
        }
      }
    },
    [customAgents, refreshAgents, toast, updateActiveChat],
  );

  const deleteChatById = useCallback(
    async (chatId: string) => {
      setConfirmDeleteChatId(null);
      if (liveRunsRef.current[chatId]) {
        toast("A run is active for this chat. Stop it before deleting.", "error");
        return;
      }
      try {
        await ipc.localChatDelete(chatId);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        return;
      }
      const list = await loadChats();
      if (activeChatIdRef.current === chatId) {
        if (list.length > 0) await openChat(list[0]!.id);
        else {
          setActiveChatId(null);
          activeChatIdRef.current = null;
          setDetail(null);
          setCheckpoints([]);
          setCloudMessages([]);
          setCloudMessagesChatId(null);
          setSubagentRunsByChat({});
        }
      }
    },
    [loadChats, openChat, toast],
  );

  const attachFiles = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    const paths = await openFiles();
    if (!paths.length) return;
    if (chat.mode === "cloud") {
      setAttachments((prev) => [
        ...prev,
        ...paths.map((p) => ({
          id: uid("file"),
          fileName: p.split(/[\\/]/).pop() ?? p,
          absPath: p,
        })),
      ]);
      return;
    }
    try {
      const uploaded = await ipc.localAttachFiles(chat.id, paths);
      setAttachments((prev) => [
        ...prev,
        ...uploaded.map((u) => ({
          id: String(u.id ?? uid("att")),
          fileName: String(u.fileName ?? "file"),
          path: String(u.path ?? ""),
          size: Number(u.size ?? 0),
          mimeType: u.mimeType,
        })),
      ]);
      await refreshWorkspaceFiles(chat.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [refreshWorkspaceFiles, toast]);

  const attachPastedFiles = useCallback(
    async (chat: LocalChat, files: File[]) => {
      if (isChatLocked(chat)) return;
      try {
        const timestamp = Date.now();
        const payload = await Promise.all(
          files.map(async (file, index) => ({
            fileName: pastedFileName(file, timestamp, index),
            mimeType: file.type || "application/octet-stream",
            dataBase64: await fileToBase64(file),
          })),
        );
        const uploaded = await ipc.localAttachBytes(chat.id, payload);
        if (!uploaded.length) return;
        if (chat.mode === "cloud") {
          const relativePaths = uploaded
            .map((u) => String(u.path ?? ""))
            .filter((path) => path.length > 0);
          let cloudRecords: Array<Record<string, unknown>> = [];
          if (relativePaths.length) {
            try {
              cloudRecords = (await ipc.cloudAttachmentUploadWorkspace(
                chat.id,
                relativePaths,
              )) as Array<Record<string, unknown>>;
            } catch (err) {
              toast(
                `Cloud attachment upload failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
                "warn",
              );
            }
          }
          setAttachments((prev) => [
            ...prev,
            ...uploaded.map((u, index) => {
              const cloud =
                cloudRecords[index] ??
                cloudRecords.find(
                  (record) => String(record.fileName ?? "") === String(u.fileName ?? ""),
                );
              return {
                id: String(cloud?.id ?? u.id ?? uid("att")),
                fileName: String(
                  cloud?.fileName ?? u.fileName ?? payload[index]?.fileName ?? "file",
                ),
                path: String(u.path ?? ""),
                size: Number(cloud?.size ?? u.size ?? 0),
                mimeType: payload[index]?.mimeType,
                cloudId: cloud?.id ? String(cloud.id) : undefined,
              };
            }),
          ]);
        } else {
          setAttachments((prev) => [
            ...prev,
            ...uploaded.map((u, index) => ({
              id: String(u.id ?? uid("att")),
              fileName: String(u.fileName ?? payload[index]?.fileName ?? "file"),
              path: String(u.path ?? ""),
              size: Number(u.size ?? 0),
              mimeType: payload[index]?.mimeType,
            })),
          ]);
        }
        await refreshWorkspaceFiles(chat.id);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [refreshWorkspaceFiles, toast],
  );

  const onComposerPaste = useCallback(
    (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const chat = activeChatRef.current;
      if (!chat) return;
      const files = clipboardFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      if (isChatLocked(chat)) return;
      void attachPastedFiles(chat, files);
    },
    [attachPastedFiles],
  );

  const send = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat || !input.trim()) return;
    if (sendLockRef.current) return;
    if (liveRunsRef.current[chat.id]) return;
    if (isChatLocked(chat)) return;
    if (!allowedModesFor(authStatusRef.current).includes(chat.mode as RuntimeMode)) {
      toast("This run mode is disabled by the server.", "warn");
      return;
    }
    const prompt = input.trim();
    const attached = attachments;
    sendLockRef.current = true;
    const optimistic: OptimisticMessage = {
      id: uid("opt"),
      chatId: chat.id,
      content: prompt,
      attachments: attached.map((a) => ({
        fileName: a.fileName,
        size: a.size,
        mimeType: a.mimeType,
        path: a.path,
      })),
      createdAt: new Date().toISOString(),
    };
    setOptimisticByChat((prev) => ({ ...prev, [chat.id]: optimistic }));
    setInput("");
    setAttachments([]);
    pendingSendRef.current[chat.id] = { prompt, attachments: attached };

    const failPrePersist = (message: string) => {
      toast(message, "error");
      sendLockRef.current = false;
      delete pendingSendRef.current[chat.id];
      setOptimisticByChat((prev) =>
        prev[chat.id] ? { ...prev, [chat.id]: { ...prev[chat.id], error: message } } : prev,
      );
      if (activeChatIdRef.current === chat.id) {
        setInput((current) => (current ? current : prompt));
        setAttachments((current) => (current.length ? current : attached));
      }
    };

    if (chat.mode === "cloud") {
      let cloudChatId = chat.cloudChatId;
      try {
        if (!cloudChatId) {
          const created = await ipc.cloudApi("POST", "/api/native/v1/chats", {
            model: chat.model || undefined,
            title: chat.title === "New chat" ? undefined : chat.title,
            webSearchEnabled: true,
            ...(chat.customAgentId ? { customAgentId: chat.customAgentId } : {}),
          });
          if (created.status >= 400) {
            const message =
              (created.body.error as { message?: string } | undefined)?.message ??
              "Could not create cloud chat";
            throw new Error(message);
          }
          cloudChatId = String((created.body.chat as { id?: string } | undefined)?.id ?? "");
          if (!cloudChatId) throw new Error("Cloud chat id missing");
          const linked = await ipc.localChatLinkCloud(chat.id, cloudChatId, "on_cloud");
          setChats((prev) => prev.map((c) => (c.id === linked.id ? linked : c)));
          setDetail((prev) =>
            prev && prev.chat.id === linked.id ? { ...prev, chat: linked } : prev,
          );
        }
        const attachmentIds: string[] = [];
        const absolutePaths: string[] = [];
        const workspacePaths: string[] = [];
        for (const attachment of attached) {
          if (attachment.cloudId) attachmentIds.push(attachment.cloudId);
          else if (attachment.absPath) absolutePaths.push(attachment.absPath);
          else if (attachment.path) workspacePaths.push(attachment.path);
        }
        if (absolutePaths.length) {
          const uploaded = await ipc.cloudAttachmentUpload(absolutePaths);
          for (const record of uploaded) {
            if (record.id) attachmentIds.push(String(record.id));
          }
        }
        if (workspacePaths.length) {
          const uploaded = await ipc.cloudAttachmentUploadWorkspace(chat.id, workspacePaths);
          for (const record of uploaded) {
            if (record.id) attachmentIds.push(String(record.id));
          }
        }
        const requestId = uid("cloud");
        const token = uid("run");
        streamsRef.current[requestId] = {
          kind: "cloudsend",
          chatId: chat.id,
          cloudChatId,
          token,
        };
        setLiveRuns((prev) => ({
          ...prev,
          [chat.id]: {
            chatId: chat.id,
            token,
            parts: [],
            status: "thinking",
            source: "cloud",
          },
        }));
        const sendBody: Record<string, unknown> = {
          content: prompt,
          attachments: attachmentIds,
          agentEnabled: true,
        };
        const effort = chat.reasoningEffort ?? settingsRef.current?.reasoningEffort;
        if (effort && ["low", "medium", "high", "max"].includes(effort)) {
          sendBody.reasoningEffort = effort;
        }
        void ipc
          .cloudSsePost(
            requestId,
            `/api/native/v1/chats/${encodeURIComponent(cloudChatId)}/messages`,
            sendBody,
          )
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            toast(message, "error");
            delete streamsRef.current[requestId];
            setLiveRuns((prev) => {
              const run = prev[chat.id];
              if (!run || run.token !== token) return prev;
              if (!runHasPartial(run)) {
                const copy = { ...prev };
                delete copy[chat.id];
                return copy;
              }
              return { ...prev, [chat.id]: { ...run, status: "error", error: message } };
            });
            setOptimisticByChat((prev) =>
              prev[chat.id]
                ? { ...prev, [chat.id]: { ...prev[chat.id], error: message } }
                : prev,
            );
            if (activeChatIdRef.current === chat.id) {
              setInput((current) => (current ? current : prompt));
              setAttachments((current) => (current.length ? current : attached));
            }
            delete pendingSendRef.current[chat.id];
            sendLockRef.current = false;
          })
          .finally(() => {
            sendLockRef.current = false;
          });
      } catch (err) {
        failPrePersist(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const relativePaths = attached
      .map((attachment) => attachment.path)
      .filter((path): path is string => Boolean(path));
    try {
      const token = uid("run");
      setLiveRuns((prev) => ({
        ...prev,
        [chat.id]: {
          chatId: chat.id,
          token,
          parts: [],
          status: "thinking",
          source: "local",
        },
      }));
      void ipc
        .localChatSend(chat.id, prompt, relativePaths.length ? relativePaths : null)
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          toast(message, "error");
          sendLockRef.current = false;
          delete pendingSendRef.current[chat.id];
          setOptimisticByChat((prev) =>
            prev[chat.id]
              ? { ...prev, [chat.id]: { ...prev[chat.id], error: message } }
              : prev,
          );
          if (activeChatIdRef.current === chat.id) {
            setInput((current) => (current ? current : prompt));
            setAttachments((current) => (current.length ? current : attached));
          }
          setLiveRuns((prev) => {
            const run = prev[chat.id];
            if (!run || run.token !== token) return prev;
            if (!runHasPartial(run)) {
              const copy = { ...prev };
              delete copy[chat.id];
              return copy;
            }
            return { ...prev, [chat.id]: { ...run, status: "error", error: message } };
          });
        })
        .finally(() => {
          sendLockRef.current = false;
        });
    } catch (err) {
      failPrePersist(err instanceof Error ? err.message : String(err));
    }
  }, [attachments, input, toast]);

    const stop = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    const run = liveRunsRef.current[chat.id];
    if (!run) return;
    sendLockRef.current = false;
    if (run.source === "cloud") {
      let cloudChatId = chat.cloudChatId;
      for (const [requestId, stream] of Object.entries(streamsRef.current)) {
        if (stream.kind === "cloudsend" && stream.chatId === chat.id) {
          stream.cancel = true;
          if (stream.cloudChatId) cloudChatId = stream.cloudChatId;
          void ipc.cloudSseCancel(requestId).catch(() => undefined);
        }
      }
      setLiveRuns((prev) => {
        const current = prev[chat.id];
        if (!current) return prev;
        return {
          ...prev,
          [chat.id]: {
            ...current,
            cancelled: true,
            status: current.status === "completed" ? "completed" : "stopping",
          },
        };
      });
      const activeCloudChatId = cloudChatId;
      if (activeCloudChatId) {
        try {
          const res = await ipc.cloudApi(
            "GET",
            `/api/native/v1/chats/${encodeURIComponent(activeCloudChatId)}`,
          );
          const sessionId = (res.body.chat as { agentSession?: { id?: string } } | undefined)
            ?.agentSession?.id;
          if (sessionId) {
            await ipc.cloudApi(
              "POST",
              `/api/native/v1/agent/sessions/${encodeURIComponent(sessionId)}/stop`,
              {},
            );
          }
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "warn");
        }
      }
      const token = run.token;
      window.setTimeout(() => {
        const currentRun = liveRunsRef.current[chat.id];
        if (!currentRun || currentRun.token !== token) return;
        const cloudId = activeChatRef.current?.cloudChatId ?? activeCloudChatId ?? undefined;
        void reloadCloudAndFinalize(chat.id, cloudId, token, { cancelled: true, ok: false });
      }, 2500);
      return;
    }
    setLiveRuns((prev) => {
      const current = prev[chat.id];
      if (!current) return prev;
      return { ...prev, [chat.id]: { ...current, cancelled: true, status: "stopping" } };
    });
    try {
      await ipc.localCancel(chat.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [reloadCloudAndFinalize, toast]);

  const stopChatRunAndWait = useCallback(
    async (chatId: string): Promise<boolean> => {
      const initial = liveRunsRef.current[chatId];
      if (!initial) return true;
      await stop();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        if (!liveRunsRef.current[chatId]) return true;
        if (
          initial.source === "cloud" &&
          ["stopping", "stopped", "completed", "error"].includes(
            liveRunsRef.current[chatId]?.status ?? "",
          )
        ) {
          await new Promise((resolve) => window.setTimeout(resolve, 2500));
          break;
        }
      }
      if (liveRunsRef.current[chatId] && initial.source === "cloud") {
        return true;
      }
      return !liveRunsRef.current[chatId];
    },
    [stop],
  );

  const pushToCloud = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    if (chat.ownerState === "migrating" || chat.ownerState === "on_cloud" || chat.mode === "cloud") {
      toast("This chat is already on the cloud. Pull it to this desktop to work on it locally.", "warn");
      return;
    }
    setHandoffBusy(true);
    try {
      const stopped = await stopChatRunAndWait(chat.id);
      if (!stopped) {
        throw new Error("Could not stop the active local run before pushing. Stop it and try again.");
      }
      await ipc.localHandoffPush(chat.id, true, PUSH_TO_CLOUD_INSTRUCTION);
      await loadChats();
      await loadDetail(chat.id);
      toast(
        "Chat pushed to the cloud and the agent is continuing there. This chat is locked here until you pull it back.",
        "ok",
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setHandoffBusy(false);
    }
  }, [loadChats, loadDetail, stopChatRunAndWait, toast]);

  const pullToDesktop = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    if (!chat.cloudChatId) {
      toast("This chat has no cloud copy yet. Push it to the cloud first.", "warn");
      return;
    }
    setHandoffBusy(true);
    try {
      await stopChatRunAndWait(chat.id);
      const res = await ipc.localHandoffPull(chat.cloudChatId, chat.id, false);
      await loadChats();
      await loadDetail(res.localChatId ? String(res.localChatId) : chat.id);
      toast(`Pulled ${String(res.messageCount ?? 0)} messages to this device`, "ok");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setHandoffBusy(false);
    }
  }, [loadChats, loadDetail, stopChatRunAndWait, toast]);

  const openTasks = useCallback(async () => {
    setTasksOpen(true);
    setTaskResult(null);
    try {
      const res = await ipc.cloudApi("GET", "/api/native/v1/cloud/tasks");
      if (res.status < 400) setTasks(((res.body.tasks as CloudTask[]) ?? []).filter(Boolean));
      else toast("Could not load cloud tasks", "error");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [toast]);

  const createCloudTask = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat || !taskPrompt.trim()) return;
    try {
      const res = await ipc.cloudApi("POST", "/api/native/v1/cloud/tasks", {
        parentLocalChatId: chat.id,
        prompt: taskPrompt.trim(),
        title: taskTitle.trim() || undefined,
        wakeOnComplete: taskWakeOnComplete,
      });
      if (res.status >= 400) {
        const msg =
          (res.body.error as { message?: string } | undefined)?.message ?? "Task failed";
        throw new Error(msg);
      }
      setTaskPrompt("");
      setTaskTitle("");
      setTaskWakeOnComplete(false);
      toast("Cloud task queued", "ok");
      await openTasks();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [openTasks, taskPrompt, taskTitle, taskWakeOnComplete, toast]);

  const cancelCloudTask = useCallback(
    async (taskId: string) => {
      const res = await ipc.cloudApi(
        "POST",
        `/api/native/v1/cloud/tasks/${encodeURIComponent(taskId)}/cancel`,
        {},
      );
      if (res.status >= 400) toast("Cancel failed", "error");
      else await openTasks();
    },
    [openTasks, toast],
  );

  const showTaskResult = useCallback(
    async (task: CloudTask) => {
      const res = await ipc.cloudApi(
        "GET",
        `/api/native/v1/cloud/tasks/${encodeURIComponent(task.id)}/result`,
      );
      if (res.status < 400) setTaskResult(res.body);
      else toast("No result yet", "warn");
    },
    [toast],
  );

  const downloadTaskArtifact = useCallback(
    async (taskId: string, name: string) => {
      try {
        const dest = await pickSavePath(name);
        if (!dest) return;
        const path = `/api/native/v1/cloud/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(name)}`;
        await ipc.cloudDownloadFile(path, dest);
        toast(`Saved to ${dest}`, "ok");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [toast],
  );

  const continueTaskInChat = useCallback(
    async (task: CloudTask) => {
      const parentId = task.parentLocalChatId;
      const parent = chatsRef.current.find((c) => c.id === parentId);
      if (!parent) {
        toast("Parent chat not found.", "warn");
        return;
      }
      if (liveRunsRef.current[parent.id]) {
        toast("That chat is busy; stop the active run first.", "warn");
        return;
      }
      setTasksOpen(false);
      await openChat(parent.id);
      toast("Continuing cloud task in chat", "ok");
      try {
        const res = await ipc.localTaskWake(parent.id, task.id, true);
        await loadChats();
        if (activeChatIdRef.current === parent.id) {
          await loadDetail(parent.id).catch(() => undefined);
        }
        if (res && res.woken === false && res.alreadyConsumed === true) {
          toast("That task result was already continued in this chat.", "warn");
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [loadChats, loadDetail, openChat, toast],
  );

  const signOut = useCallback(async () => {
    stopEventsStream();
    for (const [requestId, stream] of Object.entries(streamsRef.current)) {
      if (stream.kind === "cloudsend") {
        stream.cancel = true;
        void ipc.cloudSseCancel(requestId).catch(() => undefined);
        delete streamsRef.current[requestId];
      }
    }
    await ipc.authLogout().catch(() => undefined);
    authStatusRef.current = null;
    setAuthStatus(null);
    setChats([]);
    setActiveChatId(null);
    activeChatIdRef.current = null;
    setDetail(null);
    setCloudMessages([]);
    setCloudMessagesChatId(null);
    setLiveRuns({});
    setOptimisticByChat({});
    setCheckpoints([]);
    setLiveCheckpoints({});
    setModels([]);
    setProviderMeta([]);
    setCustomAgents([]);
    setCloudTools([]);
    sendLockRef.current = false;
  }, [stopEventsStream]);
  signOutRef.current = signOut;

  const handleApproval = useCallback(
    async (decision: "allow_once" | "allow_session" | "deny") => {
      const chatId = activeChatIdRef.current;
      const run = chatId ? liveRunsRef.current[chatId] : undefined;
      if (!chatId || !run?.pendingApproval) return;
      const callId = run.pendingApproval.toolCallId;
      setLiveRuns((prev) => {
        const cur = prev[chatId];
        if (!cur) return prev;
        return { ...prev, [chatId]: { ...cur, pendingApproval: undefined } };
      });
      try {
        await ipc.localApprove(chatId, callId, decision);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [toast],
  );

  const requestRestoreCheckpoint = useCallback(
    (cp: CheckpointInfo) => {
      const chatId = activeChatIdRef.current;
      if (!chatId) return;
      if (liveRunsRef.current[chatId]) {
        toast("Stop the active run before restoring a checkpoint.", "warn");
        return;
      }
      setRestoreTarget(cp);
    },
    [toast],
  );

  const confirmRestoreCheckpoint = useCallback(async () => {
    const cp = restoreTarget;
    const chatId = activeChatIdRef.current;
    if (!cp || !chatId) return;
    if (liveRunsRef.current[chatId]) {
      toast("Stop the active run before restoring a checkpoint.", "warn");
      return;
    }
    setRestoring(true);
    try {
      const result = await ipc.checkpointRestore(chatId, cp.id);
      if (result && result.ok === false) throw new Error("Checkpoint restore failed.");
      const legacy = Boolean(cp.legacy || result?.legacy);
      const messagesRestored = result?.messagesRestored ?? !legacy;
      if (legacy) {
        toast("Workspace restored from legacy checkpoint (messages were not restored).", "warn");
      } else if (messagesRestored) {
        toast(
          result?.messageCount !== undefined
            ? `Workspace and ${result.messageCount} message(s) restored.`
            : "Workspace and conversation restored.",
          "ok",
        );
      } else {
        toast("Workspace restored from checkpoint.", "ok");
      }
      setRestoreTarget(null);
      void loadChats();
      if (activeChatIdRef.current === chatId) {
        try {
          await loadDetail(chatId);
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRestoring(false);
    }
  }, [loadChats, loadDetail, restoreTarget, toast]);

  const applySettings = useCallback(
    async (next: DesktopSettings) => {
      try {
        const saved = await ipc.settingsUpdate(next);
        setSettings(saved);
        applyTheme(saved.theme);
        applyUiStyle(saved.uiStyle);
        if (saved.baseUrl !== settingsRef.current?.baseUrl) {
          const status = await ipc.authStatus();
          authStatusRef.current = status;
          setAuthStatus(status);
          if (!status.loggedIn) stopEventsStream();
        }
        toast("Settings saved", "ok");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        throw err;
      }
    },
    [applyTheme, applyUiStyle, stopEventsStream, toast],
  );

    const boot = useCallback(async () => {
    setLoading(true);
    try {
      const appInfo = await ipc.appInfo();
      setInfo(appInfo);
      const s = await ipc.settingsGet();
      setSettings(s);
      applyTheme(s.theme);
      applyUiStyle(s.uiStyle);
      const status = await ipc.authStatus();
      authStatusRef.current = status;
      setAuthStatus(status);
      const cursor = await ipc.nativeEventsCursorGet().catch(() => 0);
      eventCursorRef.current = cursor;
      if (status.loggedIn) {
        const list = await loadChats();
        if (list.length > 0) await openChat(list[0]!.id);
        void refreshModels().catch(() => undefined);
        void refreshCloudTools().catch(() => undefined);
        void refreshAgents().catch(() => undefined);
        startEventsStream();
        void (async () => {
          try {
            await ipc.bootstrapGet();
            const latest = await ipc.authStatus();
            authStatusRef.current = latest;
            setAuthStatus(latest);
            void refreshModels().catch(() => undefined);
            void refreshCloudTools().catch(() => undefined);
            void refreshAgents().catch(() => undefined);
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), "warn");
          }
        })();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [
    applyTheme,
    applyUiStyle,
    loadChats,
    openChat,
    refreshAgents,
    refreshCloudTools,
    refreshModels,
    startEventsStream,
    toast,
  ]);

  useEffect(() => {
    void boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Event listeners ────────────────────────────────────────────────────────
  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    const setup = async () => {
      unlisteners.push(
        await events.onAgentEvent((payload) => {
          const { chatId, event, subagentId, parentToolCallId } = payload;
          if (payload.checkpoint) {
            const checkpointId = String(payload.checkpoint);
            setLiveCheckpoints((prev) => ({
              ...prev,
              [chatId]: { id: checkpointId, createdAt: new Date().toISOString() },
            }));
          }
          if (subagentId) {
            setSubagentRunsByChat((prev) => {
              const list = prev[chatId] ?? [];
              const existing = list.find((r) => r.id === subagentId);
              const parentTool = liveRunsRef.current[chatId]?.parts.find(
                (part) => part.kind === "tool" && part.call.toolCallId === parentToolCallId,
              );
              const prompt =
                existing?.prompt ??
                (parentTool && parentTool.kind === "tool"
                  ? String(parentTool.call.arguments?.prompt ?? "")
                  : "");
              const base: LocalSubagentRun =
                existing ??
                ({
                  id: subagentId,
                  chatId,
                  parentToolCallId: parentToolCallId ?? "",
                  prompt,
                  status: "running",
                  events: [],
                  result: null,
                  error: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                } satisfies LocalSubagentRun);
              let status = base.status;
              if (event.type === "done") status = "completed";
              else if (event.type === "error") status = "error";
              else if (event.type === "status") status = event.status;
              const updated: LocalSubagentRun = {
                ...base,
                status,
                events: [...base.events, event],
                updatedAt: new Date().toISOString(),
              };
              return {
                ...prev,
                [chatId]: existing
                  ? list.map((r) => (r.id === subagentId ? updated : r))
                  : [...list, updated],
              };
            });
            if (event.type !== "approval_request") return;
          }
          setLiveRuns((prev) => {
            const existing =
              prev[chatId] ??
              ({
                chatId,
                token: uid("run"),
                parts: [],
                status: "thinking",
                source: "local",
              } satisfies LiveRun);
            const next = applyEngineEvent(existing, event);
            return next === existing ? prev : { ...prev, [chatId]: next };
          });
          if (event.type === "tool_done") {
            void refreshWorkspaceFiles(chatId);
            if (event.toolName === "spawn_subagent") void refreshSubagents(chatId);
          }
        }),
      );
      unlisteners.push(
        await events.onAgentComplete((payload) => {
          const { chatId, ok, error, cancelled, title } = payload;
          if (title) applyLocalTitleState(chatId, title);
          if (cancelled) {
            toast("Stopped", "warn");
          } else if (!ok && error) {
            toast(error, "error");
          }
          sendLockRef.current = false;
          const existingToken = liveRunsRef.current[chatId]?.token;
          setLiveRuns((prev) => {
            const existing = prev[chatId];
            if (!existing) {
              const created = completionRun(chatId, payload);
              if (!created) return prev;
              return { ...prev, [chatId]: created };
            }
            const merged = mergeCompletionIntoRun(existing, payload);
            return {
              ...prev,
              [chatId]: {
                ...merged,
                status: cancelled ? "stopped" : ok ? "completed" : "error",
                cancelled: Boolean(cancelled),
                error: cancelled ? undefined : ok ? undefined : (merged.error ?? error),
              },
            };
          });
          void loadChats();
          void refreshWorkspaceFiles(chatId);
          void refreshSubagents(chatId);
          const pending = pendingSendRef.current[chatId];
          void (async () => {
            let persistedMessages: Array<LocalMessage | CloudMessage> | null = null;
            let persistedUser = false;
            try {
              const d = await loadDetail(chatId);
              persistedMessages = d?.messages ?? null;
              if (pending?.prompt) {
                persistedUser =
                  persistedMessages?.some(
                    (m) =>
                      m.role === "user" &&
                      contentMatchesPrompt(String(m.content ?? ""), pending.prompt),
                  ) ?? false;
              }
            } catch {
              persistedMessages = null;
            }
            if (!ok && !cancelled && !persistedUser && pending) {
              setOptimisticByChat((prev) =>
                prev[chatId]
                  ? { ...prev, [chatId]: { ...prev[chatId], error: error ?? "Send failed" } }
                  : prev,
              );
              if (activeChatIdRef.current === chatId) {
                setInput((current) => current || pending.prompt);
                setAttachments((current) => (current.length ? current : pending.attachments));
              }
            }
            finalizeRun(chatId, persistedMessages, {
              ok,
              cancelled: Boolean(cancelled),
              error: cancelled ? undefined : error,
              token: existingToken,
              forceClearOptimistic: ok || Boolean(cancelled),
            });
            if (persistedUser || ok || cancelled) delete pendingSendRef.current[chatId];
          })();
        }),
      );
      unlisteners.push(await events.onCloudSse((payload) => handleCloudSse(payload)));
      unlisteners.push(
        await events.onHandoffUpdated((payload) => {
          void loadChats();
          if (activeChatIdRef.current) void loadDetail(activeChatIdRef.current).catch(() => undefined);
          if (payload.status) {
            toast(
              `Handoff ${String(payload.status)}`,
              String(payload.status) === "completed" ? "ok" : "warn",
            );
          }
        }),
      );
      unlisteners.push(
        await events.onCloudTaskCompleted((payload) => {
          const taskId = String(payload.taskId ?? "");
          const key = `legacy-completed:${taskId || JSON.stringify(payload)}`;
          if (!notifiedCloudTaskRef.current.has(key)) {
            notifiedCloudTaskRef.current.add(key);
            toast(`Cloud task finished${taskId ? ` (${taskId})` : ""}`, "ok");
          }
          void refreshTasks();
          void loadChats();
        }),
      );
      unlisteners.push(
        await events.onNewChat(() => {
          void createChat();
        }),
      );
      unlisteners.push(
        await events.onMcpError((payload) => {
          if (payload.errors?.length) toast(`MCP: ${payload.errors.join("; ")}`, "warn");
        }),
      );
      unlisteners.push(
        await events.onSignedOut((payload) => {
          if (!authStatusRef.current?.loggedIn) return;
          toast(
            payload.reason ? `Session ended: ${payload.reason}` : "Session ended. Please sign in again.",
            "error",
          );
          void signOutRef.current();
        }),
      );
    };
    void setup();
    return () => {
      for (const off of unlisteners) off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("textarea") || target.closest("input") || target.isContentEditable)) {
        return;
      }
      const chat = activeChatRef.current;
      if (!chat) return;
      if (document.querySelector(".overlay")) return;
      if (liveRunsRef.current[chat.id]) return;
      if (isChatLocked(chat)) return;
      const files = clipboardFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      void attachPastedFiles(chat, files);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [attachPastedFiles]);

  if (loading || !settings || !info) {
    return (
      <div className="login-wrap">
        <div className="row">
          <div className="spinner" />
          <span className="muted">Starting AgentChat…</span>
        </div>
      </div>
    );
  }

  if (!authStatus?.loggedIn) {
    return (
      <LoginScreen
        settings={settings}
        onLogin={async (baseUrl, username, password) => {
          await ipc.authLogin(baseUrl, username, password);
          await ipc.bootstrapGet().catch(() => undefined);
          const nextSettings = await ipc.settingsGet();
          setSettings(nextSettings);
          applyTheme(nextSettings.theme);
          applyUiStyle(nextSettings.uiStyle);
          const status = await ipc.authStatus();
          authStatusRef.current = status;
          setAuthStatus(status);
          try {
            await refreshModels();
          } catch {
            /* models are optional */
          }
          try {
            await refreshCloudTools();
          } catch {
            /* cloud tools are optional */
          }
          void refreshAgents().catch(() => undefined);
          const list = await loadChats();
          if (list.length) await openChat(list[0]!.id);
          startEventsStream();
        }}
      />
    );
  }

    const cloudForActive =
    activeChat?.mode === "cloud" && activeChat.cloudChatId && cloudMessagesChatId === activeChat.id;
  const messages: Array<LocalMessage | CloudMessage> = cloudForActive
    ? cloudMessages
    : detail?.messages ?? [];
  const readOnly = isChatLocked(activeChat);
  const busy = Boolean(liveRun);
  const allowedModes = allowedModesFor(authStatus);
  const modeAllowed = !activeChat || allowedModes.includes(activeChat.mode as RuntimeMode);
  const caps = authStatus?.cachedBootstrap?.capabilities;
  const tasksAvailable = caps?.cloudTasks !== false && caps?.cloudMode !== false;
  const pushAvailable = caps?.handoffToCloud !== false;
  const pullAvailable = caps?.handoffToDesktop !== false;
  const activeOptimistic = activeChatId ? optimisticByChat[activeChatId] : undefined;
  const liveCheckpoint = activeChatId ? liveCheckpoints[activeChatId] : undefined;
  const liveApproval = liveRun?.pendingApproval
    ? resolveApprovalDetails(liveRun.pendingApproval, liveRun.parts)
    : null;
  const pickerValue = activeChat
    ? activeChat.customAgentId
      ? `agent:${activeChat.customAgentId}`
      : activeChat.model
    : "";
  const pickerOptions: DropdownOption[] = (() => {
    const options: DropdownOption[] = [];
    const seenModels = new Set<string>();
    const seenAgents = new Set<string>();
    if (customAgents.length > 0) {
      const agentGroup = `Agents · ${customAgents.length}`;
      for (const agent of customAgents) {
        if (!agent.id || seenAgents.has(agent.id)) continue;
        seenAgents.add(agent.id);
        const active = activeChat?.customAgentId === agent.id;
        options.push({
          value: `agent:${agent.id}`,
          label: agent.name,
          description:
            agent.description?.trim() ||
            `${agent.model}${agent.defaultAttachmentIds?.length ? ` · ${agent.defaultAttachmentIds.length} file(s)` : ""}`,
          meta: agent.model,
          badge: active ? "ACTIVE" : "AGENT",
          group: agentGroup,
          keywords: `${agent.model} ${agent.agentMode ?? ""} ${agent.description ?? ""}`,
          title: `${agent.name} · ${agent.model}${agent.description ? `\n${agent.description}` : ""}`,
        });
      }
    }
    if (activeChat?.customAgentId && !seenAgents.has(activeChat.customAgentId)) {
      const missingId = activeChat.customAgentId;
      options.push({
        value: `agent:${missingId}`,
        label: missingId,
        description: "Agent not found in your saved agents (deleted or not synced)",
        badge: "ACTIVE",
        group: `Agents · ${Math.max(customAgents.length, 1)}`,
        keywords: missingId,
      });
    }
    const providerLabelFor = (model: ModelInfo): string => {
      const id = model.provider ?? model.source ?? "";
      if (!id) return "Models";
      const meta = providerMeta.find((entry) => entry.id === id);
      return meta?.displayName ?? id;
    };
    const groups = new Map<string, ModelInfo[]>();
    for (const model of models) {
      if (!model.id || seenModels.has(model.id)) continue;
      seenModels.add(model.id);
      const label = providerLabelFor(model);
      const list = groups.get(label) ?? [];
      list.push(model);
      groups.set(label, list);
    }
    const current = activeChat?.model?.trim();
    if (current && !seenModels.has(current)) {
      const list = groups.get("Current model") ?? [];
      list.push({ id: current, displayName: current });
      groups.set("Current model", list);
      seenModels.add(current);
    }
    for (const [label, list] of groups) {
      const group = `${label} · ${list.length}`;
      for (const model of list) {
        const caps = model.capabilities;
        const badges: string[] = [];
        if (caps?.vision) badges.push("VIS");
        if (caps?.tools) badges.push("TOOL");
        if (caps?.reasoning) badges.push("RSN");
        if (caps?.reasoningEffort) badges.push("EFF");
        const contextMeta =
          typeof model.contextLength === "number" && model.contextLength > 0
            ? model.contextLength >= 1000
              ? `${Math.round(model.contextLength / 1000)}k ctx`
              : `${model.contextLength} ctx`
            : "";
        options.push({
          value: model.id,
          label: model.displayName || model.name || model.id,
          description: model.id,
          meta: contextMeta,
          badge: model.deprecated ? "OLD" : badges.slice(0, 3).join(" ") || undefined,
          group,
          keywords: `${model.id} ${model.provider ?? ""} ${model.source ?? ""} ${model.description ?? ""}`,
          title: `${model.displayName || model.id} · ${model.id}${model.description ? `\n${model.description}` : ""}`,
        });
      }
    }
    return options;
  })();
  const checkpointGroups = (() => {
    const byIndex = new Map<number, CheckpointInfo[]>();
    const legacy: CheckpointInfo[] = [];
    for (const cp of checkpoints) {
      if (typeof cp.messageCount === "number" && cp.messageCount >= 0) {
        const index = Math.min(cp.messageCount, messages.length);
        const list = byIndex.get(index) ?? [];
        list.push(cp);
        byIndex.set(index, list);
      } else {
        legacy.push(cp);
      }
    }
    return { byIndex, legacy };
  })();

  return (
    <PreviewProvider value={previewContextValue}>
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-head">
          <div className="brand">
            <div className="brand-mark">AC</div>
            <span>AgentChat</span>
          </div>
          <span className="badge accent">{info.platform}</span>
        </div>
        <div className="sidebar-actions">
          <button className="btn primary" onClick={() => void createChat()}>
            + New chat
          </button>
          <button className="btn" disabled={!tasksAvailable} onClick={() => void openTasks()}>
            Cloud tasks
          </button>
          <button className="btn" onClick={() => setSettingsOpen(true)}>
            Settings
          </button>
        </div>
        <div className="chat-list">
          {chats.length === 0 && (
            <p className="muted" style={{ padding: 8 }}>
              No local chats yet. Create one to get started.
            </p>
          )}
          {chats.map((chat) => {
            const confirming = confirmDeleteChatId === chat.id;
            const activeRun = Boolean(liveRuns[chat.id]);
            return (
              <div
                key={chat.id}
                className={`chat-item ${chat.id === activeChatId ? "active" : ""}`}
              >
                <button
                  className="chat-item-main"
                  onClick={() => void openChat(chat.id)}
                >
                  <div className="chat-item-title">
                    <span>{chat.title}</span>
                    {(chat.ownerState === "on_cloud" || chat.ownerState === "migrating") && (
                      <span className="badge accent">cloud</span>
                    )}
                  </div>
                  <div className="chat-item-meta">
                    <span className="badge">{chat.mode}</span>
                    <span>{chat.permissionMode.replace("_", " ")}</span>
                    <span>{shortDate(chat.updatedAt)}</span>
                  </div>
                </button>
                <button
                  className={`chat-item-delete ${confirming ? "confirm" : ""}`}
                  title={
                    activeRun
                      ? "A run is active for this chat"
                      : confirming
                        ? "Click again to permanently delete this chat"
                        : "Delete chat"
                  }
                  disabled={activeRun}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (confirming) {
                      void deleteChatById(chat.id);
                    } else {
                      setConfirmDeleteChatId(chat.id);
                      window.setTimeout(() => {
                        setConfirmDeleteChatId((current) => (current === chat.id ? null : current));
                      }, 3500);
                    }
                  }}
                >
                  {confirming ? "Delete?" : "🗑"}
                </button>
              </div>
            );
          })}
        </div>
        <div className="sidebar-foot">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span>@{authStatus.auth?.username}</span>
            <span>{authStatus.auth?.isAdmin ? "admin" : "member"}</span>
          </div>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span>{authStatus.baseUrl || settings.baseUrl}</span>
            <button className="btn small ghost" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </aside>

      <main className="main">
        {!activeChat ? (
          <div className="empty">
            <h2>No chat selected</h2>
            <p className="muted">
              Create a local chat to run on this device, or sign in to use cloud tools and tasks.
            </p>
            <div>
              <button className="btn primary" onClick={() => void createChat()}>
                + New chat
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="topbar">
              <div className="topbar-title" title={activeChat.title}>
                {activeChat.title}
              </div>
              <div className="pill-toggle" role="group" aria-label="Run mode">
                {(["local", "mixed", "cloud"] as RuntimeMode[]).map((mode) => (
                  <button
                    key={mode}
                    className={activeChat.mode === mode ? "active" : ""}
                    disabled={readOnly || handoffBusy || busy || !allowedModes.includes(mode)}
                    onClick={() => void updateActiveChat({ mode })}
                    title={
                      !allowedModes.includes(mode)
                        ? "Disabled by the server policy"
                        : mode === "local"
                          ? "Local engine with local tools"
                          : mode === "mixed"
                            ? "Local engine + server cloud tools and cloud tasks"
                            : "Cloud chat on the server"
                    }
                  >
                    {mode}
                  </button>
                ))}
              </div>
              <label className="row" style={{ gap: 4 }}>
                <span className="mono muted" style={{ fontSize: 9 }}>
                  MODEL / AGENT
                </span>
                <Dropdown
                  value={pickerValue}
                  options={pickerOptions}
                  onChange={(value) => void selectModelOrAgent(value)}
                  disabled={readOnly}
                  placeholder="Select model or agent"
                  ariaLabel="Select model or agent"
                  title="Select model or agent"
                  emptyText="No models or agents found"
                  searchable
                  searchPlaceholder="search models and agents…"
                  maxMenuHeight={380}
                />
              </label>
              <Dropdown
                value={activeChat.permissionMode}
                options={(["ask", "accept_edits", "plan", "full_access"] as PermissionMode[]).map(
                  (permission) => ({
                    value: permission,
                    label: permission.replace("_", " "),
                  }),
                )}
                onChange={(permissionMode) => void updateActiveChat({ permissionMode })}
                disabled={readOnly}
                title="Permission mode"
                ariaLabel="Permission mode"
              />
              <div className="topbar-spacer" />
              <button
                className="btn primary"
                disabled={
                  handoffBusy ||
                  !pushAvailable ||
                  activeChat.ownerState === "migrating" ||
                  activeChat.ownerState === "on_cloud" ||
                  activeChat.mode === "cloud"
                }
                title={
                  !pushAvailable
                    ? "Handoff to cloud is disabled by the server policy"
                    : activeChat.ownerState === "migrating" ||
                        activeChat.ownerState === "on_cloud" ||
                        activeChat.mode === "cloud"
                      ? "Already on the cloud — pull it to this desktop to continue locally"
                      : "Push this chat and its workspace files to the cloud and let the agent continue there"
                }
                onClick={() => void pushToCloud()}
              >
                {handoffBusy ? "Working…" : "Push to cloud"}
              </button>
              <button
                className="btn"
                disabled={handoffBusy || !pullAvailable || !activeChat.cloudChatId}
                title={
                  !pullAvailable
                    ? "Handoff to desktop is disabled by the server policy"
                    : !activeChat.cloudChatId
                      ? "This chat has no cloud copy yet"
                      : "Pull the cloud chat and its workspace files back to this device"
                }
                onClick={() => void pullToDesktop()}
              >
                {handoffBusy ? "Working…" : "Pull to desktop"}
              </button>
              <button
                className="btn ghost"
                onClick={() => setInspectorOpen((x) => !x)}
                title="Toggle inspector"
              >
                Inspector
              </button>
              {activeChatId && (subagentRunsByChat[activeChatId]?.length ?? 0) > 0 && (
                <button
                  className="btn"
                  onClick={() => openSubagentModal(activeChatId)}
                  title="Open the subagent conversations for this chat"
                >
                  Subagents ({subagentRunsByChat[activeChatId]?.length ?? 0})
                </button>
              )}
            </header>

            {readOnly && (
              <div className="banner">
                This chat was pushed to the cloud and is locked here. Pull it to this desktop to
                continue working on it locally.
              </div>
            )}
            {activeChat.mode === "mixed" && (
              <div className="banner info">
                Mixed mode: {cloudTools.length} cloud tool(s) available alongside local tools;
                delegated work runs as cloud tasks.
              </div>
            )}
            {localError && <div className="banner error">{localError}</div>}
            {!modeAllowed && (
              <div className="banner error">This run mode is disabled by the server policy.</div>
            )}

            <div className={`split ${inspectorOpen ? "" : "no-inspector"}`.trim()}>
              <div className="main" style={{ minHeight: 0 }}>
                <div className="transcript-wrap">
                <div
                  className="transcript"
                  ref={transcriptRef}
                  onScroll={handleTranscriptScroll}
                >
                  {messages.length === 0 && !liveRun && !activeOptimistic && (
                    <div className="empty">
                      <h2 style={{ margin: 0 }}>Start a conversation</h2>
                      <p className="muted">
                        {activeChat.mode === "cloud"
                          ? "Messages run on the server with the full cloud agent toolset."
                          : "The local engine works inside this chat's workspace (upload/, output/, temp/)."}
                      </p>
                    </div>
                  )}
                  {messages.map((m, index) => (
                    <Fragment key={m.id}>
                      {(checkpointGroups.byIndex.get(index) ?? []).map((cp) => (
                        <CheckpointMarker
                          key={`cp-${cp.id}`}
                          checkpoint={cp}
                          disabled={busy}
                          onRestore={requestRestoreCheckpoint}
                        />
                      ))}
                      <MessageView
                        message={m}
                        isNewest={index === messages.length - 1}
                        showReasoning={settings.showReasoning}
                        collapseToolCalls={settings.collapseToolCalls ?? true}
                        onOpenSubagent={(toolCallId) =>
                          activeChatId && openSubagentModal(activeChatId, toolCallId)
                        }
                      />
                    </Fragment>
                  ))}
                  {(checkpointGroups.byIndex.get(messages.length) ?? []).map((cp) => (
                    <CheckpointMarker
                      key={`cp-end-${cp.id}`}
                      checkpoint={cp}
                      disabled={busy}
                      onRestore={requestRestoreCheckpoint}
                    />
                  ))}
                  {checkpointGroups.legacy.map((cp) => (
                    <CheckpointMarker
                      key={`cp-legacy-${cp.id}`}
                      checkpoint={cp}
                      disabled={busy}
                      onRestore={requestRestoreCheckpoint}
                    />
                  ))}
                  {liveCheckpoint && !checkpoints.some((cp) => cp.id === liveCheckpoint.id) && (
                    <CheckpointMarker
                      checkpoint={{
                        id: liveCheckpoint.id,
                        createdAt: liveCheckpoint.createdAt,
                        messageCount: null,
                        legacy: false,
                      }}
                      disabled={busy}
                      onRestore={requestRestoreCheckpoint}
                    />
                  )}
                  {activeOptimistic && <OptimisticMessageView message={activeOptimistic} />}
                  {liveRun && (
                    <LiveRunView
                      run={liveRun}
                      showReasoning={settings.showReasoning}
                      collapseToolCalls={settings.collapseToolCalls ?? true}
                      onOpenSubagent={(toolCallId) =>
                        activeChatId && openSubagentModal(activeChatId, toolCallId)
                      }
                    />
                  )}
                </div>
                {showScrollBtn && (
                  <button
                    className="scroll-bottom-btn"
                    title="Scroll to bottom"
                    onClick={() => {
                      stickToBottomRef.current = true;
                      setShowScrollBtn(false);
                      scrollToBottom(true);
                    }}
                  >
                    ↓
                  </button>
                )}
                </div>

                <div className="composer">
                  {attachments.length > 0 && (
                    <div className="composer-tools">
                      {attachments.map((a) => (
                        <span
                          key={a.id}
                          className={`attach-chip ${a.path ? "clickable" : ""}`}
                          title={a.path ?? a.absPath ?? a.fileName}
                          onClick={() => {
                            if (a.path) {
                              openPreview({
                                path: a.path,
                                name: a.fileName,
                                mimeType: a.mimeType,
                                size: a.size,
                              });
                            }
                          }}
                        >
                          {a.mimeType?.startsWith("image/") && <span className="badge">image</span>}
                          {a.fileName}
                          {a.size ? ` · ${prettyBytes(a.size)}` : ""}
                          <button
                            className="btn small ghost"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAttachments((prev) => prev.filter((x) => x.id !== a.id));
                            }}
                            title="Remove"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="composer-row">
                    <textarea
                      value={input}
                      disabled={readOnly || busy || !modeAllowed}
                      placeholder={
                        readOnly
                          ? "This chat is locked on the cloud — pull it back to continue on this device."
                          : activeChat.mode === "mixed"
                            ? "Ask anything… cloud_* tools and cloud tasks are available in Mixed mode."
                            : "Ask anything… files live in this chat's workspace."
                      }
                      onChange={(e) => setInput(e.target.value)}
                      onPaste={(e) => onComposerPaste(e)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                    />
                    {busy ? (
                      <button
                        className="btn danger"
                        onClick={() => void stop()}
                        disabled={liveRun?.status === "stopping"}
                      >
                        {liveRun?.status === "stopping" ? "Stopping…" : "Stop"}
                      </button>
                    ) : (
                      <button
                        className="btn primary"
                        disabled={readOnly || !input.trim() || !modeAllowed}
                        onClick={() => void send()}
                      >
                        Send
                      </button>
                    )}
                  </div>
                  <div className="composer-tools">
                    <button
                      className="btn small"
                      disabled={readOnly || busy}
                      onClick={() => void attachFiles()}
                    >
                      Attach files
                    </button>
                    <label className="row" style={{ gap: 4 }}>
                      <span className="mono muted" style={{ fontSize: 9 }}>
                        EFFORT
                      </span>
                      <Dropdown
                        value={activeChat.reasoningEffort ?? settings.reasoningEffort}
                        options={["low", "medium", "high", "max"].map((effort) => ({
                          value: effort,
                          label: effort,
                        }))}
                        onChange={(reasoningEffort) => void updateActiveChat({ reasoningEffort })}
                        disabled={readOnly}
                        title="Reasoning effort"
                        ariaLabel="Reasoning effort"
                      />
                    </label>
                    {cloudTools.length > 0 && activeChat.mode === "mixed" && (
                      <span className="badge agent">cloud tools ready</span>
                    )}
                    {liveRun?.status && <StatusBadge status={liveRun.status} />}
                  </div>
                </div>
              </div>

              {inspectorOpen && (
                <aside className="inspector">
                  <h3 style={{ margin: 0, fontSize: 13 }}>Inspector</h3>
                  <div className="card">
                    <div className="mono muted" style={{ fontSize: 10 }}>
                      WORKSPACE FILES
                    </div>
                    {inspectorFiles.length === 0 ? (
                      <span className="muted">No files in the workspace yet.</span>
                    ) : (
                      <div className="col" style={{ gap: 4 }}>
                        {inspectorFiles.map((f) => (
                          <div
                            key={f.path}
                            className="row workspace-file-row"
                            style={{ justifyContent: "space-between" }}
                          >
                            <button
                              className="workspace-file-name"
                              title={`Preview ${f.path}`}
                              onClick={() =>
                                openPreview({
                                  path: f.path,
                                  name: f.path.split("/").pop() ?? f.path,
                                  size: f.size,
                                })
                              }
                            >
                              <span className="mono" style={{ fontSize: 11 }}>
                                {f.path}
                              </span>
                            </button>
                            <span className="row" style={{ gap: 4 }}>
                              <span className="muted mono" style={{ fontSize: 10 }}>
                                {prettyBytes(f.size)}
                              </span>
                              {activeChatId && (
                                <>
                                  <button
                                    className="btn small ghost"
                                    title="Open with default app"
                                    onClick={() =>
                                      void ipc
                                        .localFileAction(activeChatId, f.path, "open")
                                        .catch((err) => toast(String(err), "error"))
                                    }
                                  >
                                    Open
                                  </button>
                                  <button
                                    className="btn small ghost"
                                    title="Show in file manager"
                                    onClick={() =>
                                      void ipc
                                        .localFileAction(activeChatId, f.path, "reveal")
                                        .catch((err) => toast(String(err), "error"))
                                    }
                                  >
                                    Folder
                                  </button>
                                </>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  {detail?.handoffs?.length ? (
                    <div className="card">
                      <div className="mono muted" style={{ fontSize: 10 }}>
                        HANDOFFS
                      </div>
                      {detail.handoffs.map((h) => (
                        <div key={h.id} className="row" style={{ justifyContent: "space-between" }}>
                          <span className="mono" style={{ fontSize: 10 }}>
                            {h.direction} · {h.status}
                          </span>
                          <span className="badge">{shortDate(h.updatedAt)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div className="card">
                    <div className="mono muted" style={{ fontSize: 10 }}>
                      LAST USAGE
                    </div>
                    {detail?.messages?.length ? (
                      <pre className="code" style={{ margin: 0 }}>
                        {JSON.stringify(
                          detail.messages[detail.messages.length - 1]?.usage ?? "no usage recorded",
                          null,
                          2,
                        )}
                      </pre>
                    ) : (
                      <span className="muted">No usage yet.</span>
                    )}
                  </div>
                </aside>
              )}
            </div>
          </>
        )}
      </main>

      {/* Approval dialog */}
      {liveRun?.pendingApproval && liveApproval && (() => {
        const isComputerUse = liveRun.pendingApproval.toolName === "computer_use";
        return (
          <div className="overlay" role="dialog" aria-modal="true">
            <div className="dialog">
              <h2>{isComputerUse ? "Let the agent control your computer?" : "Approve tool call?"}</h2>
              <p className="muted" style={{ margin: 0 }}>
                The agent wants to run{" "}
                <span className="mono">{liveRun.pendingApproval.toolName}</span>.
              </p>
              {isComputerUse && (
                <p className="muted" style={{ margin: 0 }}>
                  One approval takes over mouse, keyboard and screen for all upcoming computer_use
                  actions in this session. You can stop the run at any time.
                </p>
              )}
              {liveApproval.summary && <p className="approval-summary">{liveApproval.summary}</p>}
              {liveApproval.actionText && (
                <pre className="code approval-action">{liveApproval.actionText}</pre>
              )}
              {liveApproval.detail &&
                liveApproval.detail.trim() &&
                liveApproval.detail.trim() !== liveApproval.actionText.trim() && (
                  <pre className="code" style={{ margin: 0, maxHeight: 120 }}>
                    {liveApproval.detail}
                  </pre>
                )}
              <div className="dialog-actions">
                <button className="btn danger" onClick={() => void handleApproval("deny")}>
                  Deny
                </button>
                {!isComputerUse && (
                  <button className="btn" onClick={() => void handleApproval("allow_once")}>
                    Allow once
                  </button>
                )}
                <button className="btn primary" onClick={() => void handleApproval("allow_session")}>
                  {isComputerUse ? "Allow computer control" : "Allow for session"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {restoreTarget && (
        <div
          className="overlay"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !restoring) setRestoreTarget(null);
          }}
        >
          <div className="dialog">
            <h2>Restore checkpoint?</h2>
            <p className="muted" style={{ margin: 0 }}>
              {checkpointDisplayTime(restoreTarget)}
              {restoreTarget.messageCount !== null
                ? ` · after ${restoreTarget.messageCount} message(s)`
                : ""}
            </p>
            <div className="banner">
              <div className="col" style={{ gap: 6 }}>
                <span>
                  This restores the chat's workspace files AND the conversation messages to that
                  point.
                </span>
                <span>
                  It does NOT undo actions outside the workspace (for example system packages or
                  external services).
                </span>
                {restoreTarget.legacy && (
                  <span>
                    This is a legacy checkpoint: it restores the workspace only and cannot restore
                    conversation messages.
                  </span>
                )}
              </div>
            </div>
            <div className="dialog-actions">
              <button
                className="btn"
                disabled={restoring}
                onClick={() => setRestoreTarget(null)}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={restoring || busy}
                onClick={() => void confirmRestoreCheckpoint()}
              >
                {restoring ? "Restoring…" : "Restore"}
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          auth={authStatus?.auth ?? null}
          policy={authStatus?.cachedBootstrap?.policy}
          onPreviewStyle={applyUiStyle}
          onClose={() => setSettingsOpen(false)}
          onSave={async (next) => {
            try {
              await applySettings(next);
              setSettingsOpen(false);
            } catch (err) {
              /* error already toasted; keep the dialog open */
              throw err;
            }
          }}
          onToast={toast}
        />
      )}

      {tasksOpen && (
        <CloudTasksDialog
          tasks={tasks}
          activeChat={activeChat}
          prompt={taskPrompt}
          title={taskTitle}
          wakeOnComplete={taskWakeOnComplete}
          result={taskResult}
          busyChatIds={Object.keys(liveRuns)}
          onPrompt={setTaskPrompt}
          onTitle={setTaskTitle}
          onWakeOnComplete={setTaskWakeOnComplete}
          onClose={() => setTasksOpen(false)}
          onCreate={() => void createCloudTask()}
          onCancel={(id) => void cancelCloudTask(id)}
          onResult={(task) => void showTaskResult(task)}
          onContinue={(task) => void continueTaskInChat(task)}
          onDownload={(taskId, name) => void downloadTaskArtifact(taskId, name)}
          onRefresh={() => void openTasks()}
        />
      )}

      {previewTarget && (
        <PreviewModal
          target={previewTarget}
          chatId={activeChatId}
          onClose={() => setPreviewTarget(null)}
        />
      )}
      {subagentModalChatId && (
        <SubagentModal
          runs={subagentRunsByChat[subagentModalChatId] ?? []}
          selectedId={subagentSelectedId}
          onSelect={(id) => setSubagentSelectedId(id)}
          showReasoning={settings.showReasoning}
          collapseToolCalls={settings.collapseToolCalls ?? true}
          onClose={() => setSubagentModalChatId(null)}
        />
      )}

      <div className="toast-stack">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="toast"
            style={{
              borderColor:
                t.tone === "error"
                  ? "var(--danger)"
                  : t.tone === "warn"
                    ? "var(--warn)"
                    : "var(--accent)",
            }}
          >
            {t.text}
          </div>
        ))}
      </div>
    </div>
    </PreviewProvider>
  );
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "completed"
      ? "ok"
      : status === "error"
        ? "danger"
        : status === "stopped" || status === "stopping"
          ? "warn"
          : "agent";
  const spinning = status !== "completed" && status !== "error" && status !== "stopped" && status !== "stopping";
  return (
    <span className={`badge ${tone}`}>
      {spinning && <span className="spinner" style={{ width: 8, height: 8 }} />}
      {status}
    </span>
  );
}

function ReasoningBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const preview = text.replace(/\s+/g, " ").trim();
  return (
    <details
      className="reasoning"
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <span>Reasoning</span>
        {preview && (
          <span className="reasoning-preview">
            {preview.slice(0, 90)}
            {preview.length > 90 ? "…" : ""}
          </span>
        )}
        <span className="muted mono reasoning-chars">{text.length} chars</span>
      </summary>
      <div className="reasoning-body">{text}</div>
    </details>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

function ToolCallGroup({
  parts,
  showReasoning,
  streaming,
  onOpenSubagent,
}: {
  parts: MessagePart[];
  showReasoning: boolean;
  streaming?: boolean;
  onOpenSubagent?: (toolCallId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const calls = parts
    .filter((part): part is Extract<MessagePart, { kind: "tool" }> => part.kind === "tool")
    .map((part) => part.call);
  const running = calls.some((call) => call.status === "running");
  const errors = calls.filter((call) => call.status === "error").length;
  const totalMs = calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0);
  const active = calls.find((call) => call.status === "running") ?? calls[calls.length - 1];
  const activeLabel = active ? toolCallLabel(active) : "";
  const preview =
    streaming && running && active
      ? `${active.toolName}${activeLabel ? ` · ${activeLabel}` : ""}`
      : active?.toolName ?? "";
  const count = calls.length;
  return (
    <details
      className={`tool-group ${streaming ? "live" : ""} ${errors ? "has-error" : ""}`.trim()}
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="tool-group-head">
        <span className={`tool-group-dot ${errors ? "danger" : running ? "running" : "ok"}`}>
          {running ? <span className="spinner" style={{ width: 8, height: 8 }} /> : errors ? "!" : "✓"}
        </span>
        <span className="tool-group-title">
          {count} tool{count === 1 ? "" : "s"} used
        </span>
        {totalMs > 0 && <span className="tool-group-duration">{formatDuration(totalMs)}</span>}
        {preview && <span className="tool-group-preview">{preview}</span>}
        <span className="tool-group-chevron" aria-hidden="true">
          ›
        </span>
      </summary>
      <div className="tool-group-body">
        {parts.map((part, index) => {
          if (part.kind === "reasoning") {
            if (!showReasoning || !part.text.trim()) return null;
            return <ReasoningBlock key={`group-reasoning-${index}`} text={part.text} />;
          }
          if (part.kind === "tool") {
            return (
              <ToolCallView
                key={`group-tool-${part.call.toolCallId}-${index}`}
                call={part.call}
                onOpenSubagent={onOpenSubagent}
              />
            );
          }
          return null;
        })}
      </div>
    </details>
  );
}

function PartsView({
  parts,
  showReasoning,
  collapseToolCalls,
  streaming,
  onOpenSubagent,
}: {
  parts: MessagePart[];
  showReasoning: boolean;
  collapseToolCalls?: boolean;
  streaming?: boolean;
  onOpenSubagent?: (toolCallId: string) => void;
}) {
  if (collapseToolCalls) {
    const blocks: ReactNode[] = [];
    let index = 0;
    while (index < parts.length) {
      const part = parts[index];
      if (part.kind === "content") {
        if (part.text) {
          blocks.push(<Markdown key={`content-${index}`} text={part.text} className="msg-body" />);
        }
        index += 1;
        continue;
      }
      const start = index;
      const run: MessagePart[] = [];
      while (index < parts.length && parts[index].kind !== "content") {
        run.push(parts[index]);
        index += 1;
      }
      const hasTool = run.some((item) => item.kind === "tool");
      if (!hasTool) {
        run.forEach((item, offset) => {
          if (item.kind === "reasoning" && showReasoning && item.text.trim()) {
            blocks.push(<ReasoningBlock key={`reasoning-${start + offset}`} text={item.text} />);
          }
        });
        continue;
      }
      blocks.push(
        <ToolCallGroup
          key={`tool-group-${start}`}
          parts={run}
          showReasoning={showReasoning}
          streaming={streaming}
          onOpenSubagent={onOpenSubagent}
        />,
      );
    }
    return <div className="parts">{blocks}</div>;
  }
  return (
    <div className="parts">
      {parts.map((part, index) => {
        if (part.kind === "reasoning") {
          if (!showReasoning || !part.text.trim()) return null;
          return <ReasoningBlock key={`reasoning-${index}`} text={part.text} />;
        }
        if (part.kind === "content") {
          if (!part.text) return null;
          return <Markdown key={`content-${index}`} text={part.text} className="msg-body" />;
        }
        return (
          <ToolCallView
            key={`tool-${part.call.toolCallId}-${index}`}
            call={part.call}
            onOpenSubagent={onOpenSubagent}
          />
        );
      })}
    </div>
  );
}

function toolCallLabel(call: LocalToolCall): string {
  const args = call.arguments ?? {};
  const summary = args.summary;
  if (typeof summary === "string" && summary.trim().length > 0) {
    return summary.trim().slice(0, 140);
  }
  const keys: Record<string, string> = {
    file_read: "path",
    file_write: "path",
    file_edit: "path",
    file_list: "path",
    file_search: "query",
    file_delete: "path",
    shell: "command",
    image_load: "paths",
    image_unload: "paths",
    computer_use: "action",
    spawn_subagent: "prompt",
    cloud_download_file: "path",
    cloud_stage_files: "paths",
    cloud_delete_file: "path",
    cloud_list_files: "path",
    cloud_create_task: "prompt",
    cloud_image_analyze: "paths",
    cloud_web_search: "query",
    cloud_web_fetch: "url",
    cloud_shell: "command",
  };
  const key = keys[call.toolName];
  if (key) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
    if (Array.isArray(value) && value.length) return value.map(String).join(", ").slice(0, 120);
  }
  for (const value of Object.values(args)) {
    if (value === args.summary) continue;
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
  }
  return "";
}

function isPreviewablePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(data|blob):/i.test(trimmed)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  if (trimmed.startsWith("//") || trimmed.includes("\n")) return false;
  return trimmed.endsWith("/") === false;
}

function collectPreviewPaths(call: LocalToolCall): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (isPreviewablePath(value) && !out.includes(value)) out.push(value);
  };
  const args = call.arguments ?? {};
  for (const key of ["path", "file", "output_path", "input_path", "template_path", "html_path"]) {
    add(args[key]);
  }
  add(args.paths);
  const output = call.output ?? "";
  if (output.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(output) as Record<string, unknown>;
      add(parsed.path);
      add(parsed.dest);
      add(parsed.loaded);
      add(parsed.paths);
      if (Array.isArray(parsed.downloaded)) {
        for (const item of parsed.downloaded) {
          if (item && typeof item === "object") {
            add((item as Record<string, unknown>).dest);
            add((item as Record<string, unknown>).path);
          }
        }
      }
    } catch {
      /* not JSON */
    }
  }
  return out.slice(0, 8);
}

function ToolCallView({
  call,
  onOpenSubagent,
}: {
  call: LocalToolCall;
  onOpenSubagent?: (toolCallId: string) => void;
}) {
  const preview = usePreview();
  const tone = call.status === "success" ? "ok" : call.status === "error" ? "danger" : "agent";
  const [showFull, setShowFull] = useState(false);
  const label = toolCallLabel(call);
  const previewPaths = collectPreviewPaths(call);
  const output = call.output ?? "";
  const isSubagent = call.toolName === "spawn_subagent";
  return (
    <details className="tool-call">
      <summary className="tool-call-head" style={{ cursor: "pointer" }}>
        <span className={`badge ${tone}`}>{call.status}</span>
        <span>{call.toolName}</span>
        {label && (
          <span className="tool-label" title={label}>
            {label}
          </span>
        )}
        {call.durationMs !== undefined && <span className="muted">{call.durationMs} ms</span>}
        {isSubagent && onOpenSubagent && call.toolCallId && (
          <button
            className="btn small"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenSubagent(call.toolCallId);
            }}
          >
            View subagent
          </button>
        )}
      </summary>
      {previewPaths.length > 0 && preview && (
        <div className="tool-preview-row">
          {previewPaths.map((path) => (
            <button
              key={path}
              className="btn small ghost"
              title={`Preview ${path}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                preview.openPreview({ path, name: path.split("/").pop() ?? path });
              }}
            >
              Preview {path.split("/").pop() ?? path}
            </button>
          ))}
        </div>
      )}
      {call.arguments !== undefined && <pre>{JSON.stringify(call.arguments, null, 2)}</pre>}
      {output && (
        <div>
          <pre>{showFull ? output : output.slice(0, 4000)}</pre>
          {output.length > 4000 && (
            <button className="btn small ghost" onClick={() => setShowFull((x) => !x)}>
              {showFull ? "Show less" : "Show full output"}
            </button>
          )}
        </div>
      )}
      {call.error && <pre style={{ color: "var(--danger)" }}>{call.error}</pre>}
    </details>
  );
}

function attachmentLabel(attachment: MessageAttachment): string {
  return (
    attachment.fileName ??
    attachment.name ??
    attachment.path?.split(/[\\/]/).pop() ??
    "file"
  );
}

function localAttachmentsFromToolPayload(toolPayload: string | null | undefined): MessageAttachment[] {
  if (!toolPayload) return [];
  try {
    const parsed = JSON.parse(toolPayload) as { attachments?: unknown };
    if (!Array.isArray(parsed.attachments)) return [];
    return parsed.attachments
      .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object")
      .map((a) => ({
        name: typeof a.name === "string" ? a.name : undefined,
        path: typeof a.path === "string" ? a.path : undefined,
        mimeType: typeof a.mimeType === "string" ? a.mimeType : undefined,
        size: typeof a.size === "number" ? a.size : undefined,
      }));
  } catch {
    return [];
  }
}

function MessageAttachmentChips({ attachments }: { attachments: MessageAttachment[] }) {
  const preview = usePreview();
  return (
    <div className="msg-attachments">
      {attachments.map((attachment, index) => {
        const label = attachmentLabel(attachment);
        const meta =
          typeof attachment.size === "number" && attachment.size > 0
            ? ` · ${prettyBytes(attachment.size)}`
            : "";
        if (preview && (attachment.path || attachment.id)) {
          return (
            <button
              key={`${attachment.id ?? attachment.path ?? label}-${index}`}
              type="button"
              className="attach-chip clickable"
              title={attachment.path ? `Preview ${attachment.path}` : `Preview ${label}`}
              onClick={() =>
                preview.openPreview({
                  path: attachment.path ?? attachment.fileName ?? label,
                  name: label,
                  mimeType: attachment.mimeType,
                  size: attachment.size,
                  cloudAttachmentId: attachment.path ? undefined : attachment.id,
                })
              }
            >
              {attachment.mimeType?.startsWith("image/") && <span className="badge">image</span>}
              {label}
              {meta}
            </button>
          );
        }
        return (
          <span
            key={`${attachment.id ?? attachment.path ?? label}-${index}`}
            className="attach-chip"
            title={attachment.path ?? label}
          >
            {label}
            {meta}
          </span>
        );
      })}
    </div>
  );
}

function MessageView({
  message,
  isNewest,
  showReasoning,
  collapseToolCalls,
  onOpenSubagent,
}: {
  message: LocalMessage | CloudMessage;
  isNewest: boolean;
  showReasoning: boolean;
  collapseToolCalls?: boolean;
  onOpenSubagent?: (toolCallId: string) => void;
}) {
  if ((message as LocalMessage).hidden || (message as CloudMessage).hidden) return null;
  const role = message.role;
  const parts = buildMessageParts(message);
  const rawAttachments: MessageAttachment[] = message.attachments?.length
    ? message.attachments
    : localAttachmentsFromToolPayload((message as LocalMessage).toolPayload);
  const content = String(message.content ?? "");
  return (
    <div className={`msg ${role === "user" ? "user" : "assistant"}`}>
      <div className="msg-meta">
        <span>{role === "user" ? "You" : "Assistant"}</span>
        <span>{shortDate(message.createdAt)}</span>
        {isNewest && role === "assistant" && <span className="badge">latest</span>}
        <CopyButton text={content} className="copy-btn" />
      </div>
      {rawAttachments.length > 0 && <MessageAttachmentChips attachments={rawAttachments} />}
      {role === "user" ? (
        content.trim().length > 0 ? (
          <Markdown text={content} className="msg-body" breaks />
        ) : null
      ) : parts.length > 0 ? (
        <PartsView
          parts={parts}
          showReasoning={showReasoning}
          collapseToolCalls={collapseToolCalls}
          streaming={false}
          onOpenSubagent={onOpenSubagent}
        />
      ) : content.trim().length > 0 ? (
        <Markdown text={content} className="msg-body" />
      ) : null}
    </div>
  );
}

function OptimisticMessageView({ message }: { message: OptimisticMessage }) {
  const preview = usePreview();
  return (
    <div className="msg user">
      <div className="msg-meta">
        <span>You</span>
        <span>{shortDate(message.createdAt)}</span>
        {message.error && <span className="badge danger">failed</span>}
        <CopyButton text={message.content} className="copy-btn" />
      </div>
      {message.attachments.length > 0 && (
        <div className="msg-attachments">
          {message.attachments.map((attachment, index) => {
            const meta =
              typeof attachment.size === "number" && attachment.size > 0
                ? ` · ${prettyBytes(attachment.size)}`
                : "";
            if (attachment.path && preview) {
              return (
                <button
                  key={`${attachment.fileName}-${index}`}
                  type="button"
                  className="attach-chip clickable"
                  title={`Preview ${attachment.path}`}
                  onClick={() =>
                    preview.openPreview({
                      path: attachment.path!,
                      name: attachment.fileName,
                      mimeType: attachment.mimeType,
                      size: attachment.size,
                    })
                  }
                >
                  {attachment.fileName}
                  {meta}
                </button>
              );
            }
            return (
              <span key={`${attachment.fileName}-${index}`} className="attach-chip" title={attachment.fileName}>
                {attachment.fileName}
                {meta}
              </span>
            );
          })}
        </div>
      )}
      {message.content.trim().length > 0 && (
        <Markdown text={message.content} className="msg-body" breaks />
      )}
      {message.error && (
        <div className="banner error" style={{ margin: "8px 0 0" }}>
          {message.error}
        </div>
      )}
    </div>
  );
}

function LiveRunView({
  run,
  showReasoning,
  collapseToolCalls,
  onOpenSubagent,
}: {
  run: LiveRun;
  showReasoning: boolean;
  collapseToolCalls?: boolean;
  onOpenSubagent?: (toolCallId: string) => void;
}) {
  const approval = run.pendingApproval
    ? resolveApprovalDetails(run.pendingApproval, run.parts)
    : null;
  const terminal =
    run.status === "completed" || run.status === "error" || run.status === "stopped";
  const streaming = !terminal;
  const content = runContentOf(run);
  const hasContentParts = run.parts.some((part) => part.kind === "content" && part.text.length > 0);
  return (
    <div
      className={`msg assistant live ${run.cancelled ? "cancelled" : ""}`.trim()}
      style={{
        borderStyle: "dashed",
        borderColor: run.error ? "var(--danger)" : "var(--agent)",
      }}
    >
      <div className="msg-meta">
        <span>Assistant · live</span>
        <StatusBadge status={run.error && run.status !== "stopped" ? "error" : run.status} />
        <span className="badge">{run.source}</span>
        {terminal && <CopyButton text={content} className="copy-btn" />}
      </div>
      {run.parts.length > 0 && (
        <PartsView
          parts={run.parts}
          showReasoning={showReasoning}
          collapseToolCalls={collapseToolCalls}
          streaming={streaming}
          onOpenSubagent={onOpenSubagent}
        />
      )}
      {!hasContentParts && !run.error && run.parts.length === 0 && (
        <div className="msg-body live-placeholder">…</div>
      )}
      {run.error && (
        <div className="banner error" style={{ margin: "8px 0 0" }}>
          {run.error}
        </div>
      )}
      {run.pendingApproval && approval && (
        <div className="banner approval-banner" style={{ margin: "8px 0 0" }}>
          <div className="col" style={{ gap: 4 }}>
            <span>
              Waiting for approval: <span className="mono">{run.pendingApproval.toolName}</span>
            </span>
            {approval.summary && <span>{approval.summary}</span>}
            {approval.actionText && (
              <pre className="code" style={{ margin: 0, maxHeight: 160 }}>
                {approval.actionText}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function subagentLiveRun(run: LocalSubagentRun): LiveRun {
  const mappedStatus =
    run.status === "completed"
      ? "completed"
      : run.status === "failed"
        ? "error"
        : run.status === "cancelled"
          ? "stopped"
          : run.status === "running"
            ? "thinking"
            : run.status;
  let live: LiveRun = {
    chatId: run.chatId,
    token: run.id,
    parts: [],
    status: mappedStatus,
    source: "local",
  };
  for (const ev of run.events ?? []) {
    live = applyEngineEvent(live, ev);
  }
  if (!live.parts.some((part) => part.kind === "content" && part.text.trim().length > 0) && run.result) {
    live = { ...live, parts: [...live.parts, { kind: "content", text: run.result }] };
  }
  if (run.error) live = { ...live, error: run.error, status: "error" };
  if (run.status === "completed") live = { ...live, status: "completed" };
  if (run.status === "failed") live = { ...live, status: "error" };
  if (run.status === "cancelled") live = { ...live, status: "stopped" };
  return live;
}

function SubagentModal({
  runs,
  selectedId,
  onSelect,
  showReasoning,
  collapseToolCalls,
  onClose,
}: {
  runs: LocalSubagentRun[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  showReasoning: boolean;
  collapseToolCalls?: boolean;
  onClose: () => void;
}) {
  const selected = runs.find((r) => r.id === selectedId) ?? runs[0] ?? null;
  const live = selected ? subagentLiveRun(selected) : null;
  const terminal =
    !live || live.status === "completed" || live.status === "error" || live.status === "stopped";
  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{ alignItems: "center", justifyContent: "center", zIndex: 55 }}
    >
      <div
        className="dialog subagent-dialog"
        onClick={(e) => e.stopPropagation()}
        role="document"
      >
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Subagents</h2>
          <button className="btn ghost small" onClick={onClose}>
            Close
          </button>
        </div>
        {runs.length === 0 ? (
          <p className="muted">No subagents have run in this chat yet.</p>
        ) : (
          <div className="subagent-layout">
            <div className="subagent-list">
              {runs.map((run) => {
                const snippet = run.prompt.replace(/\s+/g, " ").trim();
                return (
                  <button
                    key={run.id}
                    className={`subagent-list-item ${selected?.id === run.id ? "active" : ""}`}
                    onClick={() => onSelect(run.id)}
                  >
                    <div className="row" style={{ justifyContent: "space-between", gap: 6 }}>
                      <span className="mono" style={{ fontSize: 10 }}>
                        {run.createdAt ? shortDate(run.createdAt) : run.id}
                      </span>
                      <span
                        className={`badge ${
                          run.status === "completed"
                            ? "ok"
                            : run.status === "failed"
                              ? "danger"
                              : "agent"
                        }`}
                      >
                        {run.status}
                      </span>
                    </div>
                    <div className="subagent-snippet">
                      {snippet.slice(0, 110)}
                      {snippet.length > 110 ? "…" : ""}
                    </div>
                  </button>
                );
              })}
            </div>
            <div className="subagent-chat">
              {selected && live ? (
                <>
                  <div className="msg user">
                    <div className="msg-meta">
                      <span>Subagent prompt</span>
                      <span>{shortDate(selected.createdAt)}</span>
                    </div>
                    <Markdown text={selected.prompt} className="msg-body" breaks />
                  </div>
                  <div
                    className={`msg assistant ${terminal ? "" : "live"}`}
                    style={{ marginTop: 10 }}
                  >
                    <div className="msg-meta">
                      <span>Subagent · {selected.id}</span>
                      <StatusBadge
                        status={live.status === "thinking" ? "thinking" : live.status}
                      />
                    </div>
                    {live.parts.length > 0 ? (
                      <PartsView
                        parts={live.parts}
                        showReasoning={showReasoning}
                        collapseToolCalls={collapseToolCalls}
                        streaming={!terminal}
                      />
                    ) : (
                      <div className="msg-body muted">Waiting for the subagent…</div>
                    )}
                    {live.error && (
                      <div className="banner error" style={{ margin: "8px 0 0" }}>
                        {live.error}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="muted">Select a subagent.</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function CheckpointMarker({
  checkpoint,
  disabled,
  onRestore,
}: {
  checkpoint: CheckpointInfo;
  disabled: boolean;
  onRestore: (cp: CheckpointInfo) => void;
}) {
  return (
    <div className={`checkpoint-marker ${checkpoint.legacy ? "legacy" : ""}`.trim()}>
      <span className="checkpoint-rail" aria-hidden="true" />
      <span className="checkpoint-label">
        Checkpoint · {checkpointDisplayTime(checkpoint)}
        {checkpoint.messageCount !== null && !checkpoint.legacy
          ? ` · after ${checkpoint.messageCount} message${checkpoint.messageCount === 1 ? "" : "s"}`
          : ""}
      </span>
      {checkpoint.legacy && <span className="badge warn">workspace only</span>}
      <button
        type="button"
        className="btn small"
        disabled={disabled}
        onClick={() => onRestore(checkpoint)}
        title={disabled ? "Stop the active run before restoring" : "Restore this checkpoint"}
      >
        Restore
      </button>
    </div>
  );
}

function LoginScreen({
  settings,
  onLogin,
}: {
  settings: DesktopSettings;
  onLogin: (baseUrl: string, username: string, password: string) => Promise<void>;
}) {
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!baseUrl.trim() || !username.trim() || !password) {
      setError("Server URL, username and password are required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onLogin(baseUrl.trim().replace(/\/+$/, ""), username.trim(), password);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="brand">
          <div className="brand-mark">AC</div>
          <span>AgentChat Desktop</span>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          Sign in to your AgentChat server. Local chats run on this device with your account's model
          access; cloud tools, cloud tasks and handoff connections use the server.
        </p>
        <label className="label">
          Server URL
          <input
            className="input"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://chatapi.example.com"
            autoComplete="url"
          />
        </label>
        <label className="label">
          Username
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
          />
        </label>
        <label className="label">
          Password
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
            }}
          />
        </label>
        {error && <div className="banner error">{error}</div>}
        <div className="dialog-actions">
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>
        <p className="muted" style={{ fontSize: 11, margin: 0 }}>
          Use your AgentChat server address. The server must have the native desktop API enabled.
        </p>
      </div>
    </div>
  );
}

function StylePreview({ style }: { style: UiStyleId }) {
  return (
    <div className={`style-preview style-preview-${style}`} aria-hidden="true">
      <div className="sp-side">
        <span className="sp-dot" />
        <span className="sp-line short" />
        <span className="sp-line" />
        <span className="sp-line" />
        <span className="sp-line short" />
      </div>
      <div className="sp-main">
        <div className="sp-top">
          <span className="sp-pill" />
          <span className="sp-pill" />
        </div>
        <div className="sp-user">
          <span className="sp-line" />
        </div>
        <div className="sp-assistant">
          <span className="sp-line" />
          <span className="sp-line short" />
          <span className="sp-tool">
            <span className="sp-tool-dot" />
            <span className="sp-line" />
          </span>
        </div>
        <div className="sp-composer">
          <span className="sp-line" />
          <span className="sp-send" />
        </div>
      </div>
    </div>
  );
}

function SettingsDialog({
  settings,
  auth,
  policy,
  onPreviewStyle,
  onClose,
  onSave,
  onToast,
}: {
  settings: DesktopSettings;
  auth: StoredAuth | null;
  policy: AuthStatus["cachedBootstrap"]["policy"];
  onPreviewStyle?: (style: string) => void;
  onClose: () => void;
  onSave: (next: DesktopSettings) => Promise<void>;
  onToast: (text: string, tone?: Toast["tone"]) => void;
}) {
  const [draft, setDraft] = useState<DesktopSettings>(settings);
  const [busy, setBusy] = useState(false);
  const [mcpTestId, setMcpTestId] = useState<string | null>(null);
  const [mcpTools, setMcpTools] = useState<Record<string, string[] | string>>({});
  const savedRef = useRef(false);

  useEffect(
    () => () => {
      if (!savedRef.current) onPreviewStyle?.(settings.uiStyle);
    },
    // Revert the live preview only when the dialog closes without saving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const set = <K extends keyof DesktopSettings>(key: K, value: DesktopSettings[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const chooseStyle = (style: UiStyleId) => {
    set("uiStyle", style);
    onPreviewStyle?.(style);
  };

  const activeStyle = normalizeUiStyle(draft.uiStyle);
  const activeStyleMeta = UI_STYLES.find((style) => style.id === activeStyle) ?? UI_STYLES[0];

  const setServer = (index: number, patch: Partial<McpServerConfig>) =>
    setDraft((d) => ({
      ...d,
      mcpServers: d.mcpServers.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    }));

  const addServer = () =>
    setDraft((d) => ({
      ...d,
      mcpServers: [
        ...d.mcpServers,
        { id: uid("mcp").slice(-8), name: "New MCP server", command: "npx", args: [], env: {}, enabled: false },
      ],
    }));

  const testServer = async (server: McpServerConfig) => {
    setMcpTestId(server.id);
    try {
      const tools = await ipc.mcpTest(server);
      setMcpTools((t) => ({ ...t, [server.id]: tools }));
      onToast(`MCP server connected (${tools.length} tools)`, "ok");
    } catch (err) {
      setMcpTools((t) => ({ ...t, [server.id]: err instanceof Error ? err.message : String(err) }));
      onToast("MCP connection failed", "error");
    } finally {
      setMcpTestId(null);
    }
  };

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="dialog wide">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Settings</h2>
          <button className="btn ghost small" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="style-section">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="label" style={{ margin: 0 }}>
              Interface style
            </span>
            <span className="muted" style={{ fontSize: 10 }}>
              Click to preview live · Save to keep
            </span>
          </div>
          <div className="style-gallery" role="radiogroup" aria-label="Interface style">
            {UI_STYLES.map((style) => {
              const active = activeStyle === style.id;
              return (
                <button
                  key={style.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`style-card ${active ? "active" : ""}`}
                  title={style.detail}
                  onClick={() => chooseStyle(style.id)}
                >
                  <StylePreview style={style.id} />
                  <span className="style-card-name">{style.name}</span>
                  <span className="style-card-tagline">{style.tagline}</span>
                </button>
              );
            })}
          </div>
          <div className="style-detail">
            <strong>{activeStyleMeta.name}</strong> — {activeStyleMeta.detail}
          </div>
        </div>

        <div className="grid2">
          <label className="label">
            Appearance
            <Dropdown
              value={draft.theme}
              options={[
                { value: "dark", label: "Dark" },
                { value: "light", label: "Light" },
                { value: "system", label: "System" },
              ]}
              onChange={(theme) => set("theme", theme)}
              ariaLabel="Appearance"
            />
          </label>
          <label className="label">
            Default mode
            <Dropdown
              value={draft.defaultMode}
              options={[
                { value: "local", label: "Local" },
                { value: "mixed", label: "Mixed" },
                { value: "cloud", label: "Cloud" },
              ]}
              onChange={(defaultMode) => set("defaultMode", defaultMode)}
              ariaLabel="Default mode"
            />
          </label>
          <label className="label">
            Default model
            <input
              className="input"
              value={draft.defaultModel}
              onChange={(e) => set("defaultModel", e.target.value)}
              placeholder="e.g. cmd:deepseek/…"
            />
          </label>
          <label className="label">
            Default permission mode
            <Dropdown
              value={draft.permissionMode}
              options={[
                { value: "ask", label: "Ask" },
                { value: "accept_edits", label: "Accept edits" },
                { value: "plan", label: "Plan" },
                { value: "full_access", label: "Full access" },
              ]}
              onChange={(permissionMode) => set("permissionMode", permissionMode)}
              ariaLabel="Default permission mode"
            />
          </label>
          <label className="label">
            Default reasoning effort
            <Dropdown
              value={draft.reasoningEffort}
              options={["low", "medium", "high", "max"].map((effort) => ({
                value: effort,
                label: effort,
              }))}
              onChange={(reasoningEffort) => set("reasoningEffort", reasoningEffort)}
              ariaLabel="Default reasoning effort"
            />
          </label>
          <label className="label">
            Server URL
            <input
              className="input"
              value={draft.baseUrl}
              onChange={(e) => set("baseUrl", e.target.value)}
            />
          </label>
          <label className="label">
            Device name
            <input
              className="input"
              value={draft.deviceName}
              onChange={(e) => set("deviceName", e.target.value)}
            />
          </label>
        </div>

        <div className="row" style={{ gap: 14 }}>
          <label className="row">
            <input
              type="checkbox"
              checked={draft.showReasoning}
              onChange={(e) => set("showReasoning", e.target.checked)}
            />
            Show reasoning
          </label>
          <label className="row">
            <input
              type="checkbox"
              checked={draft.autoTitle}
              onChange={(e) => set("autoTitle", e.target.checked)}
            />
            Auto-title chats
          </label>
          <label
            className="row"
            title="Group consecutive tool calls into one compact, expandable activity block"
          >
            <input
              type="checkbox"
              checked={draft.collapseToolCalls ?? true}
              onChange={(e) => set("collapseToolCalls", e.target.checked)}
            />
            Collapse tool calls
          </label>
          <label className="row">
            <input
              type="checkbox"
              checked={draft.computerUseConsent}
              onChange={(e) => set("computerUseConsent", e.target.checked)}
            />
            Computer-use consent (screen + input control)
          </label>
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="mono muted" style={{ fontSize: 10 }}>
              MCP SERVERS
            </span>
            <button className="btn small" onClick={addServer}>
              + Add server
            </button>
          </div>
          {draft.mcpServers.length === 0 && (
            <span className="muted">
              No MCP servers configured. Tools appear as mcp__&lt;id&gt;__&lt;tool&gt; in local runs.
            </span>
          )}
          {draft.mcpServers.map((server, index) => (
            <div key={server.id} className="card">
              <div className="grid2">
                <label className="label">
                  Id
                  <input
                    className="input"
                    value={server.id}
                    onChange={(e) => setServer(index, { id: e.target.value })}
                  />
                </label>
                <label className="label">
                  Name
                  <input
                    className="input"
                    value={server.name}
                    onChange={(e) => setServer(index, { name: e.target.value })}
                  />
                </label>
                <label className="label">
                  Command
                  <input
                    className="input"
                    value={server.command}
                    onChange={(e) => setServer(index, { command: e.target.value })}
                  />
                </label>
                <label className="label">
                  Args (space-separated)
                  <input
                    className="input"
                    value={server.args.join(" ")}
                    onChange={(e) =>
                      setServer(index, {
                        args: e.target.value
                          .split(/\s+/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </label>
              </div>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <label className="row">
                  <input
                    type="checkbox"
                    checked={server.enabled}
                    onChange={(e) => setServer(index, { enabled: e.target.checked })}
                  />
                  Enabled
                </label>
                <div className="row">
                  <button
                    className="btn small"
                    disabled={mcpTestId === server.id}
                    onClick={() => void testServer(server)}
                  >
                    {mcpTestId === server.id ? "Connecting…" : "Test connection"}
                  </button>
                  <button
                    className="btn small danger"
                    onClick={() =>
                      setDraft((d) => ({
                        ...d,
                        mcpServers: d.mcpServers.filter((s, i) => i !== index),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              </div>
              {mcpTools[server.id] !== undefined && (
                <div className="code">
                  {Array.isArray(mcpTools[server.id])
                    ? (mcpTools[server.id] as string[]).join("\n") || "connected (no tools)"
                    : String(mcpTools[server.id])}
                </div>
              )}
            </div>
          ))}
        </div>

        {policy && (
          <div className="card">
            <div className="mono muted" style={{ fontSize: 10 }}>
              SERVER POLICY CEILING
            </div>
            <div className="row mono" style={{ fontSize: 10, gap: 10 }}>
              <span>full access: {String(policy.allowFullAccess)}</span>
              <span>mcp: {String(policy.allowMcp)}</span>
              <span>subagents: {String(policy.allowSubagents)}</span>
              <span>computer use: {String(policy.allowComputerUse)}</span>
              <span>cloud tasks: {String(policy.allowCloudTasks)}</span>
              <span>max subagents: {policy.maxSubagentParallelism}</span>
            </div>
          </div>
        )}

        {auth && (
          <div className="row mono muted" style={{ fontSize: 10 }}>
            Signed in as {auth.username} · device {auth.deviceName} · v{auth.appVersion}
          </div>
        )}

        <div className="dialog-actions">
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              savedRef.current = true;
              try {
                await onSave(draft);
              } catch {
                savedRef.current = false;
              }
              setBusy(false);
            }}
          >
            {busy ? "Saving…" : "Save settings"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CloudTasksDialog({
  tasks,
  activeChat,
  prompt,
  title,
  wakeOnComplete,
  result,
  busyChatIds,
  onPrompt,
  onTitle,
  onWakeOnComplete,
  onClose,
  onCreate,
  onCancel,
  onResult,
  onContinue,
  onDownload,
  onRefresh,
}: {
  tasks: CloudTask[];
  activeChat: LocalChat | null;
  prompt: string;
  title: string;
  wakeOnComplete: boolean;
  result: Record<string, unknown> | null;
  busyChatIds: string[];
  onPrompt: (v: string) => void;
  onTitle: (v: string) => void;
  onWakeOnComplete: (v: boolean) => void;
  onClose: () => void;
  onCreate: () => void;
  onCancel: (id: string) => void;
  onResult: (task: CloudTask) => void;
  onContinue: (task: CloudTask) => void;
  onDownload: (taskId: string, name: string) => void;
  onRefresh: () => void;
}) {
  const resultArtifacts =
    (result?.artifacts as Array<{ name: string; size: number }> | undefined) ?? [];
  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="dialog wide">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Cloud tasks</h2>
          <div className="row">
            <button className="btn small" onClick={onRefresh}>
              Refresh
            </button>
            <button className="btn ghost small" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        <div className="card">
          <div className="mono muted" style={{ fontSize: 10 }}>
            NEW TASK {activeChat ? `· parent: ${activeChat.title}` : "· select a chat first"}
          </div>
          <div className="grid2">
            <label className="label">
              Title (optional)
              <input className="input" value={title} onChange={(e) => onTitle(e.target.value)} />
            </label>
            <label className="label">
              Prompt
              <input
                className="input"
                value={prompt}
                onChange={(e) => onPrompt(e.target.value)}
                placeholder="Research … and put the report in output/"
                onKeyDown={(e) => {
                  if (e.key === "Enter") onCreate();
                }}
              />
            </label>
          </div>
          <label className="row">
            <input
              type="checkbox"
              checked={wakeOnComplete}
              onChange={(e) => onWakeOnComplete(e.target.checked)}
            />
            Wake chat when complete
          </label>
          <p className="muted" style={{ margin: 0, fontSize: 11 }}>
            When off, the task only notifies you; use “Continue in chat” when you want a follow-up
            run in the parent chat.
          </p>
          <div className="dialog-actions">
            <button
              className="btn primary"
              disabled={!activeChat || !prompt.trim()}
              onClick={onCreate}
            >
              Queue cloud task
            </button>
          </div>
        </div>

        {tasks.length === 0 ? (
          <span className="muted">No cloud tasks for this device.</span>
        ) : (
          tasks.map((task) => {
            const completed = task.status === "done" || task.status === "completed";
            const parentBusy = busyChatIds.includes(task.parentLocalChatId);
            return (
              <div key={task.id} className="card">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <div className="row">
                    <span className="badge agent">{task.status}</span>
                    <strong>{task.title ?? "Untitled task"}</strong>
                  </div>
                  <div className="row">
                    <button className="btn small" onClick={() => onResult(task)}>
                      View result
                    </button>
                    {completed && (
                      <button
                        className="btn small primary"
                        disabled={parentBusy}
                        title={
                          parentBusy
                            ? "The parent chat is busy; wait for its run to finish."
                            : "Wake the parent chat with this task's result"
                        }
                        onClick={() => onContinue(task)}
                      >
                        Continue in chat
                      </button>
                    )}
                    {["queued", "running"].includes(task.status) && (
                      <button className="btn small danger" onClick={() => onCancel(task.id)}>
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
                <div className="row mono muted" style={{ fontSize: 10 }}>
                  <span>{task.id}</span>
                  <span>parent {task.parentLocalChatId}</span>
                  <span>{shortDate(task.createdAt)}</span>
                  {task.completedAt && <span>done {shortDate(task.completedAt)}</span>}
                  {task.errorMessage && (
                    <span style={{ color: "var(--danger)" }}>{task.errorMessage}</span>
                  )}
                </div>
              </div>
            );
          })
        )}

        {result && (
          <div className="card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span className="mono muted" style={{ fontSize: 10 }}>
                RESULT · {String(result.status)}
              </span>
              {resultArtifacts.length > 0 && (
                <span className="badge">{resultArtifacts.length} artifact(s)</span>
              )}
            </div>
            {result.content !== undefined && (
              <Markdown text={String(result.content)} className="msg-body result-markdown" />
            )}
            {result.errorMessage !== undefined && result.errorMessage !== null && (
              <div className="code" style={{ color: "var(--danger)" }}>
                {String(result.errorMessage)}
              </div>
            )}
            {resultArtifacts.map((a) => (
              <div key={a.name} className="row" style={{ justifyContent: "space-between" }}>
                <span className="mono" style={{ fontSize: 11 }}>
                  {a.name} · {prettyBytes(a.size)}
                </span>
                <button className="btn small" onClick={() => onDownload(String(result.taskId), a.name)}>
                  Download
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
