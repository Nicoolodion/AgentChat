import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  events,
  ipc,
  openFiles,
  pickSavePath,
  type AppInfo,
  type AuthStatus,
  type CloudTask,
  type CloudTool,
  type DesktopSettings,
  type EngineEvent,
  type LocalChat,
  type LocalChatDetail,
  type LocalMessage,
  type LocalToolCall,
  type McpServerConfig,
  type PermissionMode,
  type RuntimeMode,
  type SsePayload,
  type StoredAuth,
} from "./lib/ipc";

type LiveRun = {
  chatId: string;
  content: string;
  reasoning: string;
  toolCalls: LocalToolCall[];
  status: string;
  pendingApproval?: { toolCallId: string; toolName: string; description: string };
  error?: string;
  source: "local" | "cloud";
};

type CloudMessage = {
  id: string;
  role: string;
  content: string;
  reasoning?: string;
  reasoningSegments?: { text: string; beforeToolIndex: number }[];
  contentSegments?: { text: string; beforeToolIndex: number }[];
  toolCalls?: LocalToolCall[];
  createdAt: string;
};

type PendingAttachment = {
  id: string;
  fileName: string;
  path?: string;
  size?: number;
};

type Toast = { id: number; text: string; tone?: "ok" | "error" | "warn" };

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

