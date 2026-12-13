"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentArtifact, AgentSession, AgentToolCall } from "@/lib/agent/types";
import type { AgentQuestion } from "@/lib/agent/ask-user";
import { NEW_CHAT_ID } from "@/lib/chat-types";

export type TerminalEntry =
  | { type: "status"; message: string; timestamp: number }
  | { type: "tool_start"; toolName: string; arguments: Record<string, unknown>; timestamp: number }
  | { type: "tool_output"; toolCallId: string; output: string; timestamp: number }
  | { type: "tool_done"; toolCallId: string; toolName: string; ok: boolean; durationMs: number; timestamp: number }
  | { type: "error"; message: string; timestamp: number }
  | { type: "step"; text: string; timestamp: number };

// Bound total terminal entries to keep memory/DOM bounded on long runs that
// emit many status/tool events.
const MAX_TERMINAL_ENTRIES = 500;

function withEntryCap(entries: TerminalEntry[]): TerminalEntry[] {
  if (entries.length > MAX_TERMINAL_ENTRIES) {
    return entries.slice(entries.length - MAX_TERMINAL_ENTRIES);
  }
  return entries;
}

function appendCapped(entries: TerminalEntry[], entry: TerminalEntry): TerminalEntry[] {
  return withEntryCap([...entries, entry]);
}

export type AgentUIState = {
  agentSession: AgentSession | null;
  isAgentMode: boolean;
  modeLocked: boolean;
  isInitializing: boolean;
  sidebarOpen: boolean;
  activeTab: "files" | "artifacts" | "plan" | "terminal";
  terminalEntries: TerminalEntry[];
  artifacts: AgentArtifact[];
  isExecuting: boolean;
  /** A stop was requested and we are waiting for the server to settle. */
  stopping: boolean;
  currentStep: { number: number; total: number; description: string } | null;
  plan: { content: string; step: string } | null;
  /** An ask_user question the run is waiting on (null when none). */
  pendingQuestion: AgentQuestion | null;
  /** True while the answer POST is in flight. */
  answeringQuestion: boolean;
  questionError: string | null;
  error: string | null;
};

