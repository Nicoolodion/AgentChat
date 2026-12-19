/**
 * useChatStream
 *
 * Owns the SSE stream for a single chat completion (non-agent or agent).
 *
 * Exposes:
 *  - start(userMessage, options) → fires the request, returns when stream ends
 *  - cancel() → aborts the in-flight request
 *  - restore() → if the chat has a still-running agent session, attach to it
 *
 * The hook updates a `messages` array exactly the way the network stream
 * emits events, so after a page refresh + restore() the timeline continues
 * to populate live.
 *
 * Events understood (server side already uses these names):
 *   ttft, content, reasoning, tool_start, tool_output, tool_done,
 *   error, done, session, replay_tool_start, replay_tool_output,
 *   replay_tool_done, status
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  ChatDetail,
  ChatMessage,
  MessageAttachmentRef,
  ReasoningEffort,
  UploadedAttachment,
} from "@/lib/chat-types";
import {
  NEW_CHAT_ID,
  decodeUserAttachmentsPayload,
  encodeUserAttachmentsPayload,
} from "@/lib/chat-types";

export type ToolOutputEntry = {
  toolCallId: string;
  output: string;
  timestamp?: number;
};

export type UseChatStreamOptions = {
  chat: ChatDetail;
  agentEnabled: boolean;
  onTitleUpdate?: (title: string) => void;
  onChatsRefresh?: () => Promise<void>;
  /**
   * Called for every SSE event the hook receives (both fresh sends and
   * the re-attach / restore stream). Useful for forwarding to other
   * surfaces — e.g. the agent sidebar's terminal.
   */
  onSseEvent?: (event: string, data: Record<string, unknown>) => void;
  /**
   * Called when a send fails before any stream content was produced (e.g.
   * network error, 4xx/5xx, no re-attachable agent session). Lets the caller
   * restore the typed text + attachments into the composer so the user can
   * retry without retyping. Receives the exact text/attachments that were
   * submitted.
   */
  onSendError?: (text: string, attachments: UploadedAttachment[]) => void;
};

export type UseChatStream = {
  messages: ChatMessage[];
  toolOutputs: Record<string, ToolOutputEntry[]>;
  toolArguments: Record<string, Record<string, unknown>>;
  sending: boolean;
  error: string | null;
  /** False when the error came from a reroll/edit (Retry would resend a turn). */
  errorCanRetry: boolean;
  send: (input: {
    text: string;
    attachments: UploadedAttachment[];
    reasoningEffort?: ReasoningEffort;
    /**
     * Override the chat id used for the message POST. This is used when a
     * message is sent from a still-unpersistised "new chat": the caller first
     * creates the chat, then streams against the fresh id while keeping the
     * in-memory chat identity stable until the stream finishes.
     */
    chatIdOverride?: string;
    /**
     * Character mode only: the currently selected card path. The server adds
     * it to the agent context for this turn (every message, not just the
     * first) so the agent edits the card the user is looking at.
     */
    characterPath?: string;
    /**
     * Swipe/reroll: regenerate this assistant message as a new sibling variant
     * under its existing parent user turn. No user message is sent/created.
     */
    rerollTargetId?: string;
    /**
     * Edit branch: send `text` as a NEW user sibling under this user message's
     * parent, preserving the old branch instead of deleting it.
     */
    branchFromUserMessageId?: string;
  }) => Promise<void>;
  cancel: () => void;
  /** Session id of the in-flight (or just-finished) agent run, if known. */
  getActiveSessionId: () => string | null;
  restore: (sessionIdOverride?: string) => void;
  /** Retry the last failed exchange by re-sending the most recent user message. */
  retry: (input?: { characterPath?: string }) => void;
  /**
   * Switch to the previous/next sibling variant of a message (swipe). The
   * server re-points the active leaf and returns the restored transcript.
   */
  swipe: (input: { messageId: string; direction: -1 | 1 }) => Promise<boolean>;
  applyAssistantMessage: (msg: ChatMessage) => void;
  reset: (newMessages: ChatMessage[]) => void;
  /**
   * Continue generating a truncated assistant message. Appends the model's
   * continuation to the given message id (both client-side and server-side).
   */
  continueGeneration: (input: { chatIdOverride?: string; messageId: string; characterPath?: string }) => Promise<void>;
  /**
   * Mark `chatId` as already-synced so the next time the parent swaps the
   * active chat to this id the resync effect does NOT wipe the in-flight /
   * freshly-streamed message list. Used right after a transient→real chat is
   * created so the persisted messages we just received aren't thrown away.
   */
  adoptChatId: (chatId: string) => void;
};

