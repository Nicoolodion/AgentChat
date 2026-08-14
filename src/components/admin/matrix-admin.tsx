"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Activity,
  Bot,
  Brain,
  CalendarClock,
  ChevronRight,
  Clock,
  Cpu,
  FileText,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Sparkles,
  Trash2,
  Play,
  Pause,
  ArrowLeft,
  CircleDot,
  Server,
  ListChecks,
  Hash,
} from "lucide-react";
import { cn } from "@/lib/ui";

// ── Types (mirror the /api/matrix/state response) ───────────────────────────

type RuntimeMode = "chat" | "agent" | "persona";
type TaskStatus = "pending" | "running" | "completed" | "failed" | "paused";
type RoomRole = "general" | "control" | "thoughts";

type RoomView = {
  roomId: string;
  name: string;
  members: string[];
  role: RoomRole;
  mode: RuntimeMode;
  session: { chatId: string; agentSessionId: string } | null;
  conversationCount: number;
};

type ConvSummary = {
  roomId: string;
  eventId: string;
  summary: string;
  createdAt: string;
};

type TaskRun = {
  startedAt: string;
  finishedAt: string;
  status: "completed" | "failed" | "running";
  output: string | null;
  error: string | null;
  trace: string | null;
};

type MatrixTask = {
  id: string;
  name: string;
  description: string;
  schedule: string;
  mode: RuntimeMode;
  owner: "user" | "agent";
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  status: TaskStatus;
  runCount: number;
  history: TaskRun[];
  notifyUser: boolean;
  targetRoom: string | null;
};

type StateResponse = {
  enabled: boolean;
  running: boolean;
  schedulerRunning: boolean;
  serverName: string | null;
  homeserverUrl: string | null;
  defaultMode: string;
  model: string | null;
  schedulerIntervalSeconds: number;
  maxConcurrentRooms: number;
  botUserId: string | null;
  ownerId: string | null;
  ownerUsername: string | null;
  modeStatus: { global: RuntimeMode; rooms: Record<string, RuntimeMode> };
  rooms: RoomView[];
  tasks: MatrixTask[];
  taskStats: { total: number; pending: number; running: number; paused: number; failed: number };
  conversationIndex: { rooms: Record<string, ConvSummary[]> };
  personalityExcerpt: string;
};

type Tab = "overview" | "personas" | "tasks" | "memory" | "logs";
type MemoryFile = "personality" | "projects" | "facts";

// ── Helpers ─────────────────────────────────────────────────────────────────

function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function relTime(iso: string | null): string {
  if (!iso) return "never";
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "in " + humanDur(-diff);
  return humanDur(diff) + " ago";
}

