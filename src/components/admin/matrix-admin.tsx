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
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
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
    <div className="flex h-screen flex-col bg-background text-foreground">
      {/* Top bar */}
      <header className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center border border-accent/40 bg-accent-dim/20 text-accent">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <h1 className="font-display text-sm font-semibold tracking-tight text-white">Personas</h1>
            <p className="font-mono text-[10px] text-slate-500">
              {state?.serverName ?? (matrixEnabled ? "loading…" : "not configured")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {state && (
            <div className="mr-2 flex items-center gap-2">
              <span className={cn("flex items-center gap-1.5 border px-2 py-0.5 font-mono text-[10px]",
                state.running ? "border-ok/40 bg-ok/10 text-ok" : "border-line bg-surface-soft text-slate-500")}>
                <span className={cn("h-1 w-1", state.running ? "animate-pulse bg-ok" : "bg-slate-500")} />
                {state.running ? "Online" : "Offline"}
              </span>
            </div>
          )}
          <Link href="/chat/new-chat" className="hidden items-center gap-1.5 border border-line bg-surface px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-line-strong hover:text-white sm:inline-flex">
            <ArrowLeft className="h-3.5 w-3.5" /> Chat
          </Link>
          <button onClick={() => void refresh()} title="Refresh" className="border border-line bg-surface p-1.5 text-slate-400 transition hover:border-line-strong hover:text-white">
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {error && (
        <div className="mx-4 mt-3 border border-danger/40 bg-danger/10 px-4 py-2 font-mono text-xs text-danger">{error}</div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Sidebar: Persona list */}
        <aside className="flex w-60 shrink-0 flex-col border-r border-line">
          <div className="border-b border-line p-3">
            <button
              onClick={() => setCreating(true)}
              className="flex w-full items-center justify-center gap-1.5 border border-accent/40 bg-accent-dim/20 px-3 py-1.5 font-mono text-[11px] font-medium text-accent transition hover:bg-accent-dim/35"
            >
              <Plus className="h-3.5 w-3.5" /> New Persona
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
            ) : !state?.enabled ? (
              <div className="px-4 py-8 text-center">
                <Server className="mx-auto mb-2 h-8 w-8 text-slate-600" />
                <p className="font-mono text-[11px] text-slate-500">Matrix not configured</p>
              </div>
            ) : state.personas.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <Bot className="mx-auto mb-2 h-8 w-8 text-slate-600" />
                <p className="font-mono text-[11px] text-slate-500">No personas yet</p>
              </div>
            ) : (
              state.personas.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={cn(
                    "group flex w-full items-center gap-2.5 border-l-2 px-3 py-2 text-left transition focus-visible:relative focus-visible:z-10",
                    selectedId === p.id
                      ? "border-accent bg-accent-dim/15"
                      : "border-transparent hover:bg-surface-soft",
                  )}
                  onClick={() => setSelectedId(p.id)}
                  aria-pressed={selectedId === p.id}
                >
                  <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-sm font-mono text-sm font-semibold",
                    selectedId === p.id ? "border border-accent/40 bg-accent-dim/25 text-accent" : "border border-line bg-surface text-slate-400")}>
                    {p.name.charAt(0).toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate text-sm font-medium", selectedId === p.id ? "text-white" : "text-slate-300")}>{p.name}</span>
                    <span className="block truncate font-mono text-[10px] text-slate-600">{p.model?.split("/").pop() ?? "no model"}</span>
                  </span>
                  <span className="flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setEditing(p); }}
                      className="rounded-sm p-1 text-slate-500 transition hover:bg-surface-raised hover:text-accent"
                      title="Edit"
                      aria-label={`Edit ${p.name}`}
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Main panel: Chat */}
        <main className="flex min-w-0 flex-1 flex-col">
          {selectedPersona ? (
            <PersonaChat personaId={selectedPersona.id} personaName={selectedPersona.name} personaModel={selectedPersona.model} agentSessionId={selectedPersona.agentSessionId} />
          ) : (
            <div className="flex flex-1 items-center justify-center font-mono text-xs text-slate-600">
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
      <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-sm border border-accent/40 bg-accent-dim/20 font-mono text-xs font-semibold text-accent">
            {personaName.charAt(0).toUpperCase()}
          </div>
          <h2 className="text-sm font-medium text-white">{personaName}</h2>
          {isRunning && (
            <span className="flex items-center gap-1 font-mono text-[11px] text-accent">
              <Loader2 className="h-3 w-3 animate-spin" /> thinking…
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={() => setSidePanel(sidePanel === "files" ? null : "files")} className={cn("rounded-sm p-1.5 transition", sidePanel === "files" ? "bg-surface-raised text-accent" : "text-slate-500 hover:text-slate-200")} title="Workspace Files">
            <Folder className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "activity" ? null : "activity")} className={cn("rounded-sm p-1.5 transition", sidePanel === "activity" ? "bg-surface-raised text-accent" : "text-slate-500 hover:text-slate-200")} title="Activity & Thoughts">
            <ActivityIcon className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "memory" ? null : "memory")} className={cn("rounded-sm p-1.5 transition", sidePanel === "memory" ? "bg-surface-raised text-accent" : "text-slate-500 hover:text-slate-200")} title="Persona Memory & Storage">
            <BrainCircuit className="h-4 w-4" />
          </button>
          <button onClick={() => setSidePanel(sidePanel === "personality" ? null : "personality")} className={cn("rounded-sm p-1.5 transition", sidePanel === "personality" ? "bg-surface-raised text-accent" : "text-slate-500 hover:text-slate-200")} title="Personality">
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
              <div className="py-12 text-center font-mono text-xs text-slate-600">
                No messages yet. The persona is introducing itself…
                <Loader2 className="ml-2 inline h-4 w-4 animate-spin" />
              </div>
            )}
            {messages.map((m) => (
              <MessageBubble key={m.id} role={m.role} content={m.content} reasoning={m.reasoning} createdAt={m.createdAt} personaName={personaName} />
            ))}
            {/* Tool activity */}
            {toolActivity.length > 0 && (
              <div className="space-y-1.5 border border-line bg-surface-soft/40 p-3">
                <p className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-slate-500">
                  <Wrench className="h-3 w-3" /> Tool Activity
                </p>
                {toolActivity.map((t) => (
                  <div key={t.id} className="flex items-center gap-2 font-mono text-[11px]">
                    {t.status === "running" ? (
                      <Loader2 className="h-3 w-3 animate-spin text-accent" />
                    ) : t.status === "error" ? (
                      <X className="h-3 w-3 text-danger" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-accent/60" />
                    )}
                    <span className="font-mono text-slate-300">{t.name}</span>
                    {t.args && <span className="truncate text-slate-600">({t.args})</span>}
                    {t.durationMs != null && <span className="text-slate-600">({Math.round(t.durationMs)}ms)</span>}
                    {t.error && <span className="text-danger">— {t.error}</span>}
                  </div>
                ))}
              </div>
            )}
            {/* Streaming reasoning (collapsible, only during run) */}
            {streamReasoning && (
              <details className="border border-line bg-surface-soft/40 p-3" open>
                <summary className="cursor-pointer font-mono text-[11px] font-medium text-slate-500">thinking…</summary>
                <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-slate-500">{streamReasoning}</pre>
              </details>
            )}
            {/* Streaming content */}
            {streamContent && (
              <MessageBubble role="assistant" content={streamContent} personaName={personaName} streaming />
            )}
            {sending && !streamContent && !streamReasoning && toolActivity.length === 0 && (
              <div className="flex items-center gap-2 font-mono text-xs text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" /> {personaName} is thinking…
              </div>
            )}
            {error && (
              <div className="border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">{error}</div>
            )}
          </div>
        )}
      </div>

      {/* Input */}
      <div className="shrink-0 border-t border-line p-3">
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
            className="max-h-32 flex-1 resize-none border border-line bg-surface px-3 py-2 text-sm text-white outline-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1 sm:text-base"
            style={{ minHeight: "42px" }}
            disabled={sending}
          />
          <button
            onClick={send}
            disabled={!input.trim() || sending}
            className="flex h-[42px] w-[42px] shrink-0 items-center justify-center border border-accent bg-accent text-[#04121a] transition hover:bg-accent/90 disabled:opacity-40"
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
  const url = `/api/agent/sessions/${agentSessionId}/files/download?path=${encodeURIComponent(file.path)}&preview=1`;
  const downloadUrl = `/api/agent/sessions/${agentSessionId}/files/download?path=${encodeURIComponent(file.path)}`;

  const mime = file.mimeType.toLowerCase();
  // SVG is markup: render it as text, never as an <img>/inline document.
  const isImage = mime.startsWith("image/") && mime !== "image/svg+xml";
  const isPdf = mime === "application/pdf";
  const isMarkdown = mime === "text/markdown" || mime.endsWith("/x-markdown") || /\.mdx?$/i.test(file.name);
  const isText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.includes("javascript") ||
    mime.includes("xml") ||
    mime.includes("x-python") ||
    mime.includes("typescript") ||
    /\.(md|mdx|json|js|mjs|cjs|ts|tsx|jsx|py|css|scss|sh|yaml|yml|toml|ini|env|sql|xml|svg)$/i.test(file.name);
  const isAudio = mime.startsWith("audio/");
  const isVideo = mime.startsWith("video/");

  const [textContent, setTextContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(isText || isMarkdown);

  useEffect(() => {
    if (!(isText || isMarkdown)) return;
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
  }, [url, isText, isMarkdown]);

  return (
    <div className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="animate-drawer-in flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden border border-line-strong bg-surface" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-line p-3">
          <span className="truncate font-mono text-xs text-slate-400">{file.path}</span>
          <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-4">
          {isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={url} alt={file.name} className="mx-auto max-h-[70vh] rounded-lg" />
          ) : isPdf ? (
            <iframe src={url} className="h-[70vh] w-full border border-line bg-white" title={file.name} />
          ) : isText || isMarkdown ? (
            loading ? (
              <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
            ) : isMarkdown ? (
              <div className="text-sm leading-relaxed text-slate-200">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={[[rehypeKatex, { throwOnError: false, errorColor: "#fb7185" }]]}
                  components={{
                    h1: ({ children }) => <h1 className="mb-2 mt-1 font-display text-base font-semibold text-white">{children}</h1>,
                    h2: ({ children }) => <h2 className="mb-2 mt-1 font-display text-sm font-semibold text-white">{children}</h2>,
                    h3: ({ children }) => <h3 className="mb-1 mt-1 font-display text-sm font-semibold text-white">{children}</h3>,
                    p: ({ children }) => <p className="mb-1.5 leading-relaxed">{children}</p>,
                    ul: ({ children }) => <ul className="mb-1.5 ml-4 list-disc">{children}</ul>,
                    ol: ({ children }) => <ol className="mb-1.5 ml-4 list-decimal">{children}</ol>,
                    li: ({ children }) => <li className="mb-0.5 leading-relaxed">{children}</li>,
                    a: ({ href, children }) => (
                      <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:text-accent/80">
                        {children}
                      </a>
                    ),
                    blockquote: ({ children }) => (
                      <blockquote className="mb-1.5 border-l-2 border-accent/40 pl-2 italic text-slate-400">{children}</blockquote>
                    ),
                    hr: () => <hr className="my-2 border-line" />,
                    table: ({ children }) => (
                      <div className="my-2 overflow-x-auto">
                        <table className="min-w-full border-collapse border border-line text-sm text-slate-100">{children}</table>
                      </div>
                    ),
                    th: ({ children }) => <th className="border border-line bg-surface px-2 py-1 font-semibold">{children}</th>,
                    td: ({ children }) => <td className="border border-line px-2 py-1">{children}</td>,
                    pre: ({ children }) => (
                      <pre className="my-1.5 overflow-x-auto border border-line bg-background p-2 font-mono text-[11px] leading-relaxed text-slate-300">
                        {children}
                      </pre>
                    ),
                    code: ({ className, children }) => {
                      const isBlock = className?.includes("language-");
                      if (isBlock) return <>{children}</>;
                      return (
                        <code className="bg-surface-raised px-1 py-0.5 font-mono text-[11px] text-accent">{children}</code>
                      );
                    },
                  }}
                >
                  {textContent ?? ""}
                </ReactMarkdown>
              </div>
            ) : (
              <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-slate-300">{textContent}</pre>
            )
          ) : isAudio ? (
            <div className="flex min-h-[240px] items-center justify-center">
              <audio src={url} controls className="w-full max-w-md" />
            </div>
          ) : isVideo ? (
            <div className="flex min-h-[240px] items-center justify-center">
              <video src={url} controls className="max-h-[70vh] max-w-full" />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-slate-500">
              <FileText className="h-8 w-8" />
              <p className="text-sm">{file.mimeType}</p>
              <a href={downloadUrl} download={file.name} className="mt-2 border border-accent/50 bg-accent-dim/25 px-3 py-1.5 font-mono text-xs text-accent transition hover:bg-accent-dim/40">Download</a>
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
      <div className={cn("flex items-center gap-2 font-mono text-[11px] text-slate-500", isUser ? "flex-row-reverse" : "")}>
        <span className="font-medium">{isUser ? "You" : personaName}</span>
        {createdAt && <span className="text-slate-600">{fmtTime(createdAt)}</span>}
        {streaming && <Loader2 className="h-3 w-3 animate-spin text-accent" />}
      </div>
      <div className={cn(
        "max-w-[85%] px-3.5 py-2 text-sm leading-relaxed",
        isUser ? "border border-accent/30 bg-accent-dim/25 text-slate-100" : "border border-line bg-surface text-slate-200",
      )}>
        <p className="whitespace-pre-wrap break-words">{content}</p>
      </div>
      {reasoningText && (
        <details className="max-w-[85%]">
          <summary className="cursor-pointer font-mono text-[10px] text-slate-500 hover:text-slate-300">show reasoning</summary>
          <pre className="mt-1 whitespace-pre-wrap border border-line bg-background p-3 font-mono text-[11px] leading-relaxed text-slate-500">{reasoningText}</pre>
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
    <div className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="animate-drawer-in w-full max-w-lg overflow-hidden border border-line-strong bg-surface" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-line p-4">
          <h2 className="font-display text-sm font-semibold text-white">Create a new Persona</h2>
          <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-4 p-4">
          <div>
            <label className="mb-1 block font-mono text-[11px] font-medium text-slate-500">Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Assistant"
              autoFocus
              className="w-full border border-line bg-background px-3 py-2 text-sm text-white outline-none transition focus:border-accent/60"
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
          </div>
          <ModelPicker models={models} selectedModel={selectedModel} defaultModel={defaultModel} onSelect={setSelectedModel} open={modelOpen} onToggle={() => setModelOpen(!modelOpen)} />
          <div>
            <label className="mb-1 block font-mono text-[11px] font-medium text-slate-500">Base personality (optional)</label>
            <textarea
              value={personality}
              onChange={(e) => setPersonality(e.target.value)}
              rows={6}
              placeholder="Describe the persona's character, tone, expertise, quirks…"
              className="w-full resize-y border border-line bg-background px-3 py-2 text-sm text-white outline-none transition focus:border-accent/60"
            />
            <p className="mt-1 text-[11px] text-slate-600">You can edit this later. If left empty, a sensible default is used.</p>
          </div>
          {error && <p className="font-mono text-xs text-danger">{error}</p>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-line p-4">
          <button onClick={onClose} className="px-4 py-2 font-mono text-xs text-slate-400 hover:text-slate-200">Cancel</button>
          <button
            onClick={submit}
            disabled={busy || !name.trim()}
            className="border border-accent bg-accent px-4 py-2 font-mono text-xs font-semibold text-[#04121a] transition hover:bg-accent/90 disabled:opacity-40"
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
    <div className="animate-overlay-in fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-4 backdrop-blur-sm" onClick={onClose}>
      <div className="animate-drawer-in w-full max-w-lg overflow-hidden border border-line-strong bg-surface" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-line p-4">
          <h2 className="font-display text-sm font-semibold text-white">Edit Persona</h2>
          <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-4 p-4">
          <div>
            <label className="mb-1 block font-mono text-[11px] font-medium text-slate-500">Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full border border-line bg-background px-3 py-2 text-sm text-white outline-none transition focus:border-accent/60"
            />
          </div>
          <ModelPicker models={models} selectedModel={selectedModel} defaultModel={selectedModel} onSelect={setSelectedModel} open={modelOpen} onToggle={() => setModelOpen(!modelOpen)} />
          {error && <p className="font-mono text-xs text-danger">{error}</p>}
        </div>
        <div className="flex items-center justify-between border-t border-line p-4">
          <button onClick={del} disabled={busy} className="inline-flex items-center gap-1.5 border border-danger/40 bg-danger/10 px-3 py-2 font-mono text-xs text-danger transition hover:bg-danger/20 disabled:opacity-40">
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </button>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="px-4 py-2 font-mono text-xs text-slate-400 hover:text-slate-200">Cancel</button>
            <button onClick={save} disabled={busy} className="border border-accent bg-accent px-4 py-2 font-mono text-xs font-semibold text-[#04121a] transition hover:bg-accent/90 disabled:opacity-40">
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
      <label className="mb-1 block font-mono text-[11px] font-medium text-slate-500">Model</label>
      <div className="relative">
        <button
          onClick={onToggle}
          className="flex w-full items-center justify-between border border-line bg-background px-3 py-2 font-mono text-xs text-white outline-none transition focus:border-accent/60"
        >
          <span className="truncate">{selectedModel || defaultModel || "Select model…"}</span>
          <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-slate-500 transition", open && "rotate-180")} />
        </button>
        {open && (
          <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto border border-line-strong bg-surface shadow-xl shadow-black/40">
            {models.length === 0 ? (
              <div className="px-3 py-2 font-mono text-xs text-slate-500">Loading models…</div>
            ) : (
              models.map((m) => (
                <button
                  key={m.id}
                  onClick={() => { onSelect(m.id); onToggle(); }}
                  className={cn("flex w-full items-center justify-between px-3 py-2 text-left font-mono text-[11px] transition hover:bg-surface-soft", selectedModel === m.id ? "text-accent" : "text-slate-300")}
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
    <div className="animate-panel-in absolute inset-y-0 right-0 z-40 flex w-[460px] max-w-[70vw] flex-col border-l border-line-strong bg-surface">
      <div className="flex items-center justify-between border-b border-line p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Folder className="h-4 w-4 text-accent" /> Workspace Files
        </h3>
        <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <AgentFileExplorer sessionId={agentSessionId} onPreview={onPreview} />
      </div>
      <p className="border-t border-line px-3 py-2 font-mono text-[10px] text-slate-600">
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
    <div className="animate-panel-in absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-line-strong bg-surface">
      <div className="flex items-center justify-between border-b border-line p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Brain className="h-4 w-4 text-accent" /> Personality
        </h3>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] text-slate-600">model: {personaModel}</span>
          <button onClick={save} disabled={saving || !dirty} className="inline-flex items-center gap-1.5 border border-accent/40 bg-accent-dim/20 px-3 py-1.5 font-mono text-[11px] text-accent transition hover:bg-accent-dim/35 disabled:opacity-40">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} {saved ? "Saved!" : "Save"}
          </button>
          <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      <textarea
        value={content}
        onChange={(e) => { setContent(e.target.value); setDirty(true); }}
        className="min-h-0 flex-1 resize-none bg-background p-4 font-mono text-sm leading-relaxed text-slate-300 outline-none"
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
    <div className="animate-panel-in absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-line-strong bg-surface">
      <div className="flex items-center justify-between border-b border-line p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <ActivityIcon className="h-4 w-4 text-accent" /> Activity & Thoughts
        </h3>
        <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex gap-1 border-b border-line p-2">
        <button onClick={() => setTab("logs")} className={cn("px-3 py-1.5 font-mono text-[11px] transition", tab === "logs" ? "border border-line-strong bg-surface-raised text-white" : "text-slate-500 hover:text-slate-300")}>
          Logs & Thoughts
        </button>
        <button onClick={() => setTab("tasks")} className={cn("px-3 py-1.5 font-mono text-[11px] transition", tab === "tasks" ? "border border-line-strong bg-surface-raised text-white" : "text-slate-500 hover:text-slate-300")}>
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
                  <div key={task.id ?? i} className="border border-line bg-surface-soft/40 p-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-slate-200">{task.name ?? "unnamed"}</span>
                      <span className={cn("border px-1.5 py-0.5 font-mono text-[10px]",
                        task.status === "pending" ? "border-warn/40 bg-warn/10 text-warn" :
                        task.status === "running" ? "border-accent/40 bg-accent-dim/25 text-accent" :
                        "border-line bg-surface-soft text-slate-400")}>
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
    <div className="animate-panel-in absolute inset-y-0 right-0 z-40 flex w-[640px] max-w-[70vw] flex-col border-l border-line-strong bg-surface">
      <div className="flex items-center justify-between border-b border-line p-3">
        <h3 className="flex items-center gap-2 text-sm font-medium text-white">
          <Folder className="h-4 w-4 text-accent" /> Memory & Storage
        </h3>
        <button onClick={onClose} className="border border-line bg-surface-soft p-1.5 text-slate-400 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex gap-1 border-b border-line p-2">
        <button onClick={() => { setView("memories"); setCurrentPath("."); }} className={cn("px-3 py-1.5 font-mono text-[11px] transition", view === "memories" ? "border border-line-strong bg-surface-raised text-white" : "text-slate-500 hover:text-slate-300")}>
          Memories
        </button>
        <button onClick={() => { setView("temp"); setCurrentPath("."); }} className={cn("px-3 py-1.5 font-mono text-[11px] transition", view === "temp" ? "border border-line-strong bg-surface-raised text-white" : "text-slate-500 hover:text-slate-300")}>
          Storage (Temp)
          <span className="ml-1 text-[10px] text-slate-600">14d</span>
        </button>
        <button onClick={() => { setView("permanent"); setCurrentPath("."); }} className={cn("px-3 py-1.5 font-mono text-[11px] transition", view === "permanent" ? "border border-line-strong bg-surface-raised text-white" : "text-slate-500 hover:text-slate-300")}>
          Storage (Perm)
        </button>
      </div>

      {/* Breadcrumb */}
      <div className="flex items-center gap-1 border-b border-line px-3 py-2 font-mono text-[11px]">
        <button onClick={() => setCurrentPath(".")} className="text-slate-500 hover:text-accent">{rootLabel}</button>
        {breadcrumbs.map((part, i) => (
          <span key={i} className="flex items-center gap-1">
            <ChevronRight className="h-3 w-3 text-slate-600" />
            <button
              onClick={() => setCurrentPath(breadcrumbs.slice(0, i + 1).join("/"))}
              className="text-slate-500 hover:text-accent"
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
              <button onClick={() => setFileContent(null)} className="font-mono text-xs text-slate-500 hover:text-accent">← back</button>
            </div>
            <pre className="overflow-x-auto border border-line bg-background p-3 font-mono text-xs leading-relaxed text-slate-400">{fileContent.content}</pre>
          </div>
        ) : loadingFile ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-slate-600" /></div>
        ) : entries.length === 0 ? (
          <div className="py-8 text-center font-mono text-xs text-slate-600">(empty)</div>
        ) : (
          <div className="py-1">
            {entries.map((entry) => (
              <button
                key={entry.path}
                onClick={() => entry.type === "directory" ? setCurrentPath(entry.path) : readFile(entry.path)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-surface-soft"
              >
                {entry.type === "directory" ? (
                  <Folder className="h-4 w-4 shrink-0 text-accent/70" />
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
