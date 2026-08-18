"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Paperclip } from "lucide-react";

type TaskUsage = {
  usagePromptTokens?: number;
  usageCompletionTokens?: number;
  usageTotalTokens?: number;
  usageCachedTokens?: number;
  energyJoules?: number;
  energyKwh?: number;
  energyDurationSeconds?: number;
};

type TaskRow = {
  id: string;
  chatId: string | null;
  status: string;
  source: string;
  model?: string | null;
  active: boolean;
  createdAt: string;
  completedAt: string | null;
  usage?: TaskUsage | null;
};

type Props = {
  defaultModel: string;
  userId: string;
  isGuest: boolean;
  csrfToken: string;
};

export function MobileTaskApp({ defaultModel, isGuest }: Props) {
  const [prompt, setPrompt] = useState("");
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasActiveRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [locale, setLocale] = useState<{ country: string | null; language: string | null } | null>(null);
  const [showLocale, setShowLocale] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/tasks", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { tasks: TaskRow[] };
        setTasks(data.tasks);
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const loadTasks = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await fetch("/api/tasks", { cache: "no-store" });
        if (active && res.ok) {
          const data = (await res.json()) as { tasks: TaskRow[] };
          setTasks(data.tasks);
          hasActiveRef.current = data.tasks.some(
            (t) => t.active || t.status === "running" || t.status === "queued",
          );
        }
      } catch {
        /* ignore */
      }
    };
    const loadLocale = async () => {
      try {
        const r = await fetch("/api/locale", { cache: "no-store" });
        if (active && r.ok) {
          const d = (await r.json()) as { locale: { country: string | null; language: string | null } | null };
          if (d?.locale) setLocale(d.locale);
        }
      } catch {
        /* ignore */
      }
    };
    void loadTasks();
    void loadLocale();
    function scheduleNext() {
      if (!active) return;
      // Fast while tasks are running/queued; idle otherwise.
      const delay = hasActiveRef.current ? 4000 : 30000;
      timer = setTimeout(async () => {
        await loadTasks();
        scheduleNext();
      }, delay);
    }
    scheduleNext();
    const onVis = () => { if (!document.hidden) { void loadTasks(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const saveLocale = useCallback(async (country: string, language: string) => {
    const res = await fetch("/api/locale", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
      body: JSON.stringify({ country: country || undefined, language: language || undefined }),
    });
    if (res.ok) {
      const d = (await res.json()) as { locale: { country: string | null; language: string | null } };
      setLocale(d.locale);
    }
  }, []);

  const submit = useCallback(async () => {
    if (!prompt.trim() || loading) return;
    setLoading(true);
    setError(null);

    let attachmentIds: string[] | undefined;
    try {
      if (pendingFiles.length > 0) {
        const fd = new FormData();
        for (const f of pendingFiles) fd.append("files", f);
        const up = await fetch("/api/uploads", {
          method: "POST",
          headers: { "X-Requested-With": "ChatInterface" },
          body: fd,
        });
        if (up.ok) {
          const data = (await up.json()) as { attachments: Array<{ id: string }> };
          attachmentIds = data.attachments.map((a) => a.id);
        }
      }

      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "ChatInterface",
        },
        body: JSON.stringify({ prompt, attachmentIds }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setError(err.error ?? "Failed to start task");
        return;
      }
      setPrompt("");
      setPendingFiles([]);
      await refresh();
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }, [prompt, loading, pendingFiles, refresh]);

  return (
    <div className="mx-auto flex min-h-screen max-w-2xl flex-col px-4 py-4">
      <header className="mb-3 flex items-center justify-between">
        <h1 className="font-display text-base font-semibold text-white">Tasks</h1>
        <span className="border border-line bg-surface px-2 py-0.5 font-mono text-[10px] text-slate-400">{defaultModel}</span>
      </header>

      <div className="mb-4 border border-line bg-surface">
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={isGuest ? "Describe a task…" : "Schreibe eine Aufgabe…"}
          rows={4}
          className="w-full resize-none bg-transparent px-3 py-2.5 text-base text-slate-100 outline-none placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
          }}
        />
        <div className="flex items-center justify-between border-t border-line px-2.5 py-1.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              className="rounded-sm px-2 py-1.5 font-mono text-xs text-slate-400 hover:bg-surface-soft hover:text-white"
              aria-label="Attach files"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                setPendingFiles((prev) => [...prev, ...files]);
                e.target.value = "";
              }}
            />
            {pendingFiles.length > 0 && (
              <span className="font-mono text-[11px] text-slate-500">{pendingFiles.length} file(s)</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={loading || !prompt.trim()}
            className="border border-accent bg-accent px-3.5 py-1.5 font-mono text-[11px] font-semibold uppercase tracking-wide text-[#04121a] disabled:opacity-40"
          >
            {loading ? "…" : "Send"}
          </button>
        </div>
        {error && <p className="px-3 pb-2 font-mono text-[11px] text-danger">{error}</p>}
      </div>

      <div className="flex-1 space-y-1.5 overflow-y-auto">
        {tasks.length === 0 && (
          <p className="py-8 text-center font-mono text-xs text-slate-600">No tasks yet.</p>
        )}
        {tasks.map((t) => (
          <a
            key={t.id}
            href={t.chatId ? `/chat/${t.chatId}` : "#"}
            className="block border border-line bg-surface-soft/50 p-3 transition hover:border-line-strong hover:bg-surface-soft"
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-wide text-slate-500">{t.source}</span>
              <StatusBadge status={t.status} />
            </div>
            <p className="mt-1 font-mono text-xs text-slate-300">
              {t.model ?? defaultModel} — {new Date(t.createdAt).toLocaleString()}
            </p>
            {t.usage && (
              <p className="mt-1 font-mono text-[10px] text-slate-600">
                {formatTaskUsage(t.usage)}
              </p>
            )}
          </a>
        ))}
      </div>

      <footer className="mt-3 text-center font-mono text-[11px] text-slate-600">
        <button
          type="button"
          onClick={() => setShowLocale((v) => !v)}
          className="hover:text-slate-400"
        >
          {locale?.country ? `Locale: ${locale.country}${locale.language ? ` (${locale.language})` : ""}` : "Set locale"}
        </button>
        {showLocale && (
          <div className="mt-2 flex flex-col items-center gap-2">
            <div className="flex gap-2">
              <input
                aria-label="Country code"
                value={locale?.country ?? ""}
                onChange={(e) => setLocale({ country: e.target.value.toUpperCase().slice(0, 2), language: locale?.language ?? null })}
                placeholder="AT"
                className="w-16 border border-line bg-background p-1.5 text-center font-mono text-xs text-white outline-none"
              />
              <input
                aria-label="Language code"
                value={locale?.language ?? ""}
                onChange={(e) => setLocale({ country: locale?.country ?? null, language: e.target.value.slice(0, 16) })}
                placeholder="de-AT"
                className="w-24 border border-line bg-background p-1.5 font-mono text-xs text-white outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void saveLocale(locale?.country ?? "", locale?.language ?? "")}
              className="border border-accent bg-accent px-3 py-1 font-mono text-[11px] font-semibold text-[#04121a]"
            >
              Save locale
            </button>
            <p className="px-4 text-slate-500">
              Set your country so ambiguous regional requests (&ldquo;current polls&rdquo;) resolve to it.
            </p>
          </div>
        )}
        <div className="mt-2">
          <Link href="/chat" className="hover:text-slate-400">Open desktop chat</Link>
        </div>
      </footer>
    </div>
  );
}