export default function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [chats, setChats] = useState<LocalChat[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [detail, setDetail] = useState<LocalChatDetail | null>(null);
  const [cloudMessages, setCloudMessages] = useState<CloudMessage[]>([]);
  const [models, setModels] = useState<Array<{ id: string; displayName?: string }>>([]);
  const [cloudTools, setCloudTools] = useState<CloudTool[]>([]);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRun>>({});
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [filePaths, setFilePaths] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [tasks, setTasks] = useState<CloudTask[]>([]);
  const [taskResult, setTaskResult] = useState<Record<string, unknown> | null>(null);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [inspectorFiles, setInspectorFiles] = useState<Array<{ path: string; size: number }>>([]);
  const [checkpoints, setCheckpoints] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  const activeChatIdRef = useRef<string | null>(null);
  const activeChatRef = useRef<LocalChat | null>(null);
  const settingsRef = useRef<DesktopSettings | null>(null);
  const eventCursorRef = useRef(0);
  const streamsRef = useRef<Record<string, { kind: "events" | "cloudsend"; chatId?: string; cancel?: boolean }>>({});
  const toastSeq = useRef(1);

  activeChatIdRef.current = activeChatId;
  settingsRef.current = settings;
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

  const applyTheme = useCallback((theme: string) => {
    const resolved =
      theme === "system"
        ? window.matchMedia?.("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark"
        : theme;
    document.documentElement.dataset.theme = resolved === "light" ? "light" : "dark";
  }, []);

  const refreshModels = useCallback(async () => {
    const res = await ipc.cloudApi("GET", "/api/native/v1/models");
    if (res.status < 400) {
      const list = (res.body.models as Array<{ id: string; displayName?: string }>) ?? [];
      setModels(list);
    }
  }, []);

  const refreshCloudTools = useCallback(async () => {
    const res = await ipc.cloudApi("GET", "/api/native/v1/cloud/tools");
    if (res.status < 400) {
      setCloudTools(((res.body.tools as CloudTool[]) ?? []).filter(Boolean));
    }
  }, []);

  const loadChats = useCallback(async () => {
    const list = await ipc.localChatsList();
    setChats(list);
    return list;
  }, []);

  const loadCloudDetail = useCallback(async (cloudChatId: string) => {
    const res = await ipc.cloudApi("GET", `/api/native/v1/chats/${encodeURIComponent(cloudChatId)}`);
    if (res.status < 400 && res.body.chat) {
      const chat = res.body.chat as { messages?: CloudMessage[] };
      setCloudMessages(chat.messages ?? []);
    }
  }, []);

  const loadDetail = useCallback(
    async (chatId: string) => {
      const d = await ipc.localChatGet(chatId);
      setDetail(d);
      setCheckpoints(d.checkpoints ?? []);
      const chat = d.chat;
      if (chat.mode === "cloud" && chat.cloudChatId) {
        await loadCloudDetail(chat.cloudChatId);
      } else {
        setCloudMessages([]);
      }
      try {
        const files = await ipc.localWorkspaceFiles(chatId);
        const list = (files.files as Array<{ path: string; size: number }>) ?? [];
        setInspectorFiles(list);
      } catch {
        setInspectorFiles([]);
      }
    },
    [loadCloudDetail],
  );

  const openChat = useCallback(
    async (chatId: string) => {
      setActiveChatId(chatId);
      setLocalError(null);
      setInput("");
      setAttachments([]);
      setFilePaths([]);
      try {
        await loadDetail(chatId);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    },
    [loadDetail],
  );

  const startEventsStream = useCallback(() => {
    const requestId = "events-stream";
    if (!authStatusRef.current?.loggedIn) return;
    if (streamsRef.current[requestId] && !streamsRef.current[requestId]!.cancel) return;
    streamsRef.current[requestId] = { kind: "events", cancel: false };
    const path = `/api/native/v1/events?after=${eventCursorRef.current}`;
    const scheduleRetry = () => {
      const stream = streamsRef.current[requestId];
      if (!stream || stream.cancel) return;
      delete streamsRef.current[requestId];
      if (authStatusRef.current?.loggedIn) {
        window.setTimeout(() => startEventsStream(), 2500);
      }
    };
    void ipc
      .cloudSseGet(requestId, path)
      .then(() => scheduleRetry())
      .catch(() => scheduleRetry());
  }, []);

  const stopEventsStream = useCallback(() => {
    const existing = streamsRef.current["events-stream"];
    if (existing) {
      existing.cancel = true;
      void ipc.cloudSseCancel("events-stream").catch(() => undefined);
    }
    delete streamsRef.current["events-stream"];
  }, []);

  const boot = useCallback(async () => {
    setLoading(true);
    try {
      const appInfo = await ipc.appInfo();
      setInfo(appInfo);
      const s = await ipc.settingsGet();
      setSettings(s);
      applyTheme(s.theme);
      const status = await ipc.authStatus();
      authStatusRef.current = status;
      setAuthStatus(status);
      const cursor = await ipc.nativeEventsCursorGet().catch(() => 0);
      eventCursorRef.current = cursor;
      if (status.loggedIn) {
        const list = await loadChats();
        if (list.length > 0) {
          await openChat(list[0]!.id);
        }
        void refreshModels().catch(() => undefined);
        void refreshCloudTools().catch(() => undefined);
        startEventsStream();
        void (async () => {
          try {
            await ipc.bootstrapGet();
            const latest = await ipc.authStatus();
            authStatusRef.current = latest;
            setAuthStatus(latest);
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
  }, [applyTheme, loadChats, openChat, refreshCloudTools, refreshModels, startEventsStream, toast]);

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
          const ev = payload.event;
          setLiveRuns((prev) => {
            const existing =
              prev[payload.chatId] ??
              ({
                chatId: payload.chatId,
                content: "",
                reasoning: "",
                toolCalls: [],
                status: "thinking",
                source: "local",
              } satisfies LiveRun);
            const next: LiveRun = { ...existing, toolCalls: [...existing.toolCalls] };
            applyEngineEvent(next, ev);
            return { ...prev, [payload.chatId]: next };
          });
        }),
      );
      unlisteners.push(
        await events.onAgentComplete((payload) => {
          const { chatId, ok, error } = payload;
          if (!ok && error) {
            toast(error, "error");
          }
          setLiveRuns((prev) => {
            const copy = { ...prev };
            delete copy[chatId];
            return copy;
          });
          void loadChats();
          if (chatId === activeChatIdRef.current) {
            void loadDetail(chatId).catch(() => undefined);
          }
        }),
      );
      unlisteners.push(
        await events.onCloudSse((payload) => {
          handleCloudSse(payload);
        }),
      );
      unlisteners.push(
        await events.onHandoffUpdated((payload) => {
          void loadChats();
          if (activeChatIdRef.current) void loadDetail(activeChatIdRef.current).catch(() => undefined);
          if (payload.status) toast(`Handoff ${String(payload.status)}`, String(payload.status) === "completed" ? "ok" : "warn");
        }),
      );
      unlisteners.push(
        await events.onCloudTaskCompleted((payload) => {
          toast(`Cloud task finished (${String(payload.taskId ?? "")})`, "ok");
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
          toast(payload.reason ? `Session ended: ${payload.reason}` : "Session ended. Please sign in again.", "error");
          void signOut();
        }),
      );
    };
    void setup();
    return () => {
      for (const off of unlisteners) off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCloudSse = useCallback(
    (payload: SsePayload) => {
      const { requestId, type, data } = payload;
      const stream = streamsRef.current[requestId];
      if (!stream) return;
      if (stream.kind === "events") {
        handleNativeEvent(requestId, type, data);
        return;
      }
      if (stream.kind === "cloudsend" && stream.chatId) {
        const chatId = stream.chatId;
        if (type === "__error") {
          const d = data as { message?: string; error?: { error?: { message?: string } } };
          const msg = d?.message ?? d?.error?.error?.message ?? "Cloud request failed";
          toast(msg, "error");
          setLiveRuns((prev) => {
            const run = prev[chatId];
            return run ? { ...prev, [chatId]: { ...run, error: msg } } : prev;
          });
          return;
        }
        if (type === "__end") {
          const chat = activeChatRef.current;
          if (chatId === activeChatIdRef.current && chat?.cloudChatId) {
            void loadCloudDetail(chat.cloudChatId).catch(() => undefined);
          }
          setTimeout(() => {
            setLiveRuns((prev) => {
              const copy = { ...prev };
              delete copy[chatId];
              return copy;
            });
          }, 600);
          delete streamsRef.current[requestId];
          return;
        }
        if (type === "error") {
          const d = data as { message?: string; error?: { message?: string } };
          toast(String(d?.message ?? d?.error?.message ?? "Cloud error"), "error");
        }
        setLiveRuns((prev) => {
          const existing =
            prev[chatId] ??
            ({
              chatId,
              content: "",
              reasoning: "",
              toolCalls: [],
              status: "thinking",
              source: "cloud",
            } satisfies LiveRun);
          const next: LiveRun = { ...existing, toolCalls: [...existing.toolCalls], source: "cloud" };
          applyCloudSseEvent(next, type, data);
          return { ...prev, [chatId]: next };
        });
        if (type === "done") {
          const chat = activeChatRef.current;
          if (chatId === activeChatIdRef.current && chat?.cloudChatId) {
            void loadCloudDetail(chat.cloudChatId);
          }
          void loadChats();
        }
      }
    },
    [loadChats, loadCloudDetail, toast],
  );

  const liveRunsRef = useRef(liveRuns);
  liveRunsRef.current = liveRuns;

  const handleNativeEvent = useCallback(
    (requestId: string, type: string, data: unknown) => {
      if (type === "__end" || type === "__error") {
        const stream = streamsRef.current[requestId];
        if (stream && !stream.cancel) {
          delete streamsRef.current[requestId];
          if (authStatusRef.current?.loggedIn) {
            window.setTimeout(() => startEventsStream(), type === "__error" ? 5000 : 1500);
          }
        }
        return;
      }
      if (type !== "native_event") return;
      const event = data as {
        id: number;
        type: string;
        payload: Record<string, unknown>;
      };
      if (typeof event.id === "number") {
        eventCursorRef.current = Math.max(eventCursorRef.current, event.id);
        void ipc.nativeEventsCursorSet(eventCursorRef.current).catch(() => undefined);
      }
      if (event.type === "cloud_task.completed") {
        const task = event.payload.task as CloudTask | undefined;
        const parentLocalChatId = String(event.payload.parentLocalChatId ?? task?.parentLocalChatId ?? "");
        toast(`Cloud task completed${task?.title ? `: ${task.title}` : ""}`, "ok");
        void loadChats();
        if (task && task.wakeOnComplete !== false && parentLocalChatId) {
          const parent = chatsRef.current.find((c) => c.id === parentLocalChatId);
          if (parent) {
            if (liveRunsRef.current[parent.id]) {
              toast("Cloud task finished while this chat is busy; auto-continuation skipped.", "warn");
            } else {
              void ipc
                .localTaskWake(parent.id, task.id, true)
                .then(() => {
                  void loadChats();
                  if (parent.id === activeChatIdRef.current) void loadDetail(parent.id).catch(() => undefined);
                })
                .catch((err) => toast(err instanceof Error ? err.message : String(err), "error"));
            }
          }
        }
      } else if (event.type === "cloud_task.failed") {
        toast(
          `Cloud task failed: ${String(event.payload.errorMessage ?? "unknown error")}`,
          "error",
        );
        void loadChats();
      } else if (event.type === "cloud_task.cancelled") {
        void loadChats();
      } else if (event.type === "handoff.updated") {
        void loadChats();
        if (activeChatIdRef.current) void loadDetail(activeChatIdRef.current).catch(() => undefined);
      } else if (event.type === "device.revoked") {
        toast("This device was revoked. Please sign in again.", "error");
        void signOut();
      } else if (event.type === "system.notice") {
        toast(String(event.payload.message ?? "Notice"), "warn");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadChats, loadDetail, startEventsStream, toast],
  );

  const authStatusRef = useRef(authStatus);
  authStatusRef.current = authStatus;
  const chatsRef = useRef(chats);
  chatsRef.current = chats;

  // ── Actions ────────────────────────────────────────────────────────────────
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
    }) => {
      if (!activeChatId) return;
      try {
        const updated = await ipc.localChatUpdate({ chatId: activeChatId, ...patch });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        setDetail((prev) => (prev ? { ...prev, chat: updated } : prev));
        if (patch.mode && patch.mode !== "local" && patch.mode !== "mixed" && patch.mode !== "cloud") return;
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [activeChatId, toast],
  );

  const deleteActiveChat = useCallback(async () => {
    if (!activeChatId) return;
    try {
      await ipc.localChatDelete(activeChatId);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
      return;
    }
    const list = await loadChats();
    if (list.length > 0) await openChat(list[0]!.id);
    else {
      setActiveChatId(null);
      setDetail(null);
    }
  }, [activeChatId, loadChats, openChat, toast]);

  const attachFiles = useCallback(async () => {
    if (!activeChat) return;
    const paths = await openFiles();
    if (!paths.length) return;
    if (activeChat.mode === "cloud") {
      setFilePaths((p) => [...p, ...paths]);
      setAttachments((a) => [
        ...a,
        ...paths.map((p) => ({
          id: uid("file"),
          fileName: p.split(/[\\/]/).pop() ?? p,
        })),
      ]);
      return;
    }
    try {
      const uploaded = await ipc.localAttachFiles(activeChat.id, paths);
      setAttachments((a) => [
        ...a,
        ...uploaded.map((u) => ({
          id: String(u.id ?? uid("att")),
          fileName: String(u.fileName ?? "file"),
          path: String(u.path ?? ""),
          size: Number(u.size ?? 0),
        })),
      ]);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [activeChat, toast]);

  const send = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat || !input.trim()) return;
    if (liveRunsRef.current[chat.id]) return;
    if (chat.mode !== "cloud" && chat.ownerState === "on_cloud") return;
    if (!allowedModesFor(authStatusRef.current).includes(chat.mode as RuntimeMode)) {
      toast("This run mode is disabled by the server.", "warn");
      return;
    }
    const prompt = input.trim();
    setInput("");
    const attached = attachments;
    const paths = filePaths;
    setAttachments([]);
    setFilePaths([]);

    if (chat.mode === "cloud") {
      let cloudChatId = chat.cloudChatId;
      try {
        if (!cloudChatId) {
          const created = await ipc.cloudApi("POST", "/api/native/v1/chats", {
            model: chat.model || undefined,
            title: chat.title === "New chat" ? undefined : chat.title,
            webSearchEnabled: true,
          });
          if (created.status >= 400) {
            const msg =
              (created.body.error as { message?: string } | undefined)?.message ??
              "Could not create cloud chat";
            throw new Error(msg);
          }
          cloudChatId = String((created.body.chat as { id?: string })?.id ?? "");
          if (!cloudChatId) throw new Error("Cloud chat id missing");
          const linked = await ipc.localChatLinkCloud(chat.id, cloudChatId, "on_cloud");
          setChats((prev) => prev.map((c) => (c.id === linked.id ? linked : c)));
          setDetail((prev) => (prev ? { ...prev, chat: linked } : prev));
        }
        let attachmentIds: string[] = [];
        if (paths.length) {
          const uploaded = await ipc.cloudAttachmentUpload(paths);
          attachmentIds = uploaded.map((u) => String(u.id));
        }
        const requestId = uid("cloud");
        streamsRef.current[requestId] = { kind: "cloudsend", chatId: chat.id };
        setLiveRuns((prev) => ({
          ...prev,
          [chat.id]: {
            chatId: chat.id,
            content: "",
            reasoning: "",
            toolCalls: [],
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
          .cloudSsePost(requestId, `/api/native/v1/chats/${encodeURIComponent(cloudChatId)}/messages`, sendBody)
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            toast(msg, "error");
            delete streamsRef.current[requestId];
            setLiveRuns((prev) => {
              const copy = { ...prev };
              delete copy[chat.id];
              return copy;
            });
          });
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
      return;
    }

    try {
      setLiveRuns((prev) => ({
        ...prev,
        [chat.id]: {
          chatId: chat.id,
          content: "",
          reasoning: "",
          toolCalls: [],
          status: "thinking",
          source: "local",
        },
      }));
      void loadDetail(chat.id).catch(() => undefined);
      const pending = ipc.localChatSend(chat.id, prompt);
      void pending.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        toast(msg, "error");
        setLiveRuns((prev) => {
          const copy = { ...prev };
          delete copy[chat.id];
          return copy;
        });
        if (chat.id === activeChatIdRef.current) {
          void loadDetail(chat.id).catch(() => undefined);
        }
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
    void attached;
  }, [attachments, filePaths, input, loadDetail, toast]);

  const stop = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    const run = liveRunsRef.current[chat.id];
    if (run?.source === "cloud") {
      for (const [requestId, stream] of Object.entries(streamsRef.current)) {
        if (stream.kind === "cloudsend" && stream.chatId === chat.id) {
          void ipc.cloudSseCancel(requestId).catch(() => undefined);
          delete streamsRef.current[requestId];
        }
      }
      if (chat.cloudChatId) {
        try {
          const res = await ipc.cloudApi("GET", `/api/native/v1/chats/${encodeURIComponent(chat.cloudChatId)}`);
          const sessionId = (res.body.chat as { agentSession?: { id?: string } } | undefined)?.agentSession?.id;
          if (sessionId) {
            await ipc.cloudApi("POST", `/api/native/v1/agent/sessions/${encodeURIComponent(sessionId)}/stop`, {});
          }
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      }
      setLiveRuns((prev) => {
        const copy = { ...prev };
        delete copy[chat.id];
        return copy;
      });
      if (chat.cloudChatId) void loadCloudDetail(chat.cloudChatId).catch(() => undefined);
      return;
    }
    void ipc.localCancel(chat.id).catch(() => undefined);
  }, [loadCloudDetail, toast]);

  const pushToCloud = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat) return;
    setHandoffBusy(true);
    try {
      await ipc.localHandoffPush(chat.id, true, undefined);
      await loadChats();
      await loadDetail(chat.id);
      toast("Chat moved to the cloud", "ok");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setHandoffBusy(false);
    }
  }, [loadChats, loadDetail, toast]);

  const pullToDesktop = useCallback(async () => {
    const chat = activeChatRef.current;
    if (!chat?.cloudChatId) return;
    setHandoffBusy(true);
    try {
      const res = await ipc.localHandoffPull(chat.cloudChatId, chat.id, false);
      await loadChats();
      await loadDetail(res.localChatId ? String(res.localChatId) : chat.id);
      toast(`Pulled ${String(res.messageCount ?? 0)} messages to this device`, "ok");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setHandoffBusy(false);
    }
  }, [loadChats, loadDetail, toast]);

  const openTasks = useCallback(async () => {
    setTasksOpen(true);
    setTaskResult(null);
    try {
      const res = await ipc.cloudApi("GET", "/api/native/v1/cloud/tasks");
      if (res.status < 400) setTasks((res.body.tasks as CloudTask[]) ?? []);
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
        wakeOnComplete: true,
      });
      if (res.status >= 400) {
        const msg = (res.body.error as { message?: string } | undefined)?.message ?? "Task failed";
        throw new Error(msg);
      }
      setTaskPrompt("");
      setTaskTitle("");
      toast("Cloud task queued", "ok");
      await openTasks();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [openTasks, taskPrompt, taskTitle, toast]);

  const cancelCloudTask = useCallback(
    async (taskId: string) => {
      const res = await ipc.cloudApi("POST", `/api/native/v1/cloud/tasks/${encodeURIComponent(taskId)}/cancel`, {});
      if (res.status >= 400) toast("Cancel failed", "error");
      else await openTasks();
    },
    [openTasks, toast],
  );

  const showTaskResult = useCallback(
    async (task: CloudTask) => {
      const res = await ipc.cloudApi("GET", `/api/native/v1/cloud/tasks/${encodeURIComponent(task.id)}/result`);
      if (res.status < 400) setTaskResult(res.body);
      else toast("No result yet", "warn");
      void task;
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

  const signOut = useCallback(async () => {
    stopEventsStream();
    for (const [requestId, stream] of Object.entries(streamsRef.current)) {
      if (stream.kind === "cloudsend") {
        void ipc.cloudSseCancel(requestId).catch(() => undefined);
        delete streamsRef.current[requestId];
      }
    }
    await ipc.authLogout().catch(() => undefined);
    authStatusRef.current = null;
    setAuthStatus(null);
    setChats([]);
    setActiveChatId(null);
    setDetail(null);
    setCloudMessages([]);
    setLiveRuns({});
  }, [stopEventsStream]);

  const handleApproval = useCallback(
    async (decision: "allow_once" | "allow_session" | "deny") => {
      const run = liveRunsRef.current[activeChatIdRef.current ?? ""];
      const chatId = activeChatIdRef.current;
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

  const restoreCheckpoint = useCallback(
    async (cp: string) => {
      if (!activeChatId) return;
      if (liveRunsRef.current[activeChatId]) {
        toast("Stop the active run before restoring a checkpoint.", "warn");
        return;
      }
      try {
        await ipc.checkpointRestore(activeChatId, cp);
        toast("Workspace restored from checkpoint", "ok");
        await loadDetail(activeChatId);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [activeChatId, loadDetail, toast],
  );

  const applySettings = useCallback(
    async (next: DesktopSettings) => {
      try {
        const saved = await ipc.settingsUpdate(next);
        setSettings(saved);
        applyTheme(saved.theme);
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
    [applyTheme, stopEventsStream, toast],
  );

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
          const list = await loadChats();
          if (list.length) await openChat(list[0]!.id);
          startEventsStream();
        }}
      />
    );
  }

  const messages: Array<LocalMessage | CloudMessage> =
    activeChat?.mode === "cloud" && activeChat.cloudChatId ? cloudMessages : detail?.messages ?? [];
  const readOnly = Boolean(activeChat && activeChat.mode !== "cloud" && activeChat.ownerState === "on_cloud");
  const busy = Boolean(liveRun);
  const allowedModes = allowedModesFor(authStatus);
  const modeAllowed = !activeChat || allowedModes.includes(activeChat.mode as RuntimeMode);
  const caps = authStatus?.cachedBootstrap?.capabilities;
  const tasksAvailable = caps?.cloudTasks !== false && caps?.cloudMode !== false;
  const pushAvailable = caps?.handoffToCloud !== false;
  const pullAvailable = caps?.handoffToDesktop !== false;

  return (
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
          {chats.map((chat) => (
            <button
              key={chat.id}
              className={`chat-item ${chat.id === activeChatId ? "active" : ""}`}
              onClick={() => void openChat(chat.id)}
            >
              <div className="chat-item-title">
                <span>{chat.title}</span>
                {chat.ownerState === "on_cloud" && <span className="badge accent">cloud</span>}
              </div>
              <div className="chat-item-meta">
                <span className="badge">{chat.mode}</span>
                <span>{chat.permissionMode.replace("_", " ")}</span>
                <span>{shortDate(chat.updatedAt)}</span>
              </div>
            </button>
          ))}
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
            <p className="muted">Create a local chat, or sign in to use cloud tools and tasks.</p>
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
                  MODEL
                </span>
                <select
                  className="select"
                  value={activeChat.model}
                  disabled={readOnly}
                  onChange={(e) => void updateActiveChat({ model: e.target.value })}
                >
                  <option value={activeChat.model}>{activeChat.model || "default"}</option>
                  {models
                    .filter((m) => m.id !== activeChat.model)
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id}
                      </option>
                    ))}
                </select>
              </label>
              <select
                className="select"
                value={activeChat.permissionMode}
                disabled={readOnly}
                title="Permission mode"
                onChange={(e) => void updateActiveChat({ permissionMode: e.target.value })}
              >
                {(["ask", "accept_edits", "plan", "full_access"] as PermissionMode[]).map((p) => (
                  <option key={p} value={p}>
                    {p.replace("_", " ")}
                  </option>
                ))}
              </select>
              <div className="topbar-spacer" />
              {activeChat.ownerState !== "on_cloud" && activeChat.mode !== "cloud" && (
                <button
                  className="btn primary"
                  disabled={handoffBusy || busy || !pushAvailable}
                  title={!pushAvailable ? "Handoff to cloud is disabled by the server policy" : undefined}
                  onClick={() => void pushToCloud()}
                >
                  {handoffBusy ? "Working…" : "Push to cloud"}
                </button>
              )}
              {Boolean(activeChat.cloudChatId) && (activeChat.ownerState === "on_cloud" || activeChat.mode === "cloud") && (
                <button
                  className="btn"
                  disabled={handoffBusy || busy || !pullAvailable}
                  title={!pullAvailable ? "Handoff to desktop is disabled by the server policy" : undefined}
                  onClick={() => void pullToDesktop()}
                >
                  {handoffBusy ? "Working…" : "Pull to desktop"}
                </button>
              )}
              <button className="btn ghost" onClick={() => setInspectorOpen((x) => !x)} title="Toggle inspector">
                Inspector
              </button>
              <button
                className="btn danger small"
                disabled={busy || handoffBusy}
                onClick={() => void deleteActiveChat()}
                title="Delete local chat"
              >
                Delete
              </button>
            </header>

            {readOnly && (
              <div className="banner">
                This chat is currently on the cloud. Pull it to this desktop to continue locally.
              </div>
            )}
            {activeChat.mode === "mixed" && (
              <div className="banner info">
                Mixed mode: {cloudTools.length} cloud tool(s) available alongside local tools; delegated work runs as cloud tasks.
              </div>
            )}
            {localError && <div className="banner error">{localError}</div>}
            {!modeAllowed && (
              <div className="banner error">This run mode is disabled by the server policy.</div>
            )}

            <div className="split">
              <div className="main" style={{ minHeight: 0 }}>
                <div className="transcript">
                  {messages.length === 0 && !liveRun && (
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
                    <MessageView
                      key={m.id}
                      message={m}
                      isNewest={index === messages.length - 1}
                      showReasoning={settings.showReasoning}
                    />
                  ))}
                  {liveRun && (
                    <LiveRunView run={liveRun} showReasoning={settings.showReasoning} />
                  )}
                </div>

                <div className="composer">
                  {attachments.length > 0 && (
                    <div className="composer-tools">
                      {attachments.map((a) => (
                        <span key={a.id} className="attach-chip">
                          {a.fileName}
                          {a.size ? ` · ${prettyBytes(a.size)}` : ""}
                          <button
                            className="btn small ghost"
                            onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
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
                          ? "This chat is on the cloud — pull it back to continue on this device."
                          : activeChat.mode === "mixed"
                            ? "Ask anything… cloud_* tools and cloud tasks are available in Mixed mode."
                            : "Ask anything… files live in this chat's workspace."
                      }
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                    />
                    {busy ? (
                      <button className="btn danger" onClick={() => void stop()}>
                        Stop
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
                      <select
                        className="select"
                        value={activeChat.reasoningEffort ?? settings.reasoningEffort}
                        disabled={readOnly}
                        onChange={(e) => void updateActiveChat({ reasoningEffort: e.target.value })}
                      >
                        {["low", "medium", "high", "max"].map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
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
                          <div key={f.path} className="row" style={{ justifyContent: "space-between" }}>
                            <span className="mono" style={{ fontSize: 11 }}>
                              {f.path}
                            </span>
                            <span className="muted mono" style={{ fontSize: 10 }}>
                              {prettyBytes(f.size)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="card">
                    <div className="mono muted" style={{ fontSize: 10 }}>
                      CHECKPOINTS
                    </div>
                    {checkpoints.length === 0 ? (
                      <span className="muted">Checkpoints are created before each local turn.</span>
                    ) : (
                      checkpoints.slice(0, 8).map((cp) => (
                        <div key={cp} className="row" style={{ justifyContent: "space-between" }}>
                          <span className="mono" style={{ fontSize: 10 }}>
                            {cp.replace(/^.*\//, "")}
                          </span>
                          <button
                            className="btn small"
                            disabled={busy}
                            onClick={() => void restoreCheckpoint(cp)}
                          >
                            Restore
                          </button>
                        </div>
                      ))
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
      {liveRun?.pendingApproval && (
        <div className="overlay" role="dialog" aria-modal="true">
          <div className="dialog">
            <h2>Approve tool call?</h2>
            <p className="muted" style={{ margin: 0 }}>
              The agent wants to run <span className="mono">{liveRun.pendingApproval.toolName}</span>.
            </p>
            <div className="code">{liveRun.pendingApproval.description}</div>
            <div className="dialog-actions">
              <button className="btn danger" onClick={() => void handleApproval("deny")}>
                Deny
              </button>
              <button className="btn" onClick={() => void handleApproval("allow_once")}>
                Allow once
              </button>
              <button className="btn primary" onClick={() => void handleApproval("allow_session")}>
                Allow for session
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
          onClose={() => setSettingsOpen(false)}
          onSave={async (next) => {
            try {
              await applySettings(next);
              setSettingsOpen(false);
            } catch {
              /* error already toasted; keep the dialog open */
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
          result={taskResult}
          onPrompt={setTaskPrompt}
          onTitle={setTaskTitle}
          onClose={() => setTasksOpen(false)}
          onCreate={() => void createCloudTask()}
          onCancel={(id) => void cancelCloudTask(id)}
          onResult={(task) => void showTaskResult(task)}
          onDownload={(taskId, name) => void downloadTaskArtifact(taskId, name)}
          onRefresh={() => void openTasks()}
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
  );
}

function applyEngineEvent(run: LiveRun, ev: EngineEvent) {
  switch (ev.type) {
    case "status":
      run.status = ev.status === "completed" ? "completed" : ev.status;
      break;
    case "content":
      run.content += ev.text;
      break;
    case "reasoning":
      run.reasoning += ev.text;
      break;
    case "tool_start":
      run.toolCalls.push({
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        status: "running",
        arguments: ev.arguments,
      });
      break;
    case "tool_output": {
      const call = run.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
      if (call) call.output = (call.output ?? "") + ev.output;
      break;
    }
    case "tool_done": {
      const call = run.toolCalls.find((t) => t.toolCallId === ev.toolCallId);
      if (call) {
        call.status = ev.ok ? "success" : "error";
        call.durationMs = ev.durationMs;
        if (ev.error) call.error = ev.error;
      }
      break;
    }
    case "approval_request":
      run.pendingApproval = {
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        description: ev.description,
      };
      break;
    case "error":
      run.error = ev.message;
      break;
    case "done":
      run.status = "completed";
      break;
    default:
      break;
  }
}

function applyCloudSseEvent(run: LiveRun, type: string, data: unknown) {
  const d = (data ?? {}) as Record<string, unknown>;
  switch (type) {
    case "status":
      run.status = String(d.status ?? run.status);
      break;
    case "content":
      run.content += String(d.text ?? "");
      break;
    case "reasoning":
      run.reasoning += String(d.text ?? "");
      break;
    case "tool_start":
      run.toolCalls.push({
        toolCallId: String(d.toolCallId ?? ""),
        toolName: String(d.toolName ?? ""),
        status: "running",
        arguments: (d.arguments as Record<string, unknown>) ?? {},
      });
      break;
    case "tool_output": {
      const call = run.toolCalls.find((t) => t.toolCallId === d.toolCallId);
      if (call) call.output = (call.output ?? "") + String(d.output ?? "");
      break;
    }
    case "tool_done": {
      const call = run.toolCalls.find((t) => t.toolCallId === d.toolCallId);
      if (call) {
        call.status = d.ok ? "success" : "error";
        if (typeof d.durationMs === "number") call.durationMs = d.durationMs;
        if (d.error) call.error = String(d.error);
      }
      break;
    }
    case "error": {
      const inner = (d.error as { message?: string } | undefined)?.message;
      run.error = String(d.message ?? inner ?? "Error");
      break;
    }
    case "done":
      run.status = "completed";
      break;
    default:
      break;
  }
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "completed" ? "ok" : status === "error" ? "danger" : "agent";
  return (
    <span className={`badge ${tone}`}>
      {status !== "completed" && status !== "error" && <span className="spinner" style={{ width: 8, height: 8 }} />}
      {status}
    </span>
  );
}

function MessageView({
  message,
  isNewest,
  showReasoning,
}: {
  message: LocalMessage | CloudMessage;
  isNewest: boolean;
  showReasoning: boolean;
}) {
  if ((message as LocalMessage).hidden) return null;
  const reasoning = (message as LocalMessage).reasoning ?? (message as CloudMessage).reasoning;
  const toolCalls = (message as LocalMessage).toolCalls ?? (message as CloudMessage).toolCalls ?? [];
  const role = message.role;
  return (
    <div className={`msg ${role === "user" ? "user" : "assistant"}`}>
      <div className="msg-meta">
        <span>{role === "user" ? "You" : "Assistant"}</span>
        <span>{shortDate(message.createdAt)}</span>
        {isNewest && role === "assistant" && <span className="badge">latest</span>}
      </div>
      {reasoning && showReasoning && (
        <details className="reasoning">
          <summary>Reasoning</summary>
          {reasoning}
        </details>
      )}
      <div className="msg-body">{message.content}</div>
      {toolCalls.length > 0 && (
        <div className="col" style={{ gap: 4, marginTop: 8 }}>
          {toolCalls.map((call, index) => (
            <ToolCallView key={`${call.toolCallId}-${index}`} call={call} />
          ))}
        </div>
      )}
    </div>
  );
}

function LiveRunView({ run, showReasoning }: { run: LiveRun; showReasoning: boolean }) {
  return (
    <div className="msg assistant" style={{ borderStyle: "dashed", borderColor: "var(--agent)" }}>
      <div className="msg-meta">
        <span>Assistant · live</span>
        <StatusBadge status={run.error ? "error" : run.status} />
        <span className="badge">{run.source}</span>
      </div>
      {run.reasoning && showReasoning && (
        <details className="reasoning" open>
          <summary>Reasoning</summary>
          {run.reasoning}
        </details>
      )}
      <div className="msg-body">
        {run.content || (run.error ? `Error: ${run.error}` : "…")}
      </div>
      {run.toolCalls.length > 0 && (
        <div className="col" style={{ gap: 4, marginTop: 8 }}>
          {run.toolCalls.map((call, index) => (
            <ToolCallView key={`${call.toolCallId}-${index}`} call={call} />
          ))}
        </div>
      )}
      {run.pendingApproval && (
        <div className="banner" style={{ margin: "8px 0 0" }}>
          Waiting for approval: {run.pendingApproval.toolName}
        </div>
      )}
    </div>
  );
}

function ToolCallView({ call }: { call: LocalToolCall }) {
  const tone = call.status === "success" ? "ok" : call.status === "error" ? "danger" : "agent";
  return (
    <details className="tool-call">
      <summary className="tool-call-head" style={{ cursor: "pointer" }}>
        <span className={`badge ${tone}`}>{call.status}</span>
        <span>{call.toolName}</span>
        {call.durationMs !== undefined && <span className="muted">{call.durationMs} ms</span>}
      </summary>
      {call.arguments !== undefined && (
        <pre>{JSON.stringify(call.arguments, null, 2)}</pre>
      )}
      {call.output && <pre>{call.output.slice(0, 4000)}</pre>}
      {call.error && <pre style={{ color: "var(--danger)" }}>{call.error}</pre>}
    </details>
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
          Sign in to your AgentChat server. Model inference, cloud tools, cloud tasks and handoff
          connections require the gateway for your account.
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
        <p className="muted mono" style={{ fontSize: 10, margin: 0 }}>
          Service URL must expose the native API (/api/native/v1) without reverse-proxy basic auth
          over it — see deploy/nginx-chatapi.conf.example.
        </p>
      </div>
    </div>
  );
}

function SettingsDialog({
  settings,
  auth,
  policy,
  onClose,
  onSave,
  onToast,
}: {
  settings: DesktopSettings;
  auth: StoredAuth | null;
  policy: AuthStatus["cachedBootstrap"]["policy"];
  onClose: () => void;
  onSave: (next: DesktopSettings) => Promise<void>;
  onToast: (text: string, tone?: Toast["tone"]) => void;
}) {
  const [draft, setDraft] = useState<DesktopSettings>(settings);
  const [busy, setBusy] = useState(false);
  const [mcpTestId, setMcpTestId] = useState<string | null>(null);
  const [mcpTools, setMcpTools] = useState<Record<string, string[] | string>>({});

  const set = <K extends keyof DesktopSettings>(key: K, value: DesktopSettings[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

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
    <div className="overlay" role="dialog" aria-modal="true" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog wide">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Settings</h2>
          <button className="btn ghost small" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="grid2">
          <label className="label">
            Appearance
            <select className="select" value={draft.theme} onChange={(e) => set("theme", e.target.value)}>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
              <option value="system">System</option>
            </select>
          </label>
          <label className="label">
            Default mode
            <select className="select" value={draft.defaultMode} onChange={(e) => set("defaultMode", e.target.value)}>
              <option value="local">Local</option>
              <option value="mixed">Mixed</option>
              <option value="cloud">Cloud</option>
            </select>
          </label>
          <label className="label">
            Default model
            <input className="input" value={draft.defaultModel} onChange={(e) => set("defaultModel", e.target.value)} placeholder="e.g. cmd:deepseek/…" />
          </label>
          <label className="label">
            Default permission mode
            <select className="select" value={draft.permissionMode} onChange={(e) => set("permissionMode", e.target.value)}>
              <option value="ask">Ask</option>
              <option value="accept_edits">Accept edits</option>
              <option value="plan">Plan</option>
              <option value="full_access">Full access</option>
            </select>
          </label>
          <label className="label">
            Default reasoning effort
            <select className="select" value={draft.reasoningEffort} onChange={(e) => set("reasoningEffort", e.target.value)}>
              {["low", "medium", "high", "max"].map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="label">
            Server URL
            <input className="input" value={draft.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} />
          </label>
          <label className="label">
            Device name
            <input className="input" value={draft.deviceName} onChange={(e) => set("deviceName", e.target.value)} />
          </label>
        </div>

        <div className="row" style={{ gap: 14 }}>
          <label className="row">
            <input type="checkbox" checked={draft.showReasoning} onChange={(e) => set("showReasoning", e.target.checked)} />
            Show reasoning
          </label>
          <label className="row">
            <input type="checkbox" checked={draft.autoTitle} onChange={(e) => set("autoTitle", e.target.checked)} />
            Auto-title chats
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
            <span className="muted">No MCP servers configured. Tools appear as mcp__&lt;id&gt;__&lt;tool&gt; in local runs.</span>
          )}
          {draft.mcpServers.map((server, index) => (
            <div key={server.id} className="card">
              <div className="grid2">
                <label className="label">
                  Id
                  <input className="input" value={server.id} onChange={(e) => setServer(index, { id: e.target.value })} />
                </label>
                <label className="label">
                  Name
                  <input className="input" value={server.name} onChange={(e) => setServer(index, { name: e.target.value })} />
                </label>
                <label className="label">
                  Command
                  <input className="input" value={server.command} onChange={(e) => setServer(index, { command: e.target.value })} />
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
                  <input type="checkbox" checked={server.enabled} onChange={(e) => setServer(index, { enabled: e.target.checked })} />
                  Enabled
                </label>
                <div className="row">
                  <button className="btn small" disabled={mcpTestId === server.id} onClick={() => void testServer(server)}>
                    {mcpTestId === server.id ? "Connecting…" : "Test connection"}
                  </button>
                  <button
                    className="btn small danger"
                    onClick={() =>
                      setDraft((d) => ({ ...d, mcpServers: d.mcpServers.filter((s, i) => i !== index) }))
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
              await onSave(draft);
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
  result,
  onPrompt,
  onTitle,
  onClose,
  onCreate,
  onCancel,
  onResult,
  onDownload,
  onRefresh,
}: {
  tasks: CloudTask[];
  activeChat: LocalChat | null;
  prompt: string;
  title: string;
  result: Record<string, unknown> | null;
  onPrompt: (v: string) => void;
  onTitle: (v: string) => void;
  onClose: () => void;
  onCreate: () => void;
  onCancel: (id: string) => void;
  onResult: (task: CloudTask) => void;
  onDownload: (taskId: string, name: string) => void;
  onRefresh: () => void;
}) {
  const resultArtifacts = (result?.artifacts as Array<{ name: string; size: number }> | undefined) ?? [];
  return (
    <div className="overlay" role="dialog" aria-modal="true" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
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
          <div className="dialog-actions">
            <button className="btn primary" disabled={!activeChat || !prompt.trim()} onClick={onCreate}>
              Queue cloud task
            </button>
          </div>
        </div>

        {tasks.length === 0 ? (
          <span className="muted">No cloud tasks for this device.</span>
        ) : (
          tasks.map((task) => (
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
                {task.errorMessage && <span style={{ color: "var(--danger)" }}>{task.errorMessage}</span>}
              </div>
            </div>
          ))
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
              <div className="code">{String(result.content)}</div>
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