export function useAgent(chatId: string | undefined) {
  const [state, setState] = useState<AgentUIState>({
    agentSession: null,
    isAgentMode: false,
    modeLocked: false,
    isInitializing: false,
    sidebarOpen: false, // default minimized
    activeTab: "files",
    terminalEntries: [],
    artifacts: [],
    isExecuting: false,
    stopping: false,
    currentStep: null,
    plan: null,
    pendingQuestion: null,
    answeringQuestion: false,
    questionError: null,
    error: null,
  });

  const restoringRef = useRef(false);
  const stopTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toggleAgentMode = useCallback(async () => {
    if (!chatId) return;

    // Don't allow toggling if mode is already locked
    if (state.modeLocked) return;

    const next = !state.isAgentMode;

    // For a transient "new chat" there is no persisted chat row yet, so we
    // can't create an agent session on the server. Flip the client state
    // only — the real agent session is created during the first-message send.
    if (chatId === NEW_CHAT_ID) {
      setState((s) => ({
        ...s,
        isAgentMode: next,
        sidebarOpen: next,
        error: null,
      }));
      return;
    }

    if (next) {
      setState((s) => ({ ...s, isInitializing: true, isAgentMode: true, sidebarOpen: true, error: null }));
      try {
        const res = await fetch("/api/agent/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
          body: JSON.stringify({ chatId }),
        });
        const data = (await res.json().catch(() => ({}))) as { session?: AgentSession; error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? "Failed to initialize agent");
        }
        setState((s) => ({
          ...s,
          agentSession: data.session ?? null,
          isInitializing: false,
          sidebarOpen: true,
        }));
      } catch (err) {
        setState((s) => ({
          ...s,
          isInitializing: false,
          isAgentMode: false,
          sidebarOpen: false,
          error: err instanceof Error ? err.message : "Agent initialization failed",
        }));
      }
    } else {
      setState((s) => ({ ...s, isAgentMode: false, sidebarOpen: false }));
    }
  }, [chatId, state.isAgentMode, state.modeLocked]);

  // Eagerly create the agent session (and its workspace) for a chat that must
  // run in agent mode regardless of the first message — used by the Character
  // experience so the file explorer and character sheets are available before
  // the user sends anything.
  const ensureAgentSession = useCallback(async () => {
    if (!chatId || chatId === NEW_CHAT_ID) return;
    if (state.agentSession || state.isInitializing) return;
    setState((s) => ({
      ...s,
      isInitializing: true,
      isAgentMode: true,
      modeLocked: true,
      sidebarOpen: true,
      error: null,
    }));
    try {
      const res = await fetch("/api/agent/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
        body: JSON.stringify({ chatId }),
      });
      const data = (await res.json().catch(() => ({}))) as { session?: AgentSession; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to initialize agent");
      setState((s) => ({
        ...s,
        agentSession: data.session ?? null,
        isInitializing: false,
        isAgentMode: true,
        modeLocked: true,
        sidebarOpen: true,
      }));
    } catch (err) {
      setState((s) => ({
        ...s,
        isInitializing: false,
        error: err instanceof Error ? err.message : "Agent initialization failed",
      }));
    }
  }, [chatId, state.agentSession, state.isInitializing]);

  const setActiveTab = useCallback((tab: AgentUIState["activeTab"]) => {
    setState((s) => ({ ...s, activeTab: tab }));
  }, []);
  const openSidebar = useCallback(() => setState((s) => ({ ...s, sidebarOpen: true })), []);
  const closeSidebar = useCallback(() => setState((s) => ({ ...s, sidebarOpen: false })), []);

  const addTerminalEntry = useCallback((entry: TerminalEntry) => {
    setState((s) => ({ ...s, terminalEntries: appendCapped(s.terminalEntries, entry) }));
  }, []);

  const clearTerminal = useCallback(() => {
    setState((s) => ({ ...s, terminalEntries: [] }));
  }, []);

  const setArtifacts = useCallback((artifacts: AgentArtifact[]) => {
    setState((s) => ({ ...s, artifacts }));
  }, []);

  const addArtifact = useCallback((artifact: AgentArtifact) => {
    setState((s) => ({ ...s, artifacts: [...s.artifacts, artifact] }));
  }, []);

  // ── Polling for running sessions (live sync after refresh) ──
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  const startPolling = useCallback(
    (sessionId: string) => {
      stopPolling();
      pollIntervalRef.current = setInterval(async () => {
        if (typeof document !== "undefined" && document.hidden) return;
        try {
          const res = await fetch(`/api/agent/sessions/${sessionId}`);
          if (!res.ok) return;
          const data = (await res.json()) as {
            session?: AgentSession;
            toolCalls?: AgentToolCall[];
            artifacts?: AgentArtifact[];
            pendingQuestion?: AgentQuestion | null;
          };
          if (!data.session) return;

          if (data.session.status !== "thinking" && data.session.status !== "executing") {
            stopPolling();
          }

          if (data.artifacts) {
            setArtifacts(
              data.artifacts.map((a) => ({
                ...a,
                createdAt:
                  typeof a.createdAt === "string"
                    ? a.createdAt
                    : (a.createdAt as unknown as Date).toISOString?.() ?? String(a.createdAt),
              }))
            );
          }

          const session = data.session;
          const live = ["thinking", "executing"].includes(session.status);
          if (!live && stopTimeoutRef.current) {
            clearTimeout(stopTimeoutRef.current);
            stopTimeoutRef.current = null;
          }

          setState((s) => {
            // While a stop is pending, do not let a poll of the still-live
            // session resurrect the Stop button. Only a terminal status (or
            // the safety timeout) clears `stopping`.
            const stillStopping = s.stopping && live;
            return {
              ...s,
              isExecuting: stillStopping ? false : live,
              stopping: live ? s.stopping : false,
              currentStep: live && !stillStopping ? s.currentStep : null,
              // Refresh the working-plan snapshot so the Plan panel keeps
              // updating live while the run is active (the poll is the only
              // live source after a refresh/re-attach — the /stream route
              // replays tool calls but never re-emits plan_update).
              plan:
                typeof session.planSnapshot === "string" && session.planSnapshot.length > 0
                  ? { content: session.planSnapshot, step: session.lastStep ?? "" }
                  : s.plan,
              // The poll is the only live source after a refresh/re-attach for
              // the question card; clear it as soon as the server no longer has
              // a pending question.
              pendingQuestion: data.pendingQuestion ?? null,
            };
          });
        } catch {
          // ignore poll errors
        }
      }, 2000);
    },
    [stopPolling, setArtifacts]
  );

  // Clear a pending stop flag (e.g. when starting a new run, or on chat switch).
  const clearStopping = useCallback(() => {
    if (stopTimeoutRef.current) {
      clearTimeout(stopTimeoutRef.current);
      stopTimeoutRef.current = null;
    }
    setState((s) => (s.stopping ? { ...s, stopping: false } : s));
  }, []);

  const stopAgent = useCallback(
    async (graceful?: boolean, sessionIdOverride?: string) => {
      const sessionId = sessionIdOverride ?? state.agentSession?.id;
      if (!sessionId) return;

      if (!graceful) {
        // Flip the UI immediately so the button cannot stay in "Run Agent"
        // while the abort round-trip is in flight, then hold a "Stopping…"
        // state until the server reports a terminal session status. A safety
        // timeout releases it if the session row never settles.
        if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
        setState((s) => ({ ...s, stopping: true, isExecuting: false, currentStep: null }));
        stopTimeoutRef.current = setTimeout(() => {
          stopTimeoutRef.current = null;
          setState((s) => (s.stopping ? { ...s, stopping: false } : s));
        }, 20_000);
      }

      try {
        const res = await fetch(`/api/agent/sessions/${sessionId}/stop`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
          body: graceful ? JSON.stringify({ graceful: true }) : undefined,
        });
        if (!res.ok) {
          console.warn("[Agent Stop] failed", res.status);
          if (!graceful) clearStopping();
        }
      } catch {
        if (!graceful) clearStopping();
      }
      // For a graceful stop the run continues until the current tool finishes;
      // keep isExecuting true so the UI reflects that.
    },
    [state.agentSession, clearStopping],
  );

  /**
   * Deliver the user's choice to a waiting ask_user tool call. The agent keeps
   * running server-side; this does not send a new chat message.
   */
  const answerQuestion = useCallback(
    async (questionId: string, answers: string[]) => {
      const sessionId = state.agentSession?.id;
      if (!sessionId || !questionId) return;
      setState((s) => ({ ...s, answeringQuestion: true, questionError: null }));
      try {
        const res = await fetch(`/api/agent/sessions/${sessionId}/answer`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "ChatInterface",
          },
          body: JSON.stringify({ questionId, answers }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? "Could not submit the answer");
        }
        setState((s) => ({
          ...s,
          answeringQuestion: false,
          questionError: null,
          // The server also emits question_resolved; clearing here makes the
          // card disappear immediately on the requesting tab.
          pendingQuestion:
            s.pendingQuestion?.questionId === questionId
              ? null
              : s.pendingQuestion,
        }));
      } catch (err) {
        setState((s) => ({
          ...s,
          answeringQuestion: false,
          questionError:
            err instanceof Error ? err.message : "Could not submit the answer",
        }));
      }
    },
    [state.agentSession?.id],
  );

  const loadSession = useCallback(async (sessionId: string) => {
    try {
      const res = await fetch(`/api/agent/sessions/${sessionId}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        session: AgentSession;
        toolCalls: AgentToolCall[];
        artifacts: AgentArtifact[];
        pendingQuestion?: AgentQuestion | null;
      };

      const entries: TerminalEntry[] = [];
      for (const tc of data.toolCalls) {
        const ts = new Date(tc.createdAt).getTime();
        entries.push({
          type: "tool_start",
          toolName: tc.toolName,
          arguments: safeParseArgs(tc.arguments),
          timestamp: ts,
        });

        // Inject stored result as tool_output so users can inspect it on refresh
        if (tc.result) {
          entries.push({
            type: "tool_output",
            toolCallId: tc.id,
            output: tc.result.slice(0, 4000),
            timestamp: ts + 1,
          });
        }
        if (tc.error && tc.status !== "error") {
          entries.push({
            type: "tool_output",
            toolCallId: tc.id,
            output: tc.error.slice(0, 4000),
            timestamp: ts + 1,
          });
        }

        if (tc.status === "success") {
          entries.push({
            type: "tool_done",
            toolCallId: tc.id,
            toolName: tc.toolName,
            ok: true,
            durationMs: tc.durationMs ?? 0,
            timestamp: new Date(tc.completedAt ?? tc.createdAt).getTime(),
          });
        } else if (tc.status === "error") {
          entries.push({
            type: "error",
            message: tc.error ?? `${tc.toolName} failed`,
            timestamp: new Date(tc.completedAt ?? tc.createdAt).getTime(),
          });
        }
      }

      const isRunning = data.session && (data.session.status === "thinking" || data.session.status === "executing");
      setState((s) => ({
        ...s,
        agentSession: data.session,
        artifacts: data.artifacts,
        terminalEntries: entries,
        isExecuting: Boolean(isRunning),
        stopping: isRunning ? s.stopping : false,
        plan:
          typeof data.session.planSnapshot === "string" && data.session.planSnapshot.length > 0
            ? { content: data.session.planSnapshot, step: data.session.lastStep ?? "" }
            : null,
        pendingQuestion: data.pendingQuestion ?? null,
        answeringQuestion: false,
        questionError: null,
        currentStep: isRunning ? { number: 1, total: 1, description: data.session.lastStep ?? "Restored session" } : s.currentStep,
      }));

      // If the loaded session is still running, start live polling
      if (isRunning) {
        startPolling(data.session.id);
      }
    } catch {
      // ignore
    }
  }, [startPolling]);

  const syncChatMode = useCallback(
    async (chat: {
      id: string;
      agentModeLocked: boolean | null;
      agentSession: { id: string; status: string } | null;
      messages: Array<unknown>;
    }) => {
      if (!chatId) return;

      const hasMessages = chat.messages.length > 0;
      const isLocked = chat.agentModeLocked !== null;
      const lockedToAgent = chat.agentModeLocked === true;

      if (isLocked) {
        // Mode is locked — force to correct mode
        if (lockedToAgent) {
          // Agent mode locked in — restore session
          if (chat.agentSession) {
            const isRunning = chat.agentSession.status === "thinking" || chat.agentSession.status === "executing";
            setState((s) => ({
              ...s,
              isAgentMode: true,
              modeLocked: true,
              sidebarOpen: true,
              agentSession: chat.agentSession as AgentSession,
              isExecuting: isRunning,
              currentStep: isRunning ? { number: 1, total: 1, description: "Restored session" } : null,
            }));
            void loadSession(chat.agentSession!.id);
          } else {
            // No session yet but locked to agent — initialize
            setState((s) => ({ ...s, isAgentMode: true, modeLocked: true, isInitializing: true }));
            try {
              const res = await fetch("/api/agent/sessions", {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
                body: JSON.stringify({ chatId }),
              });
              const data = (await res.json().catch(() => ({}))) as { session?: AgentSession; error?: string };
              setState((s) => ({
                ...s,
                agentSession: data.session ?? null,
                isInitializing: false,
              }));
              if (data.session) {
                void loadSession(data.session.id);
              }
            } catch {
              setState((s) => ({ ...s, isInitializing: false }));
            }
          }
        } else {
          // Locked to normal mode
          setState((s) => ({
            ...s,
            isAgentMode: false,
            modeLocked: true,
            sidebarOpen: false,
            agentSession: null,
            terminalEntries: [],
            artifacts: [],
            plan: null,
          }));
        }
      } else if (hasMessages) {
        // Has messages but mode is NOT locked (backward compat / unexpected)
        // Determine from whether there is an agentSession
        if (chat.agentSession) {
          const isRunning = chat.agentSession.status === "thinking" || chat.agentSession.status === "executing";
          setState((s) => ({
            ...s,
            isAgentMode: true,
            modeLocked: true,
            sidebarOpen: true,
            agentSession: chat.agentSession as AgentSession,
            isExecuting: isRunning,
            currentStep: isRunning ? { number: 1, total: 1, description: "Restored session" } : null,
          }));
          void loadSession(chat.agentSession.id);
        } else {
          setState((s) => ({
            ...s,
            isAgentMode: false,
            modeLocked: true,
            sidebarOpen: false,
            agentSession: null,
            terminalEntries: [],
            artifacts: [],
            plan: null,
          }));
        }
      } else {
        // Empty chat — mode is free to choose
        setState((s) => ({
          ...s,
          isAgentMode: false,
          modeLocked: false,
          sidebarOpen: false,
          agentSession: null,
          terminalEntries: [],
          artifacts: [],
          plan: null,
        }));
      }
    },
    [chatId, loadSession]
  );

  // Auto-poll running sessions (e.g. after page refresh)
  useEffect(() => {
    const session = state.agentSession;
    if (session && (session.status === "thinking" || session.status === "executing")) {
      startPolling(session.id);
    } else {
      stopPolling();
    }
    return () => stopPolling();
  }, [state.agentSession, startPolling, stopPolling]);

  // Auto-restore agent mode on mount / chatId change
  useEffect(() => {
    if (!chatId || restoringRef.current) return;

    // A transient "new chat" is never persisted, so /api/chats/new-chat would
    // 404. Reset to a fresh unlocked state (this is also what unlocks the
    // toggle when the user clicks "New" mid-conversation).
    if (chatId === NEW_CHAT_ID) {
      setState((s) => ({
        ...s,
        isAgentMode: false,
        modeLocked: false,
        sidebarOpen: false,
        isInitializing: false,
        isExecuting: false,
        stopping: false,
        currentStep: null,
        agentSession: null,
        terminalEntries: [],
        artifacts: [],
        plan: null,
        pendingQuestion: null,
        answeringQuestion: false,
        questionError: null,
        error: null,
      }));
      return;
    }

    restoringRef.current = true;

    fetch(`/api/chats/${chatId}`)
      .then((r) => r.json().catch(() => null))
      .then((data) => {
        const chat = (data as { chat?: { agentModeLocked?: boolean | null; agentSession?: { id: string; status: string } | null; messages?: unknown[] } } | null)?.chat;
        if (!chat) {
          restoringRef.current = false;
          return;
        }

        const hasMessages = (chat.messages?.length ?? 0) > 0;
        const isLocked = chat.agentModeLocked !== null && chat.agentModeLocked !== undefined;
        const lockedToAgent = chat.agentModeLocked === true;

      if (isLocked) {
        if (lockedToAgent) {
          if (chat.agentSession) {
            setState((s) => ({
              ...s,
              isAgentMode: true,
              modeLocked: true,
              sidebarOpen: true,
              agentSession: chat.agentSession as AgentSession,
            }));
            void loadSession(chat.agentSession!.id);
          } else {
              setState((s) => ({ ...s, isAgentMode: true, modeLocked: true, sidebarOpen: true, isInitializing: true }));
              fetch("/api/agent/sessions", {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
                body: JSON.stringify({ chatId }),
              })
                .then((r) => r.json().catch(() => ({})))
                .then((d: { session?: AgentSession }) => {
                  setState((s) => ({
                    ...s,
                    agentSession: d.session ?? null,
                    isInitializing: false,
                  }));
                  if (d.session) void loadSession(d.session.id);
                })
                .catch(() => setState((s) => ({ ...s, isInitializing: false })))
                .finally(() => {
                  restoringRef.current = false;
                });
              return;
            }
          } else {
            setState((s) => ({
              ...s,
              isAgentMode: false,
              modeLocked: true,
              sidebarOpen: false,
              agentSession: null,
              terminalEntries: [],
              artifacts: [],
              plan: null,
            }));
          }
        } else if (hasMessages) {
          if (chat.agentSession) {
            setState((s) => ({
              ...s,
              isAgentMode: true,
              modeLocked: true,
              sidebarOpen: true,
              agentSession: chat.agentSession as AgentSession,
            }));
            void loadSession(chat.agentSession.id);
          } else {
            setState((s) => ({
              ...s,
              isAgentMode: false,
              modeLocked: true,
              sidebarOpen: false,
              agentSession: null,
              terminalEntries: [],
              artifacts: [],
              plan: null,
            }));
          }
        } else {
          setState((s) => ({
            ...s,
            isAgentMode: false,
            modeLocked: false,
            sidebarOpen: false,
            agentSession: null,
            terminalEntries: [],
            artifacts: [],
            plan: null,
          }));
        }
        restoringRef.current = false;
      })
      .catch(() => {
        restoringRef.current = false;
      });
  }, [chatId, loadSession]);

  return {
    ...state,
    toggleAgentMode,
    ensureAgentSession,
    setActiveTab,
    openSidebar,
    closeSidebar,
    addTerminalEntry,
    clearTerminal,
    setArtifacts,
    addArtifact,
    loadSession,
    syncChatMode,
    stopAgent,
    clearStopping,
    answerQuestion,
    processSseEvent: (eventType: string, data: Record<string, unknown>) => handleSseEvent(eventType, data, setState),
  };
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function handleSseEvent(
  eventType: string,
  data: Record<string, unknown>,
  setState: React.Dispatch<React.SetStateAction<AgentUIState>>
) {
  const now = Date.now();

  switch (eventType) {
    case "status": {
      const status = String((data as { status?: string }).status ?? "");
      const step = String((data as { step?: string }).step ?? "");
      const active = ["thinking", "executing"].includes(status);
      setState((s) => {
        // A status event from the still-live server run must not resurrect the
        // Stop button after the user requested a stop.
        const stillStopping = s.stopping && active;
        return {
          ...s,
          isExecuting: stillStopping ? false : active,
          stopping: active ? s.stopping : false,
          // Terminal statuses (completed/error/idle) end the run — drop the
          // stale progress-bar step so it can't linger after completion.
          currentStep: active && !stillStopping ? s.currentStep : null,
          terminalEntries: appendCapped(
            s.terminalEntries,
            { type: "status", message: step || status, timestamp: now }
          ),
        };
      });
      break;
    }
    case "tool_start": {
      const typed = data as { toolCallId?: string; toolName?: string; arguments?: Record<string, unknown> };
      setState((s) => ({
        ...s,
        terminalEntries: appendCapped(s.terminalEntries, {
          type: "tool_start",
          toolName: typed.toolName ?? "unknown",
          arguments: typed.arguments ?? {},
          timestamp: now,
        }),
      }));
      break;
    }
    case "tool_output": {
      const typed = data as { toolCallId?: string; output?: string };
      const toolCallId = typed.toolCallId ?? "";
      const output = typed.output ?? "";
      setState((s) => {
        const entries = [...s.terminalEntries];
        // Append this chunk to the most recent tool_output entry for the same
        // tool call, keeping one entry (and one <pre>) per tool call instead of
        // one entry/DOM node per chunk.
        for (let i = entries.length - 1; i >= 0; i--) {
          const prev = entries[i];
          if (prev.type === "tool_output" && prev.toolCallId === toolCallId) {
            entries[i] = { ...prev, output: prev.output + output };
            return { ...s, terminalEntries: withEntryCap(entries) };
          }
        }
        entries.push({ type: "tool_output", toolCallId, output, timestamp: now });
        return { ...s, terminalEntries: withEntryCap(entries) };
      });
      break;
    }
    case "tool_done": {
      const typed = data as {
        toolCallId?: string;
        toolName?: string;
        ok?: boolean;
        durationMs?: number;
        error?: string;
      };
      if (!typed.ok && typed.error) {
        setState((s) => ({
          ...s,
          terminalEntries: appendCapped(s.terminalEntries, {
            type: "error",
            message: `${typed.toolName} failed: ${typed.error}`,
            timestamp: now,
          }),
        }));
      } else {
        setState((s) => ({
          ...s,
          terminalEntries: appendCapped(s.terminalEntries, {
            type: "tool_done",
            toolCallId: typed.toolCallId ?? "",
            toolName: typed.toolName ?? "",
            ok: typed.ok ?? false,
            durationMs: typed.durationMs ?? 0,
            timestamp: now,
          }),
        }));
      }
      break;
    }
    case "artifact": {
      const typed = data as { artifact?: AgentArtifact };
      if (typed.artifact) {
        setState((s) => ({
          ...s,
          artifacts: [...s.artifacts, typed.artifact!],
        }));
      }
      break;
    }
    case "plan_update": {
      const typed = data as { plan?: string; step?: string };
      if (typeof typed.plan === "string") {
        setState((s) => ({
          ...s,
          plan: { content: typed.plan!, step: typed.step ?? "" },
          // Keep the progress bar's description in sync with the plan step.
          currentStep: s.currentStep
            ? { ...s.currentStep, description: typed.step ?? s.currentStep.description }
            : s.currentStep,
        }));
      }
      break;
    }
    case "run_budget": {
      // The server reports a wall-clock run budget (ms). Surface it as an
      // elapsed/total progress indicator on the progress bar while preserving
      // the current step description (the elapsed-ms value previously replaced
      // the step description with a bare number).
      const typed = data as { remainingMs?: number; totalMs?: number };
      if (typeof typed.remainingMs === "number" && typeof typed.totalMs === "number" && typed.totalMs > 0) {
        const elapsed = Math.max(0, typed.totalMs - typed.remainingMs);
        setState((s) => ({
          ...s,
          currentStep: {
            number: elapsed,
            total: typed.totalMs!,
            description: s.currentStep?.description ?? "Running…",
          },
        }));
      }
      break;
    }
    case "budget_exceeded": {
      const typed = data as { used?: number; budget?: number };
      const msg = `Agent stopped: token budget exceeded${
        typeof typed.used === "number" && typeof typed.budget === "number"
          ? ` (${typed.used} > ${typed.budget})`
          : ""
      }`;
      setState((s) => ({
        ...s,
        isExecuting: false,
        stopping: false,
        currentStep: null,
        pendingQuestion: null,
        answeringQuestion: false,
        terminalEntries: appendCapped(s.terminalEntries, { type: "error", message: msg, timestamp: now }),
      }));
      break;
    }
    case "error": {
      setState((s) => ({
        ...s,
        isExecuting: false,
        stopping: false,
        currentStep: null,
        pendingQuestion: null,
        answeringQuestion: false,
        error: String((data as { message?: string }).message ?? "Unknown error"),
      }));
      break;
    }
    case "session": {
      // The run's session id is required to answer an ask_user question (and is
      // the only id available for a brand-new chat). Adopt it as soon as the
      // server announces it.
      const typed = data as { session?: AgentSession };
      if (typed.session?.id) {
        setState((s) => ({ ...s, agentSession: typed.session! }));
      }
      break;
    }
    case "question": {
      const typed = data as unknown as AgentQuestion;
      if (!typed?.questionId) break;
      setState((s) => ({
        ...s,
        // The run is alive (blocked on the answer), so keep the Stop button
        // available while surfacing the question card.
        isExecuting: true,
        stopping: false,
        pendingQuestion: typed,
        answeringQuestion: false,
        questionError: null,
        currentStep: {
          number: s.currentStep?.number ?? 1,
          total: s.currentStep?.total ?? 1,
          description: typed.header ?? "Waiting for your answer",
        },
      }));
      break;
    }
    case "question_resolved": {
      const typed = data as { questionId?: string };
      setState((s) => ({
        ...s,
        pendingQuestion:
          !typed.questionId || s.pendingQuestion?.questionId === typed.questionId
            ? null
            : s.pendingQuestion,
        answeringQuestion: false,
        questionError: null,
      }));
      break;
    }
    case "done": {
      const typed = data as {
        artifacts?: AgentArtifact[];
        session?: { id?: string; status?: string };
      };
      setState((s) => ({
        ...s,
        isExecuting: false,
        stopping: false,
        currentStep: null,
        pendingQuestion: null,
        answeringQuestion: false,
        // The terminal `done` event carries the authoritative artifacts list
        // (and the final session row), so replace — not append — to avoid
        // duplicates when individual `artifact` events were already forwarded.
        artifacts: typed.artifacts ?? s.artifacts,
        // A terminal `done` ends the run — clear any stale error notice
        // (e.g. "Stopped by user" from a hard stop) so it doesn't linger.
        error: null,
        agentSession:
          typed.session && s.agentSession
            ? { ...s.agentSession, status: (typed.session.status as AgentSession["status"]) ?? s.agentSession.status }
            : s.agentSession,
      }));
      break;
    }
  }
}