function humanDur(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const MODE_STYLES: Record<RuntimeMode, { label: string; cls: string; dot: string }> = {
  chat: { label: "Chat", cls: "text-slate-300 bg-slate-700/50 border-slate-600/50", dot: "bg-slate-400" },
  agent: { label: "Agent", cls: "text-teal-300 bg-teal-500/10 border-teal-500/30", dot: "bg-teal-400" },
  persona: { label: "Persona", cls: "text-amber-300 bg-amber-500/10 border-amber-500/30", dot: "bg-amber-400" },
};

const STATUS_STYLES: Record<TaskStatus, { cls: string; dot: string }> = {
  pending: { cls: "text-blue-300 bg-blue-500/10 border-blue-500/30", dot: "bg-blue-400" },
  running: { cls: "text-teal-300 bg-teal-500/10 border-teal-500/30 animate-pulse", dot: "bg-teal-400" },
  completed: { cls: "text-emerald-300 bg-emerald-500/10 border-emerald-500/30", dot: "bg-emerald-400" },
  failed: { cls: "text-red-300 bg-red-500/10 border-red-500/30", dot: "bg-red-400" },
  paused: { cls: "text-slate-400 bg-slate-700/40 border-slate-600/40", dot: "bg-slate-500" },
};

const ROLE_STYLES: Record<RoomRole, string> = {
  general: "text-slate-400",
  control: "text-teal-400",
  thoughts: "text-amber-400",
};

function describeSchedule(schedule: string): string {
  if (!schedule || schedule === "immediate") return "immediate";
  if (/^\d{4}-\d{2}-\d{2}T/.test(schedule)) return `once @ ${fmtTime(schedule)}`;
  return `cron: ${schedule}`;
}

// ── Small UI primitives ─────────────────────────────────────────────────────

function Badge({ children, className, dot }: { children: React.ReactNode; className?: string; dot?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium", className)}>
      {dot && <span className={cn("h-1.5 w-1.5 rounded-full", dot)} />}
      {children}
    </span>
  );
}

function Card({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-white/10 bg-slate-900/60 p-4 backdrop-blur-sm", className)}>
      {children}
    </div>
  );
}

function IconButton({ onClick, title, children, disabled, className }: { onClick: () => void; title: string; children: React.ReactNode; disabled?: boolean; className?: string }) {
  return (
    <button
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={cn(
        "inline-flex items-center justify-center rounded-lg border border-white/10 bg-slate-800/60 p-2 text-slate-300 transition hover:bg-slate-700/60 hover:text-white disabled:cursor-not-allowed disabled:opacity-40",
        className,
      )}
    >
      {children}
    </button>
  );
}

// ── Main component ──────────────────────────────────────────────────────────

export function MatrixAdmin({ matrixEnabled }: { matrixEnabled: boolean }) {
  const [tab, setTab] = useState<Tab>("overview");
  const [state, setState] = useState<StateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch("/api/matrix/state", { cache: "no-store" });
      if (!res.ok) {
        setError(res.status === 401 ? "Unauthorized — please log in." : `Error ${res.status}`);
        setState(null);
        return;
      }
      const data = (await res.json()) as StateResponse;
      setState(data);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch("/api/matrix/state", { cache: "no-store" });
        if (!active) return;
        if (!res.ok) {
          setError(res.status === 401 ? "Unauthorized — please log in." : `Error ${res.status}`);
          return;
        }
        const data = (await res.json()) as StateResponse;
        if (!active) return;
        setState(data);
        setError(null);
      } catch (e) {
        if (active) setError((e as Error).message);
      }
    };
    void poll();
    refreshTimer.current = setInterval(poll, 15_000);
    return () => {
      active = false;
      if (refreshTimer.current) clearInterval(refreshTimer.current);
    };
  }, []);

  const tabs: { id: Tab; label: string; icon: React.ReactNode; badge?: number }[] = [
    { id: "overview", label: "Overview", icon: <Activity className="h-4 w-4" /> },
    { id: "personas", label: "Personas & Rooms", icon: <Bot className="h-4 w-4" />, badge: state?.rooms.length },
    { id: "tasks", label: "Tasks", icon: <ListChecks className="h-4 w-4" />, badge: state?.taskStats.total },
    { id: "memory", label: "Memory", icon: <Brain className="h-4 w-4" /> },
    { id: "logs", label: "Logs", icon: <ScrollText className="h-4 w-4" /> },
  ];

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col px-4 py-6 sm:px-6">
      <header className="mb-6 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-teal-500/10 text-teal-400 ring-1 ring-teal-500/30">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-white">Matrix Oversight</h1>
            <p className="font-mono text-xs text-slate-500">
              {state?.serverName ?? (matrixEnabled ? "loading…" : "not configured")}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/chat/new-chat"
            className="hidden items-center gap-1.5 rounded-lg border border-white/10 bg-slate-800/60 px-3 py-2 text-sm text-slate-300 transition hover:bg-slate-700/60 hover:text-white sm:inline-flex"
          >
            <ArrowLeft className="h-4 w-4" /> Chat
          </Link>
          <IconButton onClick={() => void refresh()} title="Refresh" disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          </IconButton>
        </div>
      </header>

      {error && (
        <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-300">{error}</div>
      )}
      {state && (
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <Badge
            className={state.running ? "border-teal-500/30 bg-teal-500/10 text-teal-300" : "border-slate-600/50 bg-slate-700/40 text-slate-400"}
            dot={state.running ? "bg-teal-400 animate-pulse" : "bg-slate-500"}
          >
            Bot {state.running ? "Online" : "Offline"}
          </Badge>
          <Badge className="border-slate-600/50 bg-slate-700/40 text-slate-400" dot={state.schedulerRunning ? "bg-teal-400 animate-pulse" : "bg-slate-500"}>
            Scheduler {state.schedulerRunning ? "Active" : "Idle"}
          </Badge>
          <Badge className="border-amber-500/30 bg-amber-500/10 text-amber-300">
            <Cpu className="h-3 w-3" /> {state.model ?? "—"}
          </Badge>
          {state.modeStatus && (
            <Badge className={MODE_STYLES[state.modeStatus.global].cls} dot={MODE_STYLES[state.modeStatus.global].dot}>
              Default: {MODE_STYLES[state.modeStatus.global].label}
            </Badge>
          )}
        </div>
      )}

      <nav className="mb-6 flex gap-1 overflow-x-auto border-b border-white/10 pb-px">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "relative flex items-center gap-2 whitespace-nowrap px-4 py-2.5 text-sm font-medium transition",
              tab === t.id ? "text-teal-300" : "text-slate-400 hover:text-slate-200",
            )}
          >
            {t.icon}
            {t.label}
            {t.badge !== undefined && t.badge > 0 && (
              <span className="ml-0.5 rounded-full bg-slate-700/70 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-slate-300">{t.badge}</span>
            )}
            {tab === t.id && <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-teal-400" />}
          </button>
        ))}
      </nav>

      <div className="flex-1">
        {!state && (
          <div className="flex items-center justify-center py-20 text-slate-500">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        )}
        {state && !state.enabled && (
          <div className="py-12 text-center">
            <Server className="mx-auto mb-3 h-10 w-10 text-slate-600" />
            <p className="text-slate-400">Matrix is not configured on this instance.</p>
            <p className="mt-1 font-mono text-xs text-slate-600">Set MATRIX_HOMESERVER_URL in .env to enable.</p>
          </div>
        )}
        {state && state.enabled && tab === "overview" && <OverviewTab state={state} onGoTasks={() => setTab("tasks")} onGoPersonas={() => setTab("personas")} />}
        {state && state.enabled && tab === "personas" && <PersonasTab state={state} onChanged={() => void refresh(true)} />}
        {state && state.enabled && tab === "tasks" && <TasksTab state={state} onChanged={() => void refresh(true)} />}
        {state && state.enabled && tab === "memory" && <MemoryTab />}
        {state && state.enabled && tab === "logs" && <LogsTab />}
      </div>
    </div>
  );
}

