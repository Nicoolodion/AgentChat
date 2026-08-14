"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bot,
  Brain,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Edit2,
  FileText,
  Folder,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  Server,
  Trash2,
  Wrench,
  X,
  Activity as ActivityIcon,
} from "lucide-react";
import { cn } from "@/lib/ui";
import { AgentFileExplorer } from "@/components/agent/AgentFileExplorer";

// ── Types ─────────────────────────────────────────────────────────────────

type Persona = {
  id: string;
  name: string;
  normalized: string;
  roomId: string | null;
  chatId: string;
  agentSessionId: string;
  personality: string;
  model: string;
  createdAt: string;
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  reasoning?: string;
  createdAt: string;
  toolCalls?: unknown[];
};

type SessionData = {
  persona: Persona;
  chat: {
    id: string;
    title: string;
    messages: ChatMessage[];
    agentSession: { id: string; status: string } | null;
  } | null;
  personality: string;
  sessionStatus: string;
};

type StateResponse = {
  enabled: boolean;
  running: boolean;
  schedulerRunning: boolean;
  serverName: string | null;
  model: string | null;
  botUserId: string | null;
  personas: Persona[];
  taskStats: { total: number; pending: number; running: number; paused: number; failed: number };
};

type ModelInfo = {
  id: string;
  label?: string;
  source?: string;
};

type ToolActivity = {
  id: string;
  name: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  error?: string;
  args?: string;
};

type SidePanel = "personality" | "memory" | "activity" | "files" | null;

// ── Helpers ───────────────────────────────────────────────────────────────

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch { return iso; }
}

async function consumeSse(
  body: ReadableStream<Uint8Array>,
  handler: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      const lines = part.split("\n");
      let eventType = "data";
      let dataStr = "";
      for (const line of lines) {
        if (line.startsWith("event: ")) eventType = line.slice(7).trim();
        else if (line.startsWith("data: ")) dataStr += line.slice(6) + "\n";
      }
      if (!dataStr.trim()) continue;
      try {
        handler(eventType, JSON.parse(dataStr.trim()));
      } catch { /* ignore */ }
    }
  }
}

function summarizeArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return "";
  const parts = entries.slice(0, 2).map(([k, v]) => {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return `${k}=${s.length > 60 ? s.slice(0, 57) + "…" : s}`;
  });
  if (entries.length > 2) parts.push(`+${entries.length - 2}`);
  return parts.join(", ");
}

// ── Main component ────────────────────────────────────────────────────────