function formatTaskUsage(u: TaskUsage): string {
  const parts: string[] = [];
  const total = u.usageTotalTokens ?? (u.usagePromptTokens ?? 0) + (u.usageCompletionTokens ?? 0);
  if (total > 0) {
    parts.push(total >= 1000 ? `${(total / 1000).toFixed(1)}k tokens` : `${total} tokens`);
  }
  const energy =
    u.energyKwh != null
      ? `${u.energyKwh.toFixed(4)} kWh`
      : u.energyJoules != null
        ? u.energyJoules >= 1
          ? `${u.energyJoules.toFixed(1)} J`
          : `${(u.energyJoules * 1000).toFixed(1)} mJ`
        : null;
  if (energy) parts.push(energy);
  return parts.length ? parts.join(" · ") : "";
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    queued: "border-line bg-surface-soft text-slate-400",
    running: "border-agent/50 bg-agent-dim/25 text-agent",
    done: "border-ok/50 bg-ok/10 text-ok",
    error: "border-danger/50 bg-danger/10 text-danger",
    suppressed: "border-line bg-surface-soft text-slate-500",
  };
  return (
    <span className={`border px-1.5 py-0.5 font-mono text-[10px] ${map[status] ?? "border-line bg-surface-soft text-slate-400"}`}>
      {status}
    </span>
  );
}