// ── Overview tab ────────────────────────────────────────────────────────────

function OverviewTab({ state, onGoTasks, onGoPersonas }: { state: StateResponse; onGoTasks: () => void; onGoPersonas: () => void }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <StatCard icon={<CircleDot className="h-4 w-4" />} label="Bot" value={state.running ? "Online" : "Offline"} accent={state.running ? "teal" : "slate"} />
      <StatCard icon={<Clock className="h-4 w-4" />} label="Scheduler" value={state.schedulerRunning ? "Active" : "Idle"} accent={state.schedulerRunning ? "teal" : "slate"} sub={`every ${state.schedulerIntervalSeconds}s`} />
      <StatCard icon={<Hash className="h-4 w-4" />} label="Max concurrent" value={String(state.maxConcurrentRooms)} accent="slate" sub="rooms" />
      <StatCard icon={<Bot className="h-4 w-4" />} label="Rooms tracked" value={String(state.rooms.length)} accent="amber" sub={`${Object.keys(state.modeStatus.rooms).length} with custom mode`} onClick={onGoPersonas} />
      <StatCard icon={<ListChecks className="h-4 w-4" />} label="Tasks" value={String(state.taskStats.total)} accent="teal" sub={`${state.taskStats.pending} pending · ${state.taskStats.running} running`} onClick={onGoTasks} />
      <StatCard icon={<Brain className="h-4 w-4" />} label="Owner" value={state.ownerUsername ?? "—"} accent="slate" sub={state.ownerId ?? undefined} />
      <Card className="sm:col-span-2 lg:col-span-3">
        <div className="mb-2 flex items-center gap-2 text-sm font-medium text-slate-300">
          <FileText className="h-4 w-4 text-teal-400" /> Persona baseline (personality.md)
        </div>
        <div className="line-clamp-4 font-mono text-xs leading-relaxed text-slate-400">{state.personalityExcerpt || "(personality.md is empty)"}</div>
        {state.botUserId && (
          <div className="mt-3 border-t border-white/5 pt-2 font-mono text-[11px] text-slate-600">
            bot: {state.botUserId} · homeserver: {state.homeserverUrl}
          </div>
        )}
      </Card>
    </div>
  );
}