export function MatrixAdmin({ matrixEnabled }: { matrixEnabled: boolean }) {
  const [state, setState] = useState<StateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Persona | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/matrix/state", { cache: "no-store" });
      if (!res.ok) {
        setError(res.status === 401 ? "Unauthorized — please log in." : `Error ${res.status}`);
        setLoading(false);
        return;
      }
      const data = (await res.json()) as StateResponse;
      setState(data);
      setError(null);
      if (!selectedId && data.personas.length > 0) {
        setSelectedId(data.personas[0].id);
      }
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
    }
  }, [selectedId]);

  useEffect(() => {
    let active = true;
    const fetchState = async (initial: boolean) => {
      if (!initial && document.hidden) return;
      try {
        const res = await fetch("/api/matrix/state", { cache: "no-store" });
        if (!active) return;
        if (!res.ok) {
          if (initial) {
            setError(res.status === 401 ? "Unauthorized — please log in." : `Error ${res.status}`);
            setLoading(false);
          }
          return;
        }
        const data = (await res.json()) as StateResponse;
        if (!active) return;
        setState(data);
        setError(null);
        if (!selectedId && data.personas.length > 0) {
          setSelectedId(data.personas[0].id);
        }
      } catch (e) {
        if (initial) {
          setError((e as Error).message);
          setLoading(false);
        }
      } finally {
        if (initial && active) setLoading(false);
      }
    };
    void fetchState(true);
    refreshTimer.current = setInterval(() => void fetchState(false), 15_000);
    return () => {
      active = false;
      if (refreshTimer.current) clearInterval(refreshTimer.current);
    };
  }, [selectedId]);

  const selectedPersona = state?.personas.find((p) => p.id === selectedId) ?? null;

  return (
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      {/* Top bar */}
      <header className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-500/10 text-teal-400 ring-1 ring-teal-500/30">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight text-white">Personas</h1>
            <p className="font-mono text-[11px] text-slate-500">
              {state?.serverName ?? (matrixEnabled ? "loading…" : "not configured")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {state && (
            <div className="mr-2 flex items-center gap-2">
              <span className={cn("flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
                state.running ? "bg-teal-500/10 text-teal-300" : "bg-slate-700/40 text-slate-400")}>
                <span className={cn("h-1.5 w-1.5 rounded-full", state.running ? "animate-pulse bg-teal-400" : "bg-slate-500")} />
                {state.running ? "Online" : "Offline"}
              </span>
            </div>
          )}
          <Link href="/chat/new-chat" className="hidden items-center gap-1.5 rounded-lg border border-white/10 bg-slate-800/60 px-3 py-2 text-sm text-slate-300 transition hover:bg-slate-700/60 hover:text-white sm:inline-flex">
            <ArrowLeft className="h-4 w-4" /> Chat
          </Link>
          <button onClick={() => void refresh()} title="Refresh" className="rounded-lg border border-white/10 bg-slate-800/60 p-2 text-slate-300 transition hover:bg-slate-700/60 hover:text-white">
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </header>

      {error && (
        <div className="mx-4 mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-300">{error}</div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Sidebar: Persona list */}
        <aside className="flex w-60 shrink-0 flex-col border-r border-white/10">
          <div className="border-b border-white/10 p-3">
            <button
              onClick={() => setCreating(true)}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-teal-500/15 px-3 py-2 text-sm font-medium text-teal-300 ring-1 ring-teal-500/30 transition hover:bg-teal-500/25"
            >
              <Plus className="h-4 w-4" /> New Persona
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
            ) : !state?.enabled ? (
              <div className="px-4 py-8 text-center">
                <Server className="mx-auto mb-2 h-8 w-8 text-slate-600" />
                <p className="text-xs text-slate-500">Matrix not configured</p>
              </div>
            ) : state.personas.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <Bot className="mx-auto mb-2 h-8 w-8 text-slate-600" />
                <p className="text-xs text-slate-500">No personas yet</p>
              </div>
            ) : (
              state.personas.map((p) => (
                <div
                  key={p.id}
                  className={cn(
                    "group flex items-center gap-2.5 border-l-2 px-3 py-2.5 text-left transition",
                    selectedId === p.id
                      ? "border-teal-400 bg-teal-500/5"
                      : "border-transparent hover:bg-slate-900/60",
                  )}
                  onClick={() => setSelectedId(p.id)}
                  role="button"
                >
                  <div className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-semibold",
                    selectedId === p.id ? "bg-teal-500/20 text-teal-300" : "bg-slate-800 text-slate-400")}>
                    {p.name.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className={cn("truncate text-sm font-medium", selectedId === p.id ? "text-white" : "text-slate-300")}>{p.name}</p>
                    <p className="truncate text-[10px] text-slate-600">{p.model?.split("/").pop() ?? "no model"}</p>
                  </div>
                  <div className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                    <button
                      onClick={(e) => { e.stopPropagation(); setEditing(p); }}
                      className="rounded p-1 text-slate-500 transition hover:bg-slate-800 hover:text-teal-300"
                      title="Edit"
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Main panel: Chat */}
        <main className="flex min-w-0 flex-1 flex-col">
          {selectedPersona ? (
            <PersonaChat personaId={selectedPersona.id} personaName={selectedPersona.name} personaModel={selectedPersona.model} agentSessionId={selectedPersona.agentSessionId} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-slate-600">
              {state?.enabled ? "Select or create a persona to start chatting." : "Configure Matrix to get started."}
            </div>
          )}
        </main>
      </div>

      {/* New persona modal */}
      {creating && (
        <CreatePersonaModal
          onClose={() => setCreating(false)}
          onCreated={(id) => { setCreating(false); setSelectedId(id); void refresh(); }}
        />
      )}
      {/* Edit persona modal */}
      {editing && (
        <EditPersonaModal
          persona={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); void refresh(); }}
        />
      )}
    </div>
  );
}

// ── Persona chat panel ────────────────────────────────────────────────────

