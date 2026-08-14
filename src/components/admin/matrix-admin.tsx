"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  Server,
  Wrench,
  X,
} from "lucide-react";
import { cn } from "@/lib/ui";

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
};

type SidePanel = "personality" | "memory" | null;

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

// ── Main component ────────────────────────────────────────────────────────

export function MatrixAdmin({ matrixEnabled }: { matrixEnabled: boolean }) {
  const [state, setState] = useState<StateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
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
    } finally {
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
                <button
                  key={p.id}
                  onClick={() => setSelectedId(p.id)}
                  className={cn(
                    "flex w-full items-center gap-2.5 border-l-2 px-3 py-2.5 text-left transition",
                    selectedId === p.id
                      ? "border-teal-400 bg-teal-500/5"
                      : "border-transparent hover:bg-slate-900/60",
                  )}
                >
                  <div className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-semibold",
                    selectedId === p.id ? "bg-teal-500/20 text-teal-300" : "bg-slate-800 text-slate-400")}>
                    {p.name.charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className={cn("truncate text-sm font-medium", selectedId === p.id ? "text-white" : "text-slate-300")}>{p.name}</p>
                    <p className="truncate text-[10px] text-slate-600">{p.model?.split("/").pop() ?? "no model"}</p>
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Main panel: Chat */}
        <main className="flex min-w-0 flex-1 flex-col">
          {selectedPersona ? (
            <PersonaChat personaId={selectedPersona.id} personaName={selectedPersona.name} personaModel={selectedPersona.model} />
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
    </div>
  );
}

// ── Persona chat panel ────────────────────────────────────────────────────

function PersonaChat({ personaId, personaName, personaModel }: { personaId: string; personaName: string; personaModel: string }) {
  const [session, setSession] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streamContent, setStreamContent] = useState("");
  const [streamReasoning, setStreamReasoning] = useState("");
  const [toolActivity, setToolActivity] = useState<ToolActivity[]>([]);
  const [sidePanel, setSidePanel] = useState<SidePanel>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = async () => {
    try {
      const res = await fetch(`/api/matrix/personas/${personaId}/session`, {
        cache: "no-store",
        headers: { "X-Requested-With": "ChatInterface" },
      });
      if (res.ok) setSession((await res.json()) as SessionData);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  };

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
    // Poll for updates every 5s (catches first-run messages + Matrix replies)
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
            setToolActivity((prev) => [...prev, { id: data.toolCallId as string, name: data.toolName as string, status: "running" }]);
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
          <button onClick={() => setSidePanel(sidePanel === "memory" ? null : "memory")} className={cn("rounded-lg p-1.5 transition", sidePanel === "memory" ? "bg-slate-700/60 text-teal-300" : "text-slate-400 hover:text-slate-200")} title="Memory & Storage">
            <Folder className="h-4 w-4" />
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
                    {t.durationMs != null && <span className="text-slate-600">({Math.round(t.durationMs)}ms)</span>}
                    {t.error && <span className="text-red-400">— {t.error}</span>}
                  </div>
                ))}
              </div>
            )}
            {/* Streaming reasoning */}
            {streamReasoning && (
              <div className="rounded-xl border border-white/5 bg-slate-900/40 p-3">
                <p className="mb-1 text-xs font-medium text-slate-500">thinking…</p>
                <pre className="whitespace-pre-wrap text-[11px] leading-relaxed text-slate-400">{streamReasoning}</pre>
              </div>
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
      {sidePanel === "memory" && (
        <MemoryPanel personaId={personaId} onClose={() => setSidePanel(null)} />
      )}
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
  const [showReasoning, setShowReasoning] = useState(false);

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
      {reasoning && (
        <button onClick={() => setShowReasoning(!showReasoning)} className="text-[11px] text-slate-500 hover:text-slate-300">
          {showReasoning ? "▼ hide reasoning" : "▶ show reasoning"}
        </button>
      )}
      {reasoning && showReasoning && (
        <div className="max-w-[85%] rounded-lg border border-white/5 bg-slate-950/50 p-3">
          <pre className="whitespace-pre-wrap text-[11px] leading-relaxed text-slate-400">{reasoning}</pre>
        </div>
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
          {/* Model picker */}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-400">Model</label>
            <div className="relative">
              <button
                onClick={() => setModelOpen(!modelOpen)}
                className="flex w-full items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
              >
                <span className="truncate">{selectedModel || defaultModel || "Select model…"}</span>
                <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition", modelOpen && "rotate-180")} />
              </button>
              {modelOpen && (
                <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-white/10 bg-slate-900 shadow-xl">
                  {models.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-slate-500">Loading models…</div>
                  ) : (
                    models.map((m) => (
                      <button
                        key={m.id}
                        onClick={() => { setSelectedModel(m.id); setModelOpen(false); }}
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

// ── Memory panel ───────────────────────────────────────────────────────────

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