function StatCard({ icon, label, value, sub, accent, onClick }: { icon: React.ReactNode; label: string; value: string; sub?: string; accent: "teal" | "amber" | "slate"; onClick?: () => void }) {
  const accentCls = accent === "teal" ? "text-teal-400 bg-teal-500/10" : accent === "amber" ? "text-amber-400 bg-amber-500/10" : "text-slate-400 bg-slate-700/30";
  return (
    <Card className={cn("transition", onClick && "cursor-pointer hover:border-white/20 hover:bg-slate-900/80")}>
      <div onClick={onClick}>
        <div className="flex items-center gap-2">
          <span className={cn("flex h-8 w-8 items-center justify-center rounded-lg", accentCls)}>{icon}</span>
          <span className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</span>
        </div>
        <p className="mt-2 text-xl font-semibold text-white">{value}</p>
        {sub && <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500">{sub}</p>}
      </div>
    </Card>
  );
}

// ── Personas / Rooms tab ────────────────────────────────────────────────────

function PersonasTab({ state, onChanged }: { state: StateResponse; onChanged: () => void }) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<RuntimeMode>("persona");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/matrix/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), mode }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `Error ${res.status}`);
      }
      setName("");
      setCreating(false);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const setModeFor = async (roomId: string, m: RuntimeMode) => {
    setBusy(true);
    try {
      await fetch(`/api/matrix/rooms/${encodeURIComponent(roomId)}/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: m }),
      });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-400">
          Each room is a conversation context. Set a room to <span className="text-amber-300">persona</span> mode for an autonomous character with a hidden thinking trace.
        </p>
        <button
          onClick={() => setCreating((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-teal-500/15 px-3 py-2 text-sm font-medium text-teal-300 ring-1 ring-teal-500/30 transition hover:bg-teal-500/25"
        >
          <Plus className="h-4 w-4" /> New Persona
        </button>
      </div>

      {creating && (
        <Card>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <label className="mb-1 block text-xs font-medium text-slate-400">Room name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Research Assistant"
                className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50"
                onKeyDown={(e) => e.key === "Enter" && create()}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-400">Mode</label>
              <select value={mode} onChange={(e) => setMode(e.target.value as RuntimeMode)} className="rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50">
                <option value="persona">persona</option>
                <option value="agent">agent</option>
                <option value="chat">chat</option>
              </select>
            </div>
            <button onClick={create} disabled={busy || !name.trim()} className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-teal-400 disabled:opacity-40">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create"}
            </button>
          </div>
          {err && <p className="mt-2 text-xs text-red-400">{err}</p>}
        </Card>
      )}

      {state.rooms.length === 0 ? (
        <Card className="py-12 text-center text-slate-500">No rooms yet. Create one above or invite the bot to an existing room.</Card>
      ) : (
        <div className="grid gap-3">
          {state.rooms.map((r) => (
            <Card key={r.roomId} className={cn("transition", selected === r.roomId && "border-teal-500/40")}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate font-medium text-white">{r.name}</h3>
                    <Badge className={MODE_STYLES[r.mode].cls} dot={MODE_STYLES[r.mode].dot}>{MODE_STYLES[r.mode].label}</Badge>
                    <Badge className="border-white/10 bg-slate-800/50 text-slate-400"><span className={ROLE_STYLES[r.role]}>{r.role}</span></Badge>
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-slate-600">{r.roomId}</p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                    {r.session && <span className="font-mono">session: {r.session.agentSessionId.slice(0, 12)}…</span>}
                    <span className="flex items-center gap-1"><MessageSquare className="h-3 w-3" /> {r.conversationCount} summaries</span>
                    <span>{r.members.length} member(s)</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <select value={r.mode} onChange={(e) => void setModeFor(r.roomId, e.target.value as RuntimeMode)} disabled={busy} className="rounded-lg border border-white/10 bg-slate-950/60 px-2 py-1.5 text-xs text-white outline-none focus:border-teal-500/50 disabled:opacity-50">
                    <option value="persona">persona</option>
                    <option value="agent">agent</option>
                    <option value="chat">chat</option>
                  </select>
                  <IconButton onClick={() => setSelected(selected === r.roomId ? null : r.roomId)} title="Details" className="p-1.5">
                    <ChevronRight className={cn("h-4 w-4 transition", selected === r.roomId && "rotate-90")} />
                  </IconButton>
                </div>
              </div>
              {selected === r.roomId && <RoomDetail roomId={r.roomId} summaries={state.conversationIndex.rooms[r.roomId] ?? []} />}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

function RoomDetail({ roomId, summaries }: { roomId: string; summaries: ConvSummary[] }) {
  const [history, setHistory] = useState<{ eventId: string; sender: string; body: string; ts: number }[] | null>(null);
  const [loadingHist, setLoadingHist] = useState(false);
  const [view, setView] = useState<"thoughts" | "history">("thoughts");

  useEffect(() => {
    if (view !== "history" || history !== null) return;
    let active = true;
    const run = async () => {
      setLoadingHist(true);
      try {
        const res = await fetch(`/api/matrix/rooms/${encodeURIComponent(roomId)}/history?limit=30`, { cache: "no-store" });
        if (!active) return;
        if (res.ok) setHistory((await res.json()).events);
      } catch {
        /* ignore */
      } finally {
        if (active) setLoadingHist(false);
      }
    };
    void run();
    return () => { active = false; };
  }, [view, history, roomId]);

  return (
    <div className="mt-3 border-t border-white/5 pt-3">
      <div className="mb-2 flex gap-1">
        <button onClick={() => setView("thoughts")} className={cn("rounded-md px-2.5 py-1 text-xs font-medium transition", view === "thoughts" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>Conversation summaries</button>
        <button onClick={() => setView("history")} className={cn("rounded-md px-2.5 py-1 text-xs font-medium transition", view === "history" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>Message history</button>
      </div>
      {view === "thoughts" && (
        <div className="space-y-1.5">
          {summaries.length === 0 ? (
            <p className="text-xs text-slate-600">No conversation summaries recorded yet.</p>
          ) : (
            summaries.slice(-8).reverse().map((s) => (
              <div key={s.eventId} className="rounded-lg bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
                <span className="font-mono text-[10px] text-slate-600">{fmtTime(s.createdAt)}</span>
                <p className="mt-0.5 leading-relaxed">{s.summary}</p>
              </div>
            ))
          )}
        </div>
      )}
      {view === "history" && (
        <div>
          {loadingHist ? (
            <div className="flex justify-center py-4"><Loader2 className="h-4 w-4 animate-spin text-slate-500" /></div>
          ) : history && history.length === 0 ? (
            <p className="text-xs text-slate-600">No messages found.</p>
          ) : (
            <div className="max-h-72 space-y-1.5 overflow-y-auto">
              {history?.slice().reverse().map((m) => (
                <div key={m.eventId} className="rounded-lg bg-slate-950/40 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className={cn("font-medium", m.sender.startsWith("@agent") || m.sender.startsWith("@bot") ? "text-teal-400" : "text-amber-300")}>
                      {m.sender.split(":")[0].slice(1)}
                    </span>
                    <span className="font-mono text-[10px] text-slate-600">{fmtTime(new Date(m.ts).toISOString())}</span>
                  </div>
                  <p className="mt-0.5 whitespace-pre-wrap leading-relaxed text-slate-300">{m.body}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Tasks tab ───────────────────────────────────────────────────────────────

function TasksTab({ state, onChanged }: { state: StateResponse; onChanged: () => void }) {
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<MatrixTask | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const control = async (id: string, action: "pause" | "resume" | "delete") => {
    setBusyId(id);
    try {
      await fetch(`/api/matrix/tasks/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const loadDetail = async (id: string) => {
    const res = await fetch(`/api/matrix/tasks/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (res.ok) setDetail((await res.json()).task);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex gap-2">
          {state.taskStats.pending > 0 && <Badge className="border-blue-500/30 bg-blue-500/10 text-blue-300" dot="bg-blue-400">{state.taskStats.pending} pending</Badge>}
          {state.taskStats.running > 0 && <Badge className="border-teal-500/30 bg-teal-500/10 text-teal-300" dot="bg-teal-400">{state.taskStats.running} running</Badge>}
          {state.taskStats.paused > 0 && <Badge className="border-slate-600/50 bg-slate-700/40 text-slate-400">{state.taskStats.paused} paused</Badge>}
          {state.taskStats.failed > 0 && <Badge className="border-red-500/30 bg-red-500/10 text-red-300" dot="bg-red-400">{state.taskStats.failed} failed</Badge>}
        </div>
        <button onClick={() => setCreating((v) => !v)} className="inline-flex items-center gap-1.5 rounded-lg bg-teal-500/15 px-3 py-2 text-sm font-medium text-teal-300 ring-1 ring-teal-500/30 transition hover:bg-teal-500/25">
          <Plus className="h-4 w-4" /> New Task
        </button>
      </div>

      {creating && <TaskCreateForm onDone={() => { setCreating(false); onChanged(); }} />}

      {state.tasks.length === 0 ? (
        <Card className="py-12 text-center text-slate-500">No tasks defined. Create one to run scheduled agent work.</Card>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/10 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 font-medium">Name</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">Schedule</th>
                <th className="hidden px-3 py-2 font-medium sm:table-cell">Next run</th>
                <th className="hidden px-3 py-2 font-medium lg:table-cell">Runs</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {state.tasks.map((t) => (
                <tr key={t.id} className="border-b border-white/5 transition hover:bg-slate-900/40">
                  <td className="px-3 py-2.5">
                    <button onClick={() => void loadDetail(t.id)} className="text-left">
                      <span className="font-medium text-white hover:text-teal-300">{t.name}</span>
                      <span className="ml-2 rounded bg-slate-800/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">{t.mode}</span>
                    </button>
                  </td>
                  <td className="px-3 py-2.5"><Badge className={STATUS_STYLES[t.status].cls} dot={STATUS_STYLES[t.status].dot}>{t.status}</Badge></td>
                  <td className="hidden px-3 py-2.5 font-mono text-xs text-slate-400 md:table-cell">{describeSchedule(t.schedule)}</td>
                  <td className="hidden px-3 py-2.5 text-xs text-slate-400 sm:table-cell">{relTime(t.nextRunAt)}</td>
                  <td className="hidden px-3 py-2.5 font-mono text-xs text-slate-400 lg:table-cell">{t.runCount}</td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center justify-end gap-1.5">
                      {t.status === "paused" ? (
                        <IconButton onClick={() => void control(t.id, "resume")} title="Resume" disabled={busyId === t.id} className="p-1.5">
                          {busyId === t.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5 text-teal-400" />}
                        </IconButton>
                      ) : (
                        <IconButton onClick={() => void control(t.id, "pause")} title="Pause" disabled={busyId === t.id} className="p-1.5">
                          {busyId === t.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Pause className="h-3.5 w-3.5 text-amber-400" />}
                        </IconButton>
                      )}
                      <IconButton onClick={() => void control(t.id, "delete")} title="Delete" disabled={busyId === t.id} className="p-1.5">
                        <Trash2 className="h-3.5 w-3.5 text-red-400" />
                      </IconButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {detail && <TaskDetail task={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function TaskCreateForm({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [schedule, setSchedule] = useState("immediate");
  const [mode, setMode] = useState<RuntimeMode>("agent");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const presets = [
    { label: "Immediate", val: "immediate" },
    { label: "Hourly", val: "0 * * * *" },
    { label: "Daily 12:30", val: "30 12 * * *" },
    { label: "Every 6h", val: "0 */6 * * *" },
  ];

  const submit = async () => {
    if (!name.trim() || !description.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/matrix/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, description, schedule: schedule || "immediate", mode, notifyUser: notify }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `Error ${res.status}`);
      }
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-400">Name</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Morning briefing" className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50" />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-400">Mode</label>
          <select value={mode} onChange={(e) => setMode(e.target.value as RuntimeMode)} className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50">
            <option value="agent">agent</option>
            <option value="persona">persona</option>
            <option value="chat">chat</option>
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="mb-1 block text-xs font-medium text-slate-400">Description / prompt</label>
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder="What should the agent do when this task runs?" className="w-full resize-y rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-white outline-none focus:border-teal-500/50" />
        </div>
        <div className="sm:col-span-2">
          <label className="mb-1 flex items-center gap-2 text-xs font-medium text-slate-400">
            <CalendarClock className="h-3.5 w-3.5" /> Schedule
            <span className="font-mono text-[10px] text-slate-600">(cron: min hour dom month dow · UTC)</span>
          </label>
          <input value={schedule} onChange={(e) => setSchedule(e.target.value)} className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 font-mono text-sm text-white outline-none focus:border-teal-500/50" />
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {presets.map((p) => (
              <button key={p.val} onClick={() => setSchedule(p.val)} className={cn("rounded-md px-2 py-1 text-[11px] transition", schedule === p.val ? "bg-teal-500/20 text-teal-300" : "bg-slate-800/50 text-slate-400 hover:text-slate-200")}>{p.label}</button>
            ))}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-300 sm:col-span-2">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} className="accent-teal-500" />
          Notify operator on completion
        </label>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button onClick={submit} disabled={busy || !name.trim() || !description.trim()} className="rounded-lg bg-teal-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-teal-400 disabled:opacity-40">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create task"}
        </button>
        {err && <span className="text-xs text-red-400">{err}</span>}
      </div>
    </Card>
  );
}

function TaskDetail({ task, onClose }: { task: MatrixTask; onClose: () => void }) {
  const [tab, setTab] = useState<"info" | "history" | "trace">("info");
  const lastRun = task.history.at(-1);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4" onClick={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-slate-900 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between border-b border-white/10 p-4">
          <div>
            <h2 className="font-semibold text-white">{task.name}</h2>
            <p className="font-mono text-[11px] text-slate-500">{task.id}</p>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white">
            <Plus className="h-4 w-4 rotate-45" />
          </button>
        </div>

        <div className="flex gap-1 border-b border-white/10 px-3 pt-2">
          {(["info", "history", "trace"] as const).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition capitalize", tab === t ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>{t}</button>
          ))}
        </div>

        <div className="overflow-y-auto p-4">
          {tab === "info" && (
            <div className="space-y-2 text-sm">
              <Row label="Status"><Badge className={STATUS_STYLES[task.status].cls} dot={STATUS_STYLES[task.status].dot}>{task.status}</Badge></Row>
              <Row label="Schedule"><span className="font-mono text-slate-300">{describeSchedule(task.schedule)}</span></Row>
              <Row label="Mode"><span className="text-slate-300">{task.mode}</span></Row>
              <Row label="Owner"><span className="text-slate-300">{task.owner}</span></Row>
              <Row label="Runs"><span className="font-mono text-slate-300">{task.runCount}</span></Row>
              <Row label="Last run"><span className="text-slate-300">{relTime(task.lastRunAt)}</span></Row>
              <Row label="Next run"><span className="text-slate-300">{relTime(task.nextRunAt)}</span></Row>
              <Row label="Notify"><span className="text-slate-300">{task.notifyUser ? "yes" : "no"}</span></Row>
              <Row label="Target room">{task.targetRoom ? <span className="font-mono text-xs text-slate-400">{task.targetRoom}</span> : <span className="text-slate-500">control</span>}</Row>
              <div className="pt-2">
                <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Description</p>
                <p className="whitespace-pre-wrap leading-relaxed text-slate-300">{task.description}</p>
              </div>
            </div>
          )}
          {tab === "history" && (
            <div className="space-y-2">
              {task.history.length === 0 ? (
                <p className="text-sm text-slate-500">No runs recorded yet.</p>
              ) : (
                task.history.slice().reverse().map((r, i) => (
                  <div key={i} className="rounded-lg border border-white/5 bg-slate-950/40 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <Badge className={STATUS_STYLES[r.status]?.cls ?? "border-slate-600/50 bg-slate-700/40 text-slate-400"} dot={STATUS_STYLES[r.status]?.dot ?? "bg-slate-500"}>{r.status}</Badge>
                      <span className="font-mono text-[10px] text-slate-600">{fmtTime(r.startedAt)} → {fmtTime(r.finishedAt)}</span>
                    </div>
                    {r.error && <p className="mt-2 text-red-400">{r.error}</p>}
                    {r.output && <p className="mt-2 line-clamp-3 text-slate-400">{r.output}</p>}
                  </div>
                ))
              )}
            </div>
          )}
          {tab === "trace" && (
            <div>
              {lastRun?.trace ? (
                <pre className="max-h-96 overflow-auto rounded-lg bg-slate-950/60 p-3 font-mono text-[11px] leading-relaxed text-slate-400">{lastRun.trace}</pre>
              ) : (
                <p className="text-sm text-slate-500">No trace available yet.</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-white/5 py-1.5">
      <span className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

// ── Memory tab ──────────────────────────────────────────────────────────────

function MemoryTab() {
  const [file, setFile] = useState<MemoryFile>("personality");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const loadedRef = useRef("");

  useEffect(() => {
    let active = true;
    const run = async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/matrix/memory?file=${file}`, { cache: "no-store" });
        if (!active) return;
        if (res.ok) {
          const c = (await res.json()).content as string;
          if (!active) return;
          setContent(c);
          loadedRef.current = c;
          setDirty(false);
        }
      } catch {
        /* ignore */
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => { active = false; };
  }, [file]);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/matrix/memory", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file, content }),
      });
      if (res.ok) {
        const c = (await res.json()).content as string;
        loadedRef.current = c;
        setDirty(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const files: { id: MemoryFile; label: string; desc: string }[] = [
    { id: "personality", label: "Personality", desc: "Persona baseline — read on every turn in persona mode" },
    { id: "projects", label: "Projects", desc: "Ongoing project notes — injected by keyword relevance" },
    { id: "facts", label: "Facts", desc: "Reference facts — injected by keyword relevance" },
  ];

  return (
    <div className="space-y-4">
      <div className="grid gap-2 sm:grid-cols-3">
        {files.map((f) => (
          <button key={f.id} onClick={() => setFile(f.id)} className={cn("rounded-lg border p-3 text-left transition", file === f.id ? "border-teal-500/40 bg-teal-500/5" : "border-white/10 bg-slate-900/40 hover:border-white/20")}>
            <p className={cn("text-sm font-medium", file === f.id ? "text-teal-300" : "text-slate-300")}>{f.label}</p>
            <p className="mt-0.5 text-[11px] leading-snug text-slate-500">{f.desc}</p>
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between">
        <span className="font-mono text-xs text-slate-500">{file}.md{dirty && <span className="ml-2 text-amber-400">● unsaved</span>}</span>
        <button onClick={save} disabled={saving || !dirty} className="inline-flex items-center gap-1.5 rounded-lg bg-teal-500/15 px-3 py-2 text-sm font-medium text-teal-300 ring-1 ring-teal-500/30 transition hover:bg-teal-500/25 disabled:opacity-40">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
        </button>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-slate-500" /></div>
      ) : (
        <textarea
          value={content}
          onChange={(e) => {
            setContent(e.target.value);
            setDirty(e.target.value !== loadedRef.current);
          }}
          rows={20}
          className="w-full resize-y rounded-xl border border-white/10 bg-slate-950/60 p-4 font-mono text-sm leading-relaxed text-slate-200 outline-none focus:border-teal-500/50"
          placeholder="Write markdown here…"
        />
      )}
      <p className="text-xs text-slate-600">Changes take effect on the next message — persona mode reads personality.md on every turn.</p>
    </div>
  );
}

// ── Logs tab ───────────────────────────────────────────────────────────────

function LogsTab() {
  const [type, setType] = useState<"today" | "recent">("today");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const run = async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/matrix/logs?type=${type}${type === "recent" ? "&days=3" : ""}`, { cache: "no-store" });
        if (!active) return;
        if (res.ok) setContent((await res.json()).content as string);
      } catch {
        /* ignore */
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    const t = setInterval(() => { if (!document.hidden) void run(); }, 10_000);
    return () => { active = false; clearInterval(t); };
  }, [type]);

  return (
    <div className="space-y-3">
      <div className="flex gap-1">
        <button onClick={() => setType("today")} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", type === "today" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>Today</button>
        <button onClick={() => setType("recent")} className={cn("rounded-md px-3 py-1.5 text-xs font-medium transition", type === "recent" ? "bg-slate-700/60 text-white" : "text-slate-500 hover:text-slate-300")}>Recent (3 days)</button>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-slate-500" /></div>
      ) : (
        <pre className="max-h-[60vh] overflow-auto rounded-xl border border-white/10 bg-slate-950/60 p-4 font-mono text-[11px] leading-relaxed text-slate-400">{content || "(no log entries)"}</pre>
      )}
    </div>
  );
}