function PersonaChat({ personaId, personaName, personaModel, agentSessionId }: { personaId: string; personaName: string; personaModel: string; agentSessionId: string }) {
  const [session, setSession] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streamContent, setStreamContent] = useState("");
  const [streamReasoning, setStreamReasoning] = useState("");
  const [toolActivity, setToolActivity] = useState<ToolActivity[]>([]);
  const [sidePanel, setSidePanel] = useState<SidePanel>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<{ path: string; name: string; mimeType: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let active = true;
    const run = async (initial: boolean) => {
      if (initial) setLoading(true);
      try {
        const res = await fetch(`/api/matrix/personas/${personaId}/session`, {
          cache: "no-store",
          headers: { "X-Requested-With": "ChatInterface" },
        });
        if (!active) return;
        if (res.ok) setSession((await res.json()) as SessionData);
      } catch { /* ignore */ } finally {
        if (active && initial) setLoading(false);
      }
    };
    void run(true);
    pollTimer.current = setInterval(() => { if (active) void run(false); }, 5_000);
    return () => {
      active = false;
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, [personaId]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [session?.chat?.messages, streamContent, toolActivity]);

  const send = async () => {
    if (!input.trim() || sending) return;
    const message = input.trim();
    setInput("");
    setSending(true);
    setError(null);
    setStreamContent("");
    setStreamReasoning("");
    setToolActivity([]);

    try {
      const res = await fetch(`/api/matrix/personas/${personaId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ message }),
      });

      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `Error ${res.status}`);
      }

      await consumeSse(res.body!, (event, data) => {
        switch (event) {
          case "content":
            setStreamContent((prev) => prev + (data.text as string ?? ""));
            break;
          case "reasoning":
            setStreamReasoning((prev) => prev + (data.text as string ?? ""));
            break;
          case "tool_start":
            setToolActivity((prev) => [...prev, { id: data.toolCallId as string, name: data.toolName as string, status: "running", args: summarizeArgs(data.arguments as Record<string, unknown>) }]);
            break;
          case "tool_done":
            setToolActivity((prev) => prev.map((t) => t.id === data.toolCallId ? { ...t, status: data.ok ? "done" : "error", durationMs: data.durationMs as number, error: data.error as string } : t));
            break;
          case "error":
            setError(data.message as string);
            break;
          case "done":
            setStreamContent("");
            setStreamReasoning("");
            setToolActivity([]);
            void load();
            break;
        }
      });
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
      }
    } finally {
      setSending(false);
    }
  };

  const load = async () => {
    try {
      const res = await fetch(`/api/matrix/personas/${personaId}/session`, { cache: "no-store", headers: { "X-Requested-With": "ChatInterface" } });
      if (res.ok) setSession((await res.json()) as SessionData);
    } catch { /* ignore */ }
  };

  const messages = session?.chat?.messages ?? [];
  const isRunning = session?.sessionStatus === "thinking" || session?.sessionStatus === "executing" || sending;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Persona header */}
      <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-teal-500/10 text-sm font-semibold text-teal-300">
            {personaName.charAt(0).toUpperCase()}
          </div>
          <h2 className="font-medium text-white">{personaName}</h2>
          {isRunning && (
            <span className="flex items-center gap-1 text-xs text-teal-300">
              <Loader2 className="h-3 w-3 animate-spin" /> thinking…
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={() => setSidePanel(sidePanel === "files" ? null : "files")} className={cn("rounded-lg p-1.5 transition", sidePanel === "files" ? "bg-slate-700/60 text-teal-300" : "text-slate-400 hover:text-slate-200")} title="Workspace Files">
            <Folder className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "activity" ? null : "activity")} className={cn("rounded-lg p-1.5 transition", sidePanel === "activity" ? "bg-slate-700/60 text-teal-300" : "text-slate-400 hover:text-slate-200")} title="Activity & Thoughts">
            <ActivityIcon className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "memory" ? null : "memory")} className={cn("rounded-lg p-1.5 transition", sidePanel === "memory" ? "bg-slate-700/60 text-teal-300" : "text-slate-400 hover:text-slate-200")} title="Persona Memory & Storage">
            <BrainCircuit className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "personality" ? null : "personality")} className={cn("rounded-lg p-1.5 transition", sidePanel === "personality" ? "bg-slate-700/60 text-teal-300" : "text-slate-400 hover:text-slate-200")} title="Personality">
            <Brain className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Messages + activity */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-slate-600" /></div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4">
            {messages.length === 0 && !streamContent && !sending && (
              <div className="py-12 text-center text-sm text-slate-600">
                No messages yet. The persona is introducing itself…
                <Loader2 className="ml-2 inline h-4 w-4 animate-spin" />
              </div>
            )}
            {messages.map((m) => (
              <MessageBubble key={m.id} role={m.role} content={m.content} reasoning={m.reasoning} createdAt={m.createdAt} personaName={personaName} />
            ))}
            {/* Tool activity */}
            {toolActivity.length > 0 && (
              <div className="space-y-1.5 rounded-xl border border-white/5 bg-slate-900/40 p-3">
                <p className="flex items-center gap-1.5 text-xs font-medium text-slate-400">
                  <Wrench className="h-3 w-3" /> Tool Activity
                </p>
                {toolActivity.map((t) => (
                  <div key={t.id} className="flex items-center gap-2 text-xs">
                    {t.status === "running" ? (
                      <Loader2 className="h-3 w-3 animate-spin text-teal-400" />
                    ) : t.status === "error" ? (
                      <X className="h-3 w-3 text-red-400" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-teal-400/60" />
                    )}
                    <span className="font-mono text-slate-300">{t.name}</span>
                    {t.args && <span className="truncate text-slate-600">({t.args})</span>}
                    {t.durationMs != null && <span className="text-slate-600">({Math.round(t.durationMs)}ms)</span>}
                    {t.error && <span className="text-red-400">— {t.error}</span>}
                  </div>
                ))}
              </div>
            )}
            {/* Streaming reasoning (collapsible, only during run) */}
            {streamReasoning && (
              <details className="rounded-xl border border-white/5 bg-slate-900/40 p-3" open>
                <summary className="cursor-pointer text-xs font-medium text-slate-500">thinking…</summary>
                <pre className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-slate-400">{streamReasoning}</pre>
              </details>
            )}
            {/* Streaming content */}
            {streamContent && (
              <MessageBubble role="assistant" content={streamContent} personaName={personaName} streaming />
            )}
            {sending && !streamContent && !streamReasoning && toolActivity.length === 0 && (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" /> {personaName} is thinking…
              </div>
            )}
            {error && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</div>
            )}
          </div>
        )}
      </div>

      {/* Input */}
      <div className="shrink-0 border-t border-white/10 p-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={`Message ${personaName}…`}
            rows={1}
            className="max-h-32 flex-1 resize-none rounded-xl border border-white/10 bg-slate-900/60 px-4 py-2.5 text-sm text-white outline-none focus:border-teal-500/50"
            style={{ minHeight: "42px" }}
            disabled={sending}
          />
          <button
            onClick={send}
            disabled={!input.trim() || sending}
            className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-xl bg-teal-500 text-slate-950 transition hover:bg-teal-400 disabled:opacity-40"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Side panels */}
      {sidePanel === "personality" && session && (
        <PersonalityPanel personaId={personaId} personaModel={personaModel} initialContent={session.personality} onClose={() => setSidePanel(null)} />
      )}
      {sidePanel === "files" && (
        <FilesPanel agentSessionId={agentSessionId} onClose={() => setSidePanel(null)} onPreview={setPreviewFile} />
      )}
      {sidePanel === "memory" && (
        <MemoryPanel personaId={personaId} onClose={() => setSidePanel(null)} />
      )}
      {sidePanel === "activity" && (
        <ActivityPanel personaId={personaId} onClose={() => setSidePanel(null)} />
      )}

      {/* File preview overlay */}
      {previewFile && (
        <FilePreviewModal file={previewFile} agentSessionId={agentSessionId} onClose={() => setPreviewFile(null)} />
      )}
    </div>
  );
}

// ── File preview overlay ──────────────────────────────────────────────────

function FilePreviewModal({ file, agentSessionId, onClose }: {
  file: { path: string; name: string; mimeType: string };
  agentSessionId: string;
  onClose: () => void;
}) {
  const url = `/api/agent/sessions/${agentSessionId}/files/download?path=${encodeURIComponent(file.path)}&mimeType=${encodeURIComponent(file.mimeType)}`;
  const isImage = file.mimeType.startsWith("image/");
  const isText = file.mimeType.startsWith("text/") || file.mimeType === "application/json";
  const [textContent, setTextContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(isText);

  useEffect(() => {
    if (!isText) return;
    let active = true;
    const run = async () => {
      try {
        const res = await fetch(url);
        if (!active) return;
        if (res.ok) setTextContent(await res.text());
      } catch { /* ignore */ } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => { active = false; };
  }, [url, isText]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-slate-900" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-white/10 p-3">
          <span className="truncate font-mono text-xs text-slate-400">{file.path}</span>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={url} alt={file.name} className="mx-auto max-h-[70vh] rounded-lg" />
          ) : isText ? (
            loading ? (
              <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
            ) : (
              <pre className="whitespace-pre-wrap text-xs leading-relaxed text-slate-300">{textContent}</pre>
            )
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-slate-500">
              <FileText className="h-8 w-8" />
              <p className="text-sm">{file.mimeType}</p>
              <a href={url} download={file.name} className="mt-2 rounded-lg bg-teal-500/15 px-3 py-1.5 text-xs text-teal-300 ring-1 ring-teal-500/30 hover:bg-teal-500/25">Download</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function MessageBubble({ role, content, reasoning, createdAt, personaName, streaming }: {
  role: string;
  content: string;
  reasoning?: string;
  createdAt?: string;
  personaName: string;
  streaming?: boolean;
}) {
  const isUser = role === "user";
  const reasoningText = reasoning?.trim();

  return (
    <div className={cn("flex flex-col gap-1", isUser ? "items-end" : "items-start")}>
      <div className={cn("flex items-center gap-2 text-xs text-slate-500", isUser ? "flex-row-reverse" : "")}>
        <span className="font-medium">{isUser ? "You" : personaName}</span>
        {createdAt && <span className="text-slate-600">{fmtTime(createdAt)}</span>}
        {streaming && <Loader2 className="h-3 w-3 animate-spin text-teal-400" />}
      </div>
      <div className={cn(
        "max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
        isUser ? "bg-teal-500/15 text-slate-100" : "bg-slate-800/60 text-slate-200",
      )}>
        <p className="whitespace-pre-wrap break-words">{content}</p>
      </div>
      {reasoningText && (
        <details className="max-w-[85%]">
          <summary className="cursor-pointer text-[11px] text-slate-500 hover:text-slate-300">show reasoning</summary>
          <pre className="mt-1 whitespace-pre-wrap rounded-lg border border-white/5 bg-slate-950/50 p-3 text-[11px] leading-relaxed text-slate-400">{reasoningText}</pre>
        </details>
      )}
    </div>
  );
}

// ── Create persona modal ───────────────────────────────────────────────────

function CreatePersonaModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [personality, setPersonality] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [defaultModel, setDefaultModel] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const res = await fetch("/api/models", { cache: "no-store" });
        if (!active) return;
        if (res.ok) {
          const data = await res.json();
          const list = (data.models ?? []) as ModelInfo[];
          const dm = data.defaultModel as string;
          if (active) {
            setModels(list);
            setDefaultModel(dm);
            setSelectedModel(dm);
          }
        }
      } catch { /* ignore */ }
    };
    void run();
    return () => { active = false; };
  }, []);

  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/matrix/personas", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ name: name.trim(), personality: personality.trim(), model: selectedModel || defaultModel }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `Error ${res.status}`);
      }
      const data = await res.json();
      onCreated(data.persona.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-slate-900" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-white/10 p-4">
          <h2 className="font-semibold text-white">Create a new Persona</h2>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-4 p-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Emilia"
              autoFocus
              className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>
          <ModelPicker models={models} selectedModel={selectedModel} defaultModel={defaultModel} onSelect={setSelectedModel} open={modelOpen} onToggle={() => setModelOpen(!modelOpen)} />
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Base personality (optional)</label>
            <textarea
              value={personality}
              onChange={(e) => setPersonality(e.target.value)}
              rows={6}
              placeholder="Describe the persona's character, tone, expertise, quirks…"
              className="w-full resize-y rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
            />
            <p className="mt-1 text-[11px] text-slate-600">You can edit this later. If left empty, a sensible default is used.</p>
          </div>
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-white/10 p-4">
          <button onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-400 hover:text-slate-200">Cancel</button>
          <button
            onClick={submit}
            disabled={busy || !name.trim()}
            className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-teal-400 disabled:opacity-40"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create & Introduce"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Edit persona modal ───────────────────────────────────────────────────

function EditPersonaModal({ persona, onClose, onSaved }: { persona: Persona; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(persona.name);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState(persona.model);
  const [modelOpen, setModelOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const run = async () => {
      try {
        const res = await fetch("/api/models", { cache: "no-store" });
        if (!active) return;
        if (res.ok) {
          const data = await res.json();
          if (active) setModels((data.models ?? []) as ModelInfo[]);
        }
      } catch { /* ignore */ }
    };
    void run();
    return () => { active = false; };
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/matrix/personas/${persona.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ name: name.trim(), model: selectedModel }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `Error ${res.status}`);
      }
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const del = async () => {
    if (!confirm(`Delete persona "${persona.name}"? This cannot be undone.`)) return;
    setBusy(true);
    try {
      await fetch(`/api/matrix/personas/${persona.id}`, {
        method: "DELETE",
        headers: { "X-Requested-With": "ChatInterface" },
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-slate-900" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-white/10 p-4">
          <h2 className="font-semibold text-white">Edit Persona</h2>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-4 p-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
            />
          </div>
          <ModelPicker models={models} selectedModel={selectedModel} defaultModel={selectedModel} onSelect={setSelectedModel} open={modelOpen} onToggle={() => setModelOpen(!modelOpen)} />
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
        <div className="flex items-center justify-between border-t border-white/10 p-4">
          <button onClick={del} disabled={busy} className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400 transition hover:bg-red-500/20 disabled:opacity-40">
            <Trash2 className="h-4 w-4" /> Delete
          </button>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-400 hover:text-slate-200">Cancel</button>
            <button onClick={save} disabled={busy} className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-teal-400 disabled:opacity-40">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Model picker (shared) ─────────────────────────────────────────────────

function ModelPicker({ models, selectedModel, defaultModel, onSelect, open, onToggle }: {
  models: ModelInfo[];
  selectedModel: string;
  defaultModel: string;
  onSelect: (m: string) => void;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-slate-400">Model</label>
      <div className="relative">
        <button
          onClick={onToggle}
          className="flex w-full items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
        >
          <span className="truncate">{selectedModel || defaultModel || "Select model…"}</span>
          <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition", open && "rotate-180")} />
        </button>
        {open && (
          <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-white/10 bg-slate-900 shadow-xl">
            {models.length === 0 ? (
              <div className="px-3 py-2 text-xs text-slate-500">Loading models…</div>
            ) : (
              models.map((m) => (
                <button
                  key={m.id}
                  onClick={() => { onSelect(m.id); onToggle(); }}
                  className={cn("flex w-full items-center justify-between px-3 py-2 text-left text-sm transition hover:bg-slate-800", selectedModel === m.id ? "text-teal-300" : "text-slate-300")}
                >
                  <span className="truncate">{m.id}</span>
                  {selectedModel === m.id && <ChevronRight className="h-3 w-3 shrink-0" />}
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Files panel (reuses AgentFileExplorer from the main app) ─────────────

function FilesPanel({ agentSessionId, onClose, onPreview }: {
  agentSessionId: string;
  onClose: () => void;
  onPreview: (file: { path: string; name: string; mimeType: string }) => void;
}) {
  return (
    <div className="absolute inset-y-0 right-0 z-40 flex w-[460px] max-w-[70vw] flex-col border-l border-white/10 bg-slate-950/95">
      <div className="flex items-center justify-between border-b border-white/10 p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Folder className="h-4 w-4 text-teal-400" /> Workspace Files
        </h3>
        <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <AgentFileExplorer sessionId={agentSessionId} onPreview={onPreview} />
      </div>
      <p className="border-t border-white/5 px-3 py-2 text-[10px] text-slate-600">
        The sandbox workspace — files the persona creates during runs.
      </p>
    </div>
  );
}

// ── Personality panel (wider) ───────────────────────────────────────────────

function PersonalityPanel({ personaId, personaModel, initialContent, onClose }: {
  personaId: string;
  personaModel: string;
  initialContent: string;
  onClose: () => void;
}) {
  const [content, setContent] = useState(initialContent);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await fetch(`/api/matrix/personas/${personaId}/personality`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ content }),
      });
      setDirty(false);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-white/10 bg-slate-950/95">
      <div className="flex items-center justify-between border-b border-white/10 p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Brain className="h-4 w-4 text-teal-400" /> Personality
        </h3>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] text-slate-600">model: {personaModel}</span>
          <button onClick={save} disabled={saving || !dirty} className="inline-flex items-center gap-1.5 rounded-lg bg-teal-500/15 px-3 py-1.5 text-xs font-medium text-teal-300 ring-1 ring-teal-500/30 transition hover:bg-teal-500/25 disabled:opacity-40">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} {saved ? "Saved!" : "Save"}
          </button>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      <textarea
        value={content}
        onChange={(e) => { setContent(e.target.value); setDirty(true); }}
        className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-relaxed text-slate-200 outline-none"
        placeholder="Write the persona's personality as markdown…"
      />
    </div>
  );
}

// ── Activity panel (thoughts, tool usage history, tasks) ──────────────────

function ActivityPanel({ personaId, onClose }: { personaId: string; onClose: () => void }) {
  const [tab, setTab] = useState<"logs" | "tasks">("logs");
  const [logs, setLogs] = useState<string>("");
  const [tasks, setTasks] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const run = async () => {
      setLoading(true);
      try {
        if (tab === "logs") {
          const res = await fetch("/api/matrix/logs?limit=200", { cache: "no-store" });
          if (!active) return;
          if (res.ok) {
            const data = await res.json();
            setLogs(data.content ?? "");
          }
        } else {
          const res = await fetch("/api/matrix/state", { cache: "no-store" });
          if (!active) return;
          if (res.ok) {
            const data = await res.json();
            setTasks(data.tasks ?? []);
          }
        }
      } catch { /* ignore */ } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => { active = false; };
  }, [tab, personaId]);

  const logLines = logs.split("\n").filter(Boolean).slice(-100);

  return (
    <div className="absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-white/10 bg-slate-950/95">
      <div className="flex items-center justify-between border-b border-white/10 p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <ActivityIcon className="h-4 w-4 text-teal-400" /> Activity & Thoughts
        </h3>
        <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex gap-1 border-b border-white/10 p-2">
        <button onClick={() => setTab("logs")} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", tab === "logs" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>
          Logs & Thoughts
        </button>
        <button onClick={() => setTab("tasks")} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", tab === "tasks" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>
          Scheduled Tasks
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
        ) : tab === "logs" ? (
          <div className="space-y-0.5">
            {logLines.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-600">No activity logged yet.</p>
            ) : (
              logLines.map((line, i) => (
                <div key={i} className="font-mono text-[11px] leading-relaxed text-slate-400">
                  <span className="text-slate-600">{line.slice(0, 25)}</span>
                  <span className="text-slate-300">{line.slice(25)}</span>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {Array.isArray(tasks) && tasks.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-600">No scheduled tasks.</p>
            ) : (
              Array.isArray(tasks) && tasks.map((t, i) => {
                const task = t as { id?: string; name?: string; status?: string; schedule?: string; lastRunAt?: string };
                return (
                  <div key={task.id ?? i} className="rounded-lg border border-white/5 bg-slate-900/40 p-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-slate-200">{task.name ?? "unnamed"}</span>
                      <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium",
                        task.status === "pending" ? "bg-amber-500/10 text-amber-300" :
                        task.status === "running" ? "bg-teal-500/10 text-teal-300" :
                        "bg-slate-700/40 text-slate-400")}>
                        {task.status ?? "unknown"}
                      </span>
                    </div>
                    {task.schedule && <p className="mt-0.5 text-[10px] text-slate-600">schedule: {task.schedule}</p>}
                    {task.lastRunAt && <p className="text-[10px] text-slate-600">last run: {fmtTime(task.lastRunAt)}</p>}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Memory panel (reuse AgentFileExplorer for workspace, custom for persona memory) ─

type FileEntry = { name: string; path: string; type: "file" | "directory"; size: number };

function MemoryPanel({ personaId, onClose }: { personaId: string; onClose: () => void }) {
  type View = "memories" | "temp" | "permanent";
  const [view, setView] = useState<View>("memories");
  const [currentPath, setCurrentPath] = useState(".");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [fileContent, setFileContent] = useState<{ path: string; content: string } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  const queryParams = (path: string, action: "list" | "read" = "list") => {
    if (view === "memories") return `type=memories&path=${encodeURIComponent(path)}&action=${action}`;
    const storage = view === "temp" ? "temporary" : "permanent";
    return `type=storage&storage=${storage}&path=${encodeURIComponent(path)}&action=${action}`;
  };

  useEffect(() => {
    let active = true;
    const run = async () => {
      setLoading(true);
      setFileContent(null);
      try {
        const res = await fetch(`/api/matrix/personas/${personaId}/memory?${queryParams(".")}`, {
          cache: "no-store",
        });
        if (!active) return;
        if (res.ok) {
          const data = await res.json();
          if (data.result?.entries) setEntries(data.result.entries);
          else setEntries([]);
        }
      } catch { /* ignore */ } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personaId, view, currentPath]);

  const readFile = async (path: string) => {
    setLoadingFile(true);
    setFileContent(null);
    try {
      const res = await fetch(`/api/matrix/personas/${personaId}/memory?${queryParams(path, "read")}`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        if (data.result?.content) setFileContent({ path, content: data.result.content });
      }
    } finally {
      setLoadingFile(false);
    }
  };

  const navigateUp = () => {
    if (currentPath === ".") return;
    const parts = currentPath.split("/");
    parts.pop();
    setCurrentPath(parts.join("/") || ".");
  };

  const breadcrumbs = currentPath === "." ? [] : currentPath.split("/");
  const rootLabel = view === "memories" ? "memories/" : view === "temp" ? "storage/temporary/" : "storage/permanent/";

  return (
    <div className="absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-white/10 bg-slate-950/95">
      <div className="flex items-center justify-between border-b border-white/10 p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Folder className="h-4 w-4 text-teal-400" /> Memory & Storage
        </h3>
        <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex gap-1 border-b border-white/10 p-2">
        <button onClick={() => { setView("memories"); setCurrentPath("."); }} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", view === "memories" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>
          Memories
        </button>
        <button onClick={() => { setView("temp"); setCurrentPath("."); }} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", view === "temp" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>
          Storage (Temp)
          <span className="ml-1 text-[10px] text-slate-600">14d</span>
        </button>
        <button onClick={() => { setView("permanent"); setCurrentPath("."); }} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", view === "permanent" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>
          Storage (Perm)
        </button>
      </div>

      {/* Breadcrumb */}
      <div className="flex items-center gap-1 border-b border-white/5 px-3 py-2 text-xs">
        <button onClick={() => setCurrentPath(".")} className="text-slate-500 hover:text-teal-300">{rootLabel}</button>
        {breadcrumbs.map((part, i) => (
          <span key={i} className="flex items-center gap-1">
            <ChevronRight className="h-3 w-3 text-slate-600" />
            <button
              onClick={() => setCurrentPath(breadcrumbs.slice(0, i + 1).join("/"))}
              className="text-slate-500 hover:text-teal-300"
            >{part}</button>
          </span>
        ))}
        {currentPath !== "." && (
          <button onClick={navigateUp} className="ml-auto text-slate-500 hover:text-slate-300">↑ up</button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
        ) : fileContent ? (
          <div className="p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono text-xs text-slate-400">{fileContent.path}</span>
              <button onClick={() => setFileContent(null)} className="text-xs text-slate-500 hover:text-teal-300">← back</button>
            </div>
            <pre className="overflow-x-auto rounded-lg bg-slate-950/60 p-3 text-xs leading-relaxed text-slate-300">{fileContent.content}</pre>
          </div>
        ) : loadingFile ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
        ) : entries.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-600">(empty)</div>
        ) : (
          <div className="py-1">
            {entries.map((entry) => (
              <button
                key={entry.path}
                onClick={() => entry.type === "directory" ? setCurrentPath(entry.path) : readFile(entry.path)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-slate-900/60"
              >
                {entry.type === "directory" ? (
                  <Folder className="h-4 w-4 shrink-0 text-teal-400/70" />
                ) : (
                  <FileText className="h-4 w-4 shrink-0 text-slate-500" />
                )}
                <span className="min-w-0 flex-1 truncate text-sm text-slate-300">{entry.name}</span>
                {entry.type === "file" && <span className="font-mono text-[10px] text-slate-600">{entry.size > 1024 ? `${Math.round(entry.size / 1024)}KB` : `${entry.size}B`}</span>}
                {entry.type === "directory" && <ChevronRight className="h-3 w-3 text-slate-600" />}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