export function useChatStream(options: UseChatStreamOptions): UseChatStream {
  const { chat, agentEnabled, onTitleUpdate, onChatsRefresh, onSseEvent, onSendError } = options;

  const [messages, setMessages] = useState<ChatMessage[]>(chat.messages);
  const [toolOutputs, setToolOutputs] = useState<Record<string, ToolOutputEntry[]>>({});
  const [toolArguments, setToolArguments] = useState<Record<string, Record<string, unknown>>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCanRetry, setErrorCanRetry] = useState(true);
  const sendAbortRef = useRef<AbortController | null>(null);
  const restoreAbortRef = useRef<AbortController | null>(null);
  // `sending` as a ref so `send`'s guard doesn't list it in the useCallback dep
  // array (which would churn the callback identity on every stream transition).
  const sendingRef = useRef(false);
  // Mirror of `messages` so retry() can read the latest list without being
  // recreated on every message update (same pattern as sendingRef).
  const messagesRef = useRef<ChatMessage[]>(chat.messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  const lastSyncedChatIdRef = useRef<string | null>(null);
  // Mirrors the current chat id, including a just-adopted transient -> real id
  // swap that has not rendered yet. Used by restore()'s chat-detail fetch.
  const currentChatIdRef = useRef<string>(chat.id);
  // The chat id an in-flight send is streaming against. Lets the resync
  // effect abort only sends that belong to a *different* chat than the one we
  // are switching to (so flipping chats cancels the old stream instead of
  // letting its events mutate the newly-selected chat's message list).
  const sendTargetChatIdRef = useRef<string | null>(null);
  // True while re-attaching to a session that is still running on the server.
  // On `done` we then pull the freshly-persisted chat detail so the timeline
  // reflects the canonical assistant message (tool calls + segments).
  const liveRestoreRef = useRef(false);
  // The agent session id for the in-flight (or just-finished) send, learned
  // from the `session` event the server emits early in the stream. Used by
  // the network-error recovery path in `send()` to re-attach to the
  // still-running session instead of showing a dead error.
  const activeSessionIdRef = useRef<string | null>(null);

  // restore() is defined after send() in this hook but send()'s catch block
  // needs to call it. We route through this ref so send()'s useCallback deps
  // don't reference `restore` directly (which would hit the temporal dead
  // zone) and don't need to list it in their dependency array.
  const restoreRef = useRef<((sessionIdOverride?: string) => void) | null>(null);

  // Re-sync state when the parent switches to a different chat. We only
  // depend on chat.id — chat.messages gets a fresh array reference on every
  // parent render, so including it in the dep list would cause an infinite
  // re-render loop. The ref guards against running the sync more than once
  // per chatId even if React fires the effect twice in StrictMode.
  useEffect(() => {
    currentChatIdRef.current = chat.id;
    if (lastSyncedChatIdRef.current === chat.id) return;
    // Abort any in-flight send that belongs to the chat we are leaving. A
    // send for the *new* chat is never in-flight yet at this point (it is
    // only ever triggered by a user action after this render commits).
    if (sendAbortRef.current && sendTargetChatIdRef.current && sendTargetChatIdRef.current !== chat.id) {
      sendAbortRef.current.abort();
      sendAbortRef.current = null;
      sendTargetChatIdRef.current = null;
      activeSessionIdRef.current = null;
      sendingRef.current = false;
      setSending(false);
    }
    lastSyncedChatIdRef.current = chat.id;
    setMessages(chat.messages);
    setToolOutputs({});
    setToolArguments({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);

  // Abort any orphaned streams when the hook unmounts (e.g. navigating to a
  // different route). The server-side agent keeps running independently; the
  // client simply stops consuming the SSE feed.
  useEffect(() => {
    return () => {
      sendAbortRef.current?.abort();
      restoreAbortRef.current?.abort();
    };
  }, []);

  const adoptChatId = useCallback((chatId: string) => {
    lastSyncedChatIdRef.current = chatId;
    currentChatIdRef.current = chatId;
  }, []);

  const getActiveSessionId = useCallback(() => activeSessionIdRef.current, []);

  const cancel = useCallback(() => {
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    restoreAbortRef.current?.abort();
    restoreAbortRef.current = null;
    // Reset sending state here, not just in the aborted stream's finally: the
    // re-attach (restore) path has no finally of its own and returns early on
    // AbortError, which used to leave `sending` true forever after Stop.
    sendingRef.current = false;
    setSending(false);
    sendTargetChatIdRef.current = null;
    activeSessionIdRef.current = null;
    liveRestoreRef.current = false;
    // Clear any stuck streaming indicator left on an optimistic/placeholder
    // message by the aborted stream.
    setMessages((current) =>
      current.some((m) => m._isStreaming)
        ? current.map((m) => (m._isStreaming ? { ...m, _isStreaming: false } : m))
        : current,
    );
  }, []);

  const reset = useCallback((newMessages: ChatMessage[]) => {
    setMessages(newMessages);
    setToolOutputs({});
    setToolArguments({});
  }, []);

  /**
   * Switch to a sibling variant. The server re-points Chat.activeLeafId at
   * that variant's newest descendant and returns the restored transcript, so
   * follow-up messages that were hidden by branching reappear exactly as they
   * were.
   */
  const swipe = useCallback(
    async ({ messageId, direction }: { messageId: string; direction: -1 | 1 }): Promise<boolean> => {
      if (sendingRef.current) return false;
      const targetChatId = currentChatIdRef.current;
      if (!targetChatId || targetChatId === NEW_CHAT_ID) return false;
      try {
        const res = await fetch(`/api/chats/${targetChatId}/messages/${messageId}/swipe`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
          body: JSON.stringify({ direction }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          chat?: ChatDetail;
          error?: string;
        };
        if (!res.ok) {
          // Boundaries are disabled in the UI; a 400 here is a no-op, not a
          // send failure worth surfacing with a "Retry" prompt.
          if (res.status !== 400) console.error("Swipe failed", json.error);
          return false;
        }
        if (json.chat?.messages) {
          setMessages(json.chat.messages);
          setToolOutputs({});
          setToolArguments({});
        }
        if (onChatsRefresh) void onChatsRefresh();
        return true;
      } catch (err) {
        console.error("Swipe failed", err);
        return false;
      }
    },
    [onChatsRefresh],
  );

  // Retry the last failed exchange: re-send the most recent user message and
  // drop the trailing failed/stub assistant message so the retry starts from
  // the user turn. No-op when there is nothing to retry or a send is running.
  // `send` is routed through sendRef because it is defined later in the hook
  // (same temporal-dead-zone pattern as restoreRef).
  const sendRef = useRef<typeof send>(null as unknown as typeof send);
  const retry = useCallback((input?: { characterPath?: string }) => {
    if (sendingRef.current) return;
    const msgs = messagesRef.current ?? [];
    let userIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]!.role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx === -1) return;
    const userMsg = msgs[userIdx]!;
    // Strip the failed assistant message (and anything after it) so the
    // retried stream appends a fresh response.
    const trimmed = msgs.slice(0, userIdx + 1);
    setMessages(trimmed);
    setToolOutputs({});
    setToolArguments({});
    const atts = decodeUserAttachmentsPayload(userMsg.toolPayload);
    void sendRef.current({
      text: userMsg.content.replace(/\n\nAttached files:[\s\S]*$/, "").trimEnd(),
      attachments: atts.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        mimeType: a.mimeType,
        size: a.size,
        kind: a.kind,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      })),
      characterPath: input?.characterPath,
    });
  }, []);

  const applyAssistantMessage = useCallback((msg: ChatMessage) => {
    setMessages((current) => {
      if (current.length === 0) return [...current, msg];
      const copy = current.slice();
      // Replace a temp streaming message, or append
      const last = copy[copy.length - 1]!;
      if (last._isStreaming) {
        copy[copy.length - 1] = msg;
      } else {
        copy.push(msg);
      }
      return copy;
    });
  }, []);

  // Keep sendingRef in sync with the `sending` state (used by send's guard).
  useEffect(() => {
    sendingRef.current = sending;
  }, [sending]);

  // ── Send a new message ────────────────────────────────────────────────────
  const send = useCallback(
    async ({ text, attachments, reasoningEffort, chatIdOverride, characterPath, rerollTargetId, branchFromUserMessageId }: { text: string; attachments: UploadedAttachment[]; reasoningEffort?: ReasoningEffort; chatIdOverride?: string; characterPath?: string; rerollTargetId?: string; branchFromUserMessageId?: string }) => {
      if (sendingRef.current) return;
      // Claim the guard synchronously, before any await. `setSending(true)` only
      // updates `sendingRef` after React commits, so without this a second
      // send() in the same tick would pass the guard and abort this stream.
      sendingRef.current = true;
      const targetChatId = chatIdOverride ?? chat.id;
      const content = text.trim() || "Please analyze the attached files.";
      const atts = [...attachments];

      setError(null);
      setErrorCanRetry(true);
      setSending(true);
      setToolOutputs({});
      setToolArguments({});
      activeSessionIdRef.current = null;

      if (sendAbortRef.current) sendAbortRef.current.abort();
      const controller = new AbortController();
      sendAbortRef.current = controller;
      sendTargetChatIdRef.current = targetChatId;

      const tempId = `temp-${Date.now()}`;
      const optimisticRefs: MessageAttachmentRef[] = atts.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        mimeType: a.mimeType,
        size: a.size,
        kind: a.kind,
      }));

      const userMsg: ChatMessage = {
        id: `user-${tempId}`,
        role: "user",
        content,
        toolPayload: optimisticRefs.length ? encodeUserAttachmentsPayload(optimisticRefs) : undefined,
        createdAt: new Date().toISOString(),
      };
      const tempAsst: ChatMessage = {
        id: tempId,
        role: "assistant",
        content: "",
        createdAt: new Date().toISOString(),
        _isStreaming: true,
      };

      // Branch-aware optimistic layout. A reroll truncates the visible
      // transcript back to its parent user turn and appends only a new
      // assistant placeholder — everything after it is hidden (but remains in
      // the DB, so swiping back restores it). An edit branch keeps everything
      // up to the edited message's parent, then appends the new user turn.
      const branched = Boolean(rerollTargetId || branchFromUserMessageId);
      const priorMessages = messagesRef.current.slice();
      let baseMessages = priorMessages;
      if (rerollTargetId) {
        const targetIdx = priorMessages.findIndex((m) => m.id === rerollTargetId);
        let parentIdx = -1;
        for (let i = targetIdx - 1; i >= 0; i--) {
          if (priorMessages[i]!.role === "user") {
            parentIdx = i;
            break;
          }
        }
        if (targetIdx === -1 || parentIdx === -1) {
          sendingRef.current = false;
          setSending(false);
          return;
        }
        baseMessages = priorMessages.slice(0, parentIdx + 1);
      } else if (branchFromUserMessageId) {
        const targetIdx = priorMessages.findIndex((m) => m.id === branchFromUserMessageId);
        if (targetIdx === -1) {
          sendingRef.current = false;
          setSending(false);
          return;
        }
        baseMessages = priorMessages.slice(0, targetIdx);
      }

      setMessages([
        ...baseMessages,
        ...(rerollTargetId ? [] : [userMsg]),
        tempAsst,
      ]);

      // Whether the server sent a terminal `done`. A clean close without one
      // means the run failed before completing (the server sends `error` then
      // closes on failure), which matters for branch sends.
      let sawDone = false;
      let totalTokens = 0;
      let streamStart = Date.now();
      let liveTps: number | undefined;
      let currentReasoningSegment = "";
      let currentContentSegment = "";
      let currentToolCallIdx = 0;

      const pushReasoningSegment = () => {
        if (currentReasoningSegment.length > 0) {
          const segText = currentReasoningSegment;
          const segIdx = currentToolCallIdx;
          setMessages((current) => {
            const copy = current.slice();
            const idx = copy.length - 1;
            if (idx < 0) return current;
            const last = copy[idx]!;
            const segs = last.reasoningSegments ?? [];
            copy[idx] = { ...last, reasoningSegments: [...segs, { text: segText, beforeToolIndex: segIdx }] };
            return copy;
          });
          currentReasoningSegment = "";
        }
      };

      const pushContentSegment = () => {
        if (currentContentSegment.trim().length > 0) {
          const segText = currentContentSegment;
          const segIdx = currentToolCallIdx;
          setMessages((current) => {
            const copy = current.slice();
            const idx = copy.length - 1;
            if (idx < 0) return current;
            const last = copy[idx]!;
            const segs = last.contentSegments ?? [];
            copy[idx] = { ...last, contentSegments: [...segs, { text: segText, beforeToolIndex: segIdx }] };
            return copy;
          });
        }
        currentContentSegment = "";
      };

      const applyContent = (updater: (msg: ChatMessage) => ChatMessage) => {
        setMessages((current) => {
          const copy = current.slice();
          const idx = copy.length - 1;
          if (idx < 0) return current;
          copy[idx] = updater(copy[idx]!);
          return copy;
        });
      };

      // Tool output arrives in many small chunks. Committing each chunk to
      // React state re-rendered the timeline hundreds of times per tool, which
      // is a major source of lag on long agent runs. Buffer chunks and flush
      // them at most once per ~60 ms (plus immediately on tool_done / done).
      let outputBuffer: ToolOutputEntry[] = [];
      let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushToolOutputs = () => {
        if (outputFlushTimer) {
          clearTimeout(outputFlushTimer);
          outputFlushTimer = null;
        }
        if (outputBuffer.length === 0) return;
        const batch = outputBuffer;
        outputBuffer = [];
        setToolOutputs((prev) => {
          const next = { ...prev };
          for (const entry of batch) {
            const list = next[entry.toolCallId] ?? [];
            next[entry.toolCallId] = [...list, entry];
          }
          return next;
        });
      };
      const appendOutput = (entry: ToolOutputEntry) => {
        outputBuffer.push(entry);
        if (!outputFlushTimer) {
          outputFlushTimer = setTimeout(flushToolOutputs, 60);
        }
      };

      try {
        const res = await fetch(`/api/chats/${targetChatId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
          body: JSON.stringify({
            // Rerolls reuse the stored user turn; the server reads its content.
            ...(rerollTargetId ? {} : { content }),
            // Attachments are reused from the parent turn on a reroll.
            attachments: rerollTargetId ? [] : atts.map((a) => a.id),
            agentEnabled,
            reasoningEffort,
            characterPath: characterPath || undefined,
            ...(rerollTargetId ? { rerollMessageId: rerollTargetId } : {}),
            ...(branchFromUserMessageId ? { branchFromUserMessageId } : {}),
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error ?? "Request failed");
        }
        if (!res.body) throw new Error("No response body");

        await consumeSse(res.body, (event, data) => {
          onSseEvent?.(event, data);
          if (event === "session") {
            // The server sends the agent session id early (before the first
            // LLM chunk). Stash it so the network-error recovery path in
            // the catch block can re-attach to the still-running session.
            const sess = data.session as { id?: string; status?: string } | undefined;
            if (sess?.id) activeSessionIdRef.current = sess.id;
            return;
          }
          if (event === "ttft") {
            applyContent((m) => ({ ...m, ttftMs: data.ttftMs as number, _isStreaming: true }));
            streamStart = Date.now();
            totalTokens = 0;
            return;
          }
          if (event === "content" && typeof data.text === "string") {
            totalTokens += data.text.length;
            const elapsed = Math.max((Date.now() - streamStart) / 1000, 0.1);
            liveTps = totalTokens / elapsed;
            currentContentSegment += data.text;
            applyContent((m) => ({
              ...m,
              content: m.content + data.text,
              avgTokensPerSecond: liveTps,
              _isStreaming: true,
            }));
            return;
          }
          if (event === "reasoning" && typeof data.text === "string") {
            currentReasoningSegment += data.text;
            applyContent((m) => ({
              ...m,
              reasoning: (m.reasoning ?? "") + data.text,
              _isStreaming: true,
            }));
            return;
          }
          if (event === "tool_start") {
            pushReasoningSegment();
            pushContentSegment();
            const tcId = (data.toolCallId as string) ?? `tc-${Date.now()}`;
            const args = (data.arguments as Record<string, unknown> | undefined) ?? undefined;
            if (args) {
              setToolArguments((prev) => ({ ...prev, [tcId]: args }));
            }
            currentToolCallIdx++;
            applyContent((m) => applyToolEventToMessage(m, "tool_start", data) ?? m);
            return;
          }
          if (event === "tool_output") {
            // Streamed output lives in toolOutputs (live display) + the
            // persisted toolCall.output (server-side). No per-chunk message
            // mutation here — avoids N×M re-renders for chunked output.
            appendOutput({
              toolCallId: (data.toolCallId as string) ?? "",
              output: (data.output as string) ?? "",
            });
            return;
          }
          if (event === "tool_done") {
            flushToolOutputs();
            applyContent((m) => applyToolEventToMessage(m, "tool_done", data) ?? m);
            return;
          }
          if (event === "retry_marker") {
            // The orchestrator rolled back partial content for the current
            // turn (stream error recovery). Truncate the displayed content to
            // the server's truncated length and reset the in-flight segment so
            // we don't keep the rolled-back text on screen (B.5 desync fix).
            const truncatedTo = (data.contentTruncatedTo as number) ?? 0;
            currentContentSegment = "";
            applyContent((m) => ({
              ...m,
              content: m.content.slice(0, truncatedTo),
              _isStreaming: true,
            }));
            return;
          }
          if (event === "error") {
            setError((data.message as string) ?? "Stream error");
            return;
          }
          if (event === "done") {
            sawDone = true;
            flushToolOutputs();
            pushReasoningSegment();
            pushContentSegment();
            // A terminal `done` ends the flow — clear any error banner so a
            // user-initiated stop ("Stopped by user") or a recovered blip
            // doesn't leave a stale Retry prompt after completion.
            setError(null);
            setErrorCanRetry(true);
            // Release the composer immediately. The server may keep this SSE
            // connection open briefly to deliver the optional `title` event;
            // the user should not see a Stop button / streaming state while
            // that best-effort work finishes.
            if (sendAbortRef.current === controller) {
              sendingRef.current = false;
              // The run is terminal. Clearing the session id prevents the
              // Stop safety timer from aborting this connection while the
              // optional title event is still being generated.
              activeSessionIdRef.current = null;
              setSending(false);
            }
            const asst = data.assistantMessage as ChatMessage | undefined;
            const usr = data.userMessage as ChatMessage | undefined;
            // Replace the optimistic user message id with the persisted one so
            // later edits/deletes resolve to the real DB row.
            if (usr) {
              setMessages((current) => {
                const copy = current.slice();
                const userIdx = copy.length - 2;
                if (
                  userIdx >= 0 &&
                  copy[userIdx]?.role === "user" &&
                  copy[userIdx]!.id.startsWith("user-temp-")
                ) {
                  // Adopt the persisted row wholesale so swipe metadata
                  // (variantIndex/variantCount) and attachment refs land on the
                  // bubble immediately, not only after a reload.
                  copy[userIdx] = { ...copy[userIdx]!, ...usr };
                }
                return copy;
              });
            }
            if (asst) {
              const meta = data.meta as { finishReason?: string; zdrFallback?: boolean } | undefined;
              const truncated = meta?.finishReason === "length";
              applyContent((m) => ({
                ...asst,
                _isStreaming: false,
                ttftMs: asst.ttftMs ?? m.ttftMs,
                // Prefer the server-persisted tool calls/segments (they carry
                // arguments + output and survive refresh); fall back to the
                // live in-memory copies when the server omitted them.
                toolCalls: asst.toolCalls ?? m.toolCalls,
                reasoning: asst.reasoning ?? m.reasoning,
                reasoningSegments: asst.reasoningSegments ?? m.reasoningSegments,
                contentSegments: asst.contentSegments ?? m.contentSegments,
                avgTokensPerSecond: asst.avgTokensPerSecond ?? m.avgTokensPerSecond,
                _truncated: truncated,
                _zdrFallback: meta?.zdrFallback === true,
              }));
            } else {
              applyContent((m) => ({ ...m, _isStreaming: false }));
            }
            if (data.title) onTitleUpdate?.(data.title as string);
            if (onChatsRefresh) void onChatsRefresh();
            return;
          }
          if (event === "title" && typeof data.title === "string" && data.title.length > 0) {
            onTitleUpdate?.(data.title);
            return;
          }
        });

        // The stream closed without a terminal `done`: clear any stuck
        // streaming indicator, and restore the original branch for a reroll/
        // edit (the failure path already left the partial placeholder).
        if (!sawDone) {
          flushToolOutputs();
          if (branched) {
            setMessages(priorMessages);
            setErrorCanRetry(false);
          } else {
            // Drop the empty assistant placeholder but keep the (persisted)
            // user turn so the transcript still shows what was asked.
            setMessages((current) =>
              current
                .filter((m) => !m.id.startsWith("temp-"))
                .map((m) => (m._isStreaming ? { ...m, _isStreaming: false } : m)),
            );
          }
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") {
          // User cancelled. A reroll/edit truncates the visible transcript
          // optimistically, so put the original branch back.
          if (branched) setMessages(priorMessages);
          return;
        }
        // Network error mid-stream: the server-side agent keeps running
        // independently of the SSE pipe. If we know the session id (from the
        // early `session` event), re-attach to the live session via the
        // stream route instead of showing a dead error. The restore path
        // replays persisted tool calls + tails the DB until the session
        // finishes, then pulls the canonical assistant message.
        const sessionId = activeSessionIdRef.current;
        if (agentEnabled && sessionId) {
          // Keep the in-progress temp message as a placeholder — restore()
          // will replace it with persisted data or continue streaming.
          // Don't set an error; just silently re-attach.
          restoreRef.current?.(sessionId);
          return;
        }
        // Non-agent mode or no session id yet (error before the `session`
        // event arrived) — there's nothing to re-attach to. Show the error
        // and clean up the optimistic messages.
        setError(err instanceof Error ? err.message : "Stream failed");
        // Reroll/edit errors restore the original branch; "Retry" (which
        // resends the last user turn) would create a duplicate, so hide it.
        setErrorCanRetry(!branched);
        if (branched) {
          setMessages(priorMessages);
        } else {
          setMessages((current) =>
            current.filter((m) => !m.id.startsWith("temp-") && !m.id.startsWith("user-temp-")),
          );
        }
        // Restore the composer so the user can retry without retyping. A
        // reroll/edit has no typed content to restore.
        if (!branched) onSendError?.(content, atts);
      } finally {
        // Only release shared state when this send still owns the controller.
        // After cancel() nulls it (and a possible follow-up send installs a new
        // one) we must not clobber the newer send's state.
        if (sendAbortRef.current === controller) {
          // Release the controller now that the send has finished (success or
          // failure) so we don't retain a dead AbortController per send.
          sendAbortRef.current = null;
          sendTargetChatIdRef.current = null;
          activeSessionIdRef.current = null;
          sendingRef.current = false;
          setSending(false);
        }
      }
    },
    // restore is defined below this useCallback; referencing it directly in
    // the deps array would hit the temporal dead zone. It's accessed at call
    // time via restoreRef so the deps can stay stable.
    [chat.id, agentEnabled, onSseEvent, onTitleUpdate, onChatsRefresh, onSendError],
  );

  // ── Continue generating (truncated response) ──────────────────────────────
  // Re-streams a completion against the existing conversation (which ends with
  // the truncated assistant message) and appends the new output to that same
  // message, both in-memory and server-side. Works for normal and agent-locked
  // chats — the server decide whether to extend raw content (normal) or append
  // a tail content segment (agent, to preserve tool-call ordering).
  const continueGeneration = useCallback(
    async ({ chatIdOverride, messageId, characterPath }: { chatIdOverride?: string; messageId: string; characterPath?: string }) => {
      if (sendingRef.current) return;
      // Claim the guard synchronously (see send()): the `sending` state read is
      // stale within the same tick, so it alone cannot serialize two calls.
      sendingRef.current = true;
      const targetChatId = chatIdOverride ?? chat.id;
      setError(null);
      setSending(true);

      if (sendAbortRef.current) sendAbortRef.current.abort();
      const controller = new AbortController();
      sendAbortRef.current = controller;
      sendTargetChatIdRef.current = targetChatId;

      // Mark the target message as streaming again so the UI shows the active
      // indicator and disables controls while the continuation streams.
      setMessages((current) =>
        current.map((m) => (m.id === messageId ? { ...m, _isStreaming: true, _truncated: false } : m)),
      );

      const applyContent = (updater: (msg: ChatMessage) => ChatMessage) => {
        setMessages((current) => {
          const idx = current.findIndex((m) => m.id === messageId);
          if (idx === -1) return current;
          const copy = current.slice();
          copy[idx] = updater(copy[idx]!);
          return copy;
        });
      };

      try {
        const res = await fetch(`/api/chats/${targetChatId}/messages/${messageId}/continue`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "ChatInterface" },
          body: JSON.stringify({ characterPath: characterPath || undefined }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error ?? "Continue request failed");
        }
        if (!res.body) throw new Error("No response body");

        await consumeSse(res.body, (event, data) => {
          onSseEvent?.(event, data);
          if (event === "ttft") {
            applyContent((m) => ({ ...m, ttftMs: data.ttftMs as number }));
            return;
          }
          if (event === "content" && typeof data.text === "string") {
            applyContent((m) => ({ ...m, content: m.content + data.text, _isStreaming: true }));
            return;
          }
          if (event === "retry_marker") {
            const truncatedTo = (data.contentTruncatedTo as number) ?? 0;
            applyContent((m) => ({ ...m, content: m.content.slice(0, truncatedTo), _isStreaming: true }));
            return;
          }
          if (event === "error") {
            setError((data.message as string) ?? "Continue stream error");
            return;
          }
          if (event === "done") {
            const asst = data.assistantMessage as ChatMessage | undefined;
            const meta = data.meta as { finishReason?: string; zdrFallback?: boolean } | undefined;
            const truncated = meta?.finishReason === "length";
            setError(null);
            if (asst) {
              applyContent((m) => ({
                ...asst,
                _isStreaming: false,
                ttftMs: asst.ttftMs ?? m.ttftMs,
                content: asst.content,
                contentSegments: asst.contentSegments ?? m.contentSegments,
                toolCalls: asst.toolCalls ?? m.toolCalls,
                _truncated: truncated,
                _zdrFallback: meta?.zdrFallback === true,
              }));
            } else {
              applyContent((m) => ({ ...m, _isStreaming: false, _truncated: truncated }));
            }
            if (onChatsRefresh) void onChatsRefresh();
          }
        });
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Continue failed");
      } finally {
        // If we never got a done event, flip the streaming flag off so the
        // message isn't stuck showing the active state.
        setMessages((current) =>
          current.map((m) => (m.id === messageId ? { ...m, _isStreaming: false } : m)),
        );
        if (sendAbortRef.current === controller) {
          sendAbortRef.current = null;
          sendTargetChatIdRef.current = null;
          sendingRef.current = false;
          setSending(false);
        }
      }
    },
    [chat.id, onSseEvent, onChatsRefresh],
  );

  // ── Restore live state after refresh ─────────────────────────────────────
  // Accepts an optional sessionIdOverride — used by send()'s network-error
  // recovery path to re-attach to a session whose id was learned from the
  // early `session` event but whose chat.agentSession may not yet be updated
  // on the client.
  const restore = useCallback((sessionIdOverride?: string) => {
    if (restoreAbortRef.current) restoreAbortRef.current.abort();
    const ac = new AbortController();
    restoreAbortRef.current = ac;
    liveRestoreRef.current = false;

    const agentSessionId = sessionIdOverride ?? chat.agentSession?.id;
    if (!agentSessionId) return;

    const applyContent = (updater: (msg: ChatMessage) => ChatMessage) => {
      setMessages((current) => {
        const copy = current.slice();
        const idx = copy.length - 1;
        if (idx < 0) return current;
        copy[idx] = updater(copy[idx]!);
        return copy;
      });
    };

    const appendOutput = (entry: ToolOutputEntry) => {
      setToolOutputs((prev) => {
        const list = prev[entry.toolCallId] ?? [];
        // Reconnect retries replay the same persisted tool output, so skip an
        // entry whose exact output we've already appended for this tool call —
        // otherwise a flaky connection concatenates the output N times.
        if (list.some((e) => e.output === entry.output)) return prev;
        return { ...prev, [entry.toolCallId]: [...list, entry] };
      });
    };

    // Tracks whether the stream ended with a `done` event. If the SSE pipe
    // breaks (network error / server restart) without `done`, we retry the
    // restore so we don't leave the UI stuck on a half-loaded session.
    let gotDone = false;

    void (async () => {
      const MAX_RESTORE_ATTEMPTS = 3;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      for (let attempt = 0; attempt < MAX_RESTORE_ATTEMPTS; attempt++) {
        if (ac.signal.aborted) return;
        gotDone = false;

        try {
          const res = await fetch(`/api/agent/sessions/${agentSessionId}/stream`, {
            headers: {},
            signal: ac.signal,
          });
          if (!res.ok || !res.body) {
            // Non-2xx: if the session is gone we can't do anything. If it's
            // a transient error, retry.
            if (ac.signal.aborted) return;
            if (attempt < MAX_RESTORE_ATTEMPTS - 1) {
              await sleep(1500 * (attempt + 1));
              continue;
            }
            return;
          }

          await consumeSse(res.body, (event, data) => {
            onSseEvent?.(event, data);
            if (event === "session") {
              // Server confirmed the session. If a tool call is still running
              // we want to show it as live.
              const sess = data.session as { status?: string };
              if (sess?.status === "thinking" || sess?.status === "executing") {
                setSending(true);
                liveRestoreRef.current = true;
                // If the in-flight assistant message isn't persisted yet (the last
                // row is the user message), create a streaming placeholder so the
                // replayed tool calls have somewhere to attach on the timeline.
                setMessages((current) => {
                  const copy = current.slice();
                  const idx = copy.length - 1;
                  const last = idx >= 0 ? copy[idx]! : null;
                  // Reuse only our own in-flight placeholder. A completed
                  // assistant row from an earlier turn must never be switched
                  // to "streaming" — that corrupted its content when a refresh
                  // happened before the new user message was persisted.
                  if (
                    last &&
                    last.role === "assistant" &&
                    (last._isStreaming || last.id.startsWith("temp-restore-"))
                  ) {
                    copy[idx] = { ...last, _isStreaming: true };
                    return copy;
                  }
                  copy.push({
                    id: `temp-restore-${agentSessionId}`,
                    role: "assistant",
                    content: "",
                    createdAt: new Date().toISOString(),
                    _isStreaming: true,
                  });
                  return copy;
                });
              }
              return;
            }
            if (event === "live_state") {
              // Server-side live snapshot of the in-progress assistant turn
              // (content + reasoning + ordered segments). Without this a page
              // refresh during an agent run showed only replayed tool calls,
              // with the reasoning/content missing until the run finished.
              const state = data.state as
                | {
                    content?: string;
                    reasoning?: string;
                    contentSegments?: ChatMessage["contentSegments"];
                    reasoningSegments?: ChatMessage["reasoningSegments"];
                  }
                | undefined;
              if (!state) return;
              setMessages((current) => {
                const copy = current.slice();
                let idx = copy.length - 1;
                let last = idx >= 0 ? copy[idx]! : null;
                const reusable =
                  last?.role === "assistant" &&
                  (last._isStreaming || last.id.startsWith("temp-restore-"));
                if (!reusable) {
                  // A live snapshot always belongs to the current run, so it
                  // gets its own placeholder even if the new user message has
                  // not been persisted yet (or the transcript is empty).
                  const placeholder: ChatMessage = {
                    id: `temp-restore-${agentSessionId}`,
                    role: "assistant",
                    content: "",
                    createdAt: new Date().toISOString(),
                    _isStreaming: true,
                  };
                  copy.push(placeholder);
                  idx = copy.length - 1;
                  last = placeholder;
                }
                if (!last || last.role !== "assistant") return current;
                copy[idx] = {
                  ...last,
                  content: typeof state.content === "string" ? state.content : last.content,
                  reasoning:
                    typeof state.reasoning === "string" && state.reasoning.length > 0
                      ? state.reasoning
                      : last.reasoning,
                  contentSegments: Array.isArray(state.contentSegments)
                    ? state.contentSegments
                    : last.contentSegments,
                  reasoningSegments: Array.isArray(state.reasoningSegments)
                    ? state.reasoningSegments
                    : last.reasoningSegments,
                  _isStreaming: true,
                };
                return copy;
              });
              return;
            }
            if (event === "replay_tool_start") {
              const id = (data.toolCallId as string) ?? "";
              const args = (data.arguments as Record<string, unknown> | undefined) ?? undefined;
              if (args && id) {
                setToolArguments((prev) => ({ ...prev, [id]: args }));
              }
              setMessages((current) => {
                const copy = current.slice();
                const idx = copy.length - 1;
                if (idx < 0) return current;
                const last = copy[idx]!;
                if (last.role !== "assistant") return current;
                const updated = applyToolEventToMessage(last, "replay_tool_start", data);
                if (!updated) return current;
                copy[idx] = updated;
                return copy;
              });
              return;
            }
            if (event === "replay_tool_output") {
              // Live output is displayed via toolOutputs; persisted call.output is
              // loaded from chat detail after the session finishes (see `done`).
              appendOutput({
                toolCallId: data.toolCallId as string,
                output: data.output as string,
              });
              return;
            }
            if (event === "replay_tool_done") {
              applyContent((m) => applyToolEventToMessage(m, "replay_tool_done", data) ?? m);
              return;
            }
            if (event === "status") {
              // Phase change
              const st = data.status as string;
              if (st === "thinking" || st === "executing") setSending(true);
              return;
            }
            if (event === "done") {
              gotDone = true;
              setSending(false);
              setError(null);
              applyContent((m) => (m._isStreaming ? { ...m, _isStreaming: false } : m));
              // If we re-attached to a live session that has now finished, pull
              // the freshly-persisted chat detail so the timeline shows the
              // canonical assistant message (tool calls w/ arguments + output and
              // ordered content/reasoning segments) instead of the placeholder.
              if (liveRestoreRef.current) {
                liveRestoreRef.current = false;
                void (async () => {
                  // The orchestrator flips session status to "completed" before
                  // the messages route persists the assistant row, so the stream's
                  // `done` can arrive a moment too early. Retry until the last
                  // message is a real persisted assistant row (not our
                  // `temp-restore-*` placeholder). Increased from 8×450ms (3.6s)
                  // to 15×600ms (9s) to handle slower DB writes under load.
                  for (let attempt = 0; attempt < 15; attempt++) {
                    if (ac.signal.aborted) return;
                    try {
                      const res = await fetch(`/api/chats/${currentChatIdRef.current}`, {
                        headers: { "X-Requested-With": "ChatInterface" },
                        signal: ac.signal,
                      });
                      if (res.ok) {
                        const detail = (await res.json().catch(() => null)) as { chat?: ChatDetail } | null;
                        const msgs = detail?.chat?.messages;
                        if (msgs && msgs.length) {
                          const last = msgs[msgs.length - 1]!;
                          if (last.role === "assistant" && !last.id.startsWith("temp-restore-")) {
                            setMessages(msgs);
                            setToolOutputs({});
                            setToolArguments({});
                            return;
                          }
                        }
                      }
                    } catch {
                      // keep retrying
                    }
                    await sleep(600);
                  }
                })();
              }
              if (onChatsRefresh) void onChatsRefresh();
            }
            if (event === "error") {
              setError(data.message as string);
            }
          });

          // If the stream ended normally (got `done`), we're done. If it ended
          // WITHOUT `done` (network drop / server hiccup mid-stream), retry the
          // restore so we don't leave the UI stuck on stale data.
          if (gotDone) return;
          if (ac.signal.aborted) return;
          if (attempt < MAX_RESTORE_ATTEMPTS - 1) {
            // Exponential-ish backoff: 1.5s, 3s
            await sleep(1500 * (attempt + 1));
            continue;
          }
          // Exhausted retries without `done`: fall back to pulling the chat
          // detail directly so we at least show the persisted state.
          if (liveRestoreRef.current) {
            liveRestoreRef.current = false;
            setSending(false);
            try {
              const res = await fetch(`/api/chats/${currentChatIdRef.current}`, {
                headers: { "X-Requested-With": "ChatInterface" },
                signal: ac.signal,
              });
              if (res.ok) {
                const detail = (await res.json().catch(() => null)) as { chat?: ChatDetail } | null;
                const msgs = detail?.chat?.messages;
                if (msgs && msgs.length) {
                  setMessages(msgs);
                  setToolOutputs({});
                  setToolArguments({});
                }
              }
            } catch {
              // best-effort fallback
            }
          }
        } catch (err) {
          if ((err as Error).name === "AbortError") return;
          // Network error during restore: retry with backoff instead of
          // silently swallowing. The session is still running on the server,
          // so re-attaching is always the right move.
          if (ac.signal.aborted) return;
          if (attempt < MAX_RESTORE_ATTEMPTS - 1) {
            await sleep(1500 * (attempt + 1));
            continue;
          }
          // Final: try a plain chat-detail fetch as a last resort.
          if (liveRestoreRef.current) {
            liveRestoreRef.current = false;
            setSending(false);
            try {
              const res = await fetch(`/api/chats/${currentChatIdRef.current}`, {
                headers: { "X-Requested-With": "ChatInterface" },
                signal: ac.signal,
              });
              if (res.ok) {
                const detail = (await res.json().catch(() => null)) as { chat?: ChatDetail } | null;
                const msgs = detail?.chat?.messages;
                if (msgs && msgs.length) {
                  setMessages(msgs);
                  setToolOutputs({});
                  setToolArguments({});
                }
              }
            } catch {
              // best-effort fallback
            }
          }
        }
      }
    })().finally(() => {
      // Aborting the re-attach (Stop / chat switch / unmount) bails out of the
      // loop via `return`; make sure a live restore always releases the sending
      // state so the composer can send again. No-op for completed restores
      // (liveRestoreRef already cleared) and never clobbers a newer restore.
      if (restoreAbortRef.current === ac && liveRestoreRef.current) {
        liveRestoreRef.current = false;
        sendingRef.current = false;
        setSending(false);
      }
    });
  }, [chat.agentSession?.id, onChatsRefresh, onSseEvent]);

  // Keep restoreRef in sync so send()'s catch block can call the latest
  // restore() without referencing `restore` in send()'s dependency array
  // (which would hit the temporal dead zone since restore is defined later).
  useEffect(() => {
    restoreRef.current = restore;
  }, [restore]);

  // Keep sendRef in sync so retry() (defined earlier) can call the latest
  // send() without referencing `send` in its closure.
  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  // Trigger restore on chat change
  useEffect(() => {
    if (chat.agentSession?.id) {
      restore();
    }
    return () => {
      restoreAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, chat.agentSession?.id]);

  return {
    messages,
    toolOutputs,
    toolArguments,
    sending,
    error,
    errorCanRetry,
    send,
    cancel,
    getActiveSessionId,
    restore,
    retry,
    swipe,
    applyAssistantMessage,
    reset,
    adoptChatId,
    continueGeneration,
  };
}

// ── Shared SSE parser ───────────────────────────────────────────────────────

export async function consumeSse(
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
        const data = JSON.parse(dataStr.trim()) as Record<string, unknown>;
        handler(eventType, data);
      } catch {
        // ignore
      }
    }
  }
}

// ── Shared tool-event reducer ────────────────────────────────────────────────
// Both the fresh `send` stream and the `restore` replay stream mutate the
// assistant message's `toolCalls` array the same way. Centralizing it prevents
// drift between the two code paths. `tool_output` events are intentionally NOT
// handled here — streamed output lives in the `toolOutputs` state during a live
// session and on the persisted tool call after refresh; stashing it per-chunk
// onto the message would double state updates for every output chunk.
export function applyToolEventToMessage(
  msg: ChatMessage,
  event:
    | "tool_start"
    | "replay_tool_start"
    | "tool_done"
    | "replay_tool_done",
  data: Record<string, unknown>,
): ChatMessage | null {
  if (event === "tool_start" || event === "replay_tool_start") {
    const tcId = (data.toolCallId as string) ?? `tc-${Date.now()}`;
    const existing = msg.toolCalls ?? [];
    // Avoid duplicates when the server replays the same call twice.
    if (existing.some((tc) => tc.toolCallId === tcId)) return null;
    return {
      ...msg,
      toolCalls: [
        ...existing,
        {
          toolCallId: tcId,
          toolName: (data.toolName as string) ?? "unknown",
          status: "running",
          arguments: (data.arguments as Record<string, unknown> | undefined) ?? undefined,
        },
      ],
      _isStreaming: true,
    };
  }
  // tool_done / replay_tool_done — match by id only (avoids matching the
  // wrong call when two calls share a tool name).
  const id = (data.toolCallId as string) ?? "";
  const tcs = (msg.toolCalls ?? []).map((tc) =>
    tc.toolCallId === id
      ? {
          ...tc,
          status: data.ok ? ("success" as const) : ("error" as const),
          durationMs: data.durationMs as number,
          error: (data.error as string) ?? tc.error,
        }
      : tc,
  );
  return { ...msg, toolCalls: tcs };
}
