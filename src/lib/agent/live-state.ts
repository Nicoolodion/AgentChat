/**
 * In-memory live snapshot of an in-flight agent run.
 *
 * The final assistant message (content, reasoning, ordered segments) is only
 * persisted after the run completes. Without a live copy, a page refresh in
 * the middle of an agent run could only replay the persisted tool calls — the
 * reasoning and text produced between them disappeared from the timeline until
 * the run finished.
 *
 * The orchestrator feeds this store as it streams; the `/agent/sessions/:id/
 * stream` route reads/subscribes to it and emits `live_state` snapshots to a
 * re-attached client. State is intentionally process-local: it only needs to
 * survive a browser refresh, and a server restart marks the run interrupted
 * (see resetStuckSessions) so there is nothing meaningful to replay.
 */

import type { MessageSegment } from "@/lib/chat-types";

export type LiveRunSnapshot = {
  content: string;
  reasoning: string;
  /** Ordered text segments emitted before tool index N. */
  contentSegments: MessageSegment[];
  /** Ordered reasoning segments emitted before tool index N. */
  reasoningSegments: MessageSegment[];
  startedToolCount: number;
  /** Monotonic change counter so subscribers can skip unchanged snapshots. */
  version: number;
};

type LiveRunState = LiveRunSnapshot & {
  currentContentSeg: string;
  currentReasoningSeg: string;
};

type Listener = () => void;

const runs = new Map<string, LiveRunState>();
const listeners = new Map<string, Set<Listener>>();

function notify(sessionId: string): void {
  const subscribers = listeners.get(sessionId);
  if (!subscribers) return;
  for (const listener of subscribers) {
    try {
      listener();
    } catch {
      // A broken subscriber must never break the orchestrator.
    }
  }
}

function createState(): LiveRunState {
  return {
    content: "",
    reasoning: "",
    contentSegments: [],
    reasoningSegments: [],
    currentContentSeg: "",
    currentReasoningSeg: "",
    startedToolCount: 0,
    version: 1,
  };
}

/** Start (or reset) the live snapshot for a session. */
export function beginLiveRun(sessionId: string): void {
  runs.set(sessionId, createState());
  notify(sessionId);
}

/** Drop the live snapshot once the run is terminal. */
export function endLiveRun(sessionId: string): void {
  if (runs.delete(sessionId)) notify(sessionId);
}

/** Append streamed answer text. */
export function appendLiveContent(sessionId: string, text: string): void {
  if (!text) return;
  const state = runs.get(sessionId);
  if (!state) return;
  state.content += text;
  state.currentContentSeg += text;
  state.version++;
  notify(sessionId);
}

/** Append streamed reasoning text. */
export function appendLiveReasoning(sessionId: string, text: string): void {
  if (!text) return;
  const state = runs.get(sessionId);
  if (!state) return;
  state.reasoning += text;
  state.currentReasoningSeg += text;
  state.version++;
  notify(sessionId);
}

/**
 * Flush the current in-progress text/reasoning into ordered segments at the
 * current tool boundary. Mirrors the orchestrator's own flushSegments().
 */
export function flushLiveSegments(sessionId: string): void {
  const state = runs.get(sessionId);
  if (!state) return;
  if (state.currentReasoningSeg.trim().length > 0) {
    state.reasoningSegments.push({
      text: state.currentReasoningSeg,
      beforeToolIndex: state.startedToolCount,
    });
  }
  if (state.currentContentSeg.trim().length > 0) {
    state.contentSegments.push({
      text: state.currentContentSeg,
      beforeToolIndex: state.startedToolCount,
    });
  }
  state.currentReasoningSeg = "";
  state.currentContentSeg = "";
  state.version++;
  notify(sessionId);
}

/** Advance the tool index after a tool call starts. */
export function markLiveToolStarted(sessionId: string): void {
  const state = runs.get(sessionId);
  if (!state) return;
  state.startedToolCount++;
  state.version++;
  notify(sessionId);
}

/**
 * Roll the live content back to `length` after the provider stream failed and
 * the orchestrator discarded the partial turn (mirrors retry_marker).
 */
export function truncateLiveContent(sessionId: string, length: number): void {
  const state = runs.get(sessionId);
  if (!state) return;
  state.content = state.content.slice(0, Math.max(0, length));
  state.currentContentSeg = "";
  state.version++;
  notify(sessionId);
}

/** Roll back streamed reasoning after a failed attempt (mirrors content). */
export function truncateLiveReasoning(sessionId: string, length: number): void {
  const state = runs.get(sessionId);
  if (!state) return;
  state.reasoning = state.reasoning.slice(0, Math.max(0, length));
  state.currentReasoningSeg = "";
  state.version++;
  notify(sessionId);
}

/**
 * Materialize a snapshot. The in-progress text/reasoning are exposed as tail
 * segments so the timeline can render them in order without the orchestrator
 * having to flush after every token.
 */
export function getLiveSnapshot(sessionId: string): LiveRunSnapshot | null {
  const state = runs.get(sessionId);
  if (!state) return null;

  const contentSegments = [...state.contentSegments];
  if (state.currentContentSeg.trim().length > 0) {
    contentSegments.push({
      text: state.currentContentSeg,
      beforeToolIndex: state.startedToolCount,
    });
  }
  const reasoningSegments = [...state.reasoningSegments];
  if (state.currentReasoningSeg.trim().length > 0) {
    reasoningSegments.push({
      text: state.currentReasoningSeg,
      beforeToolIndex: state.startedToolCount,
    });
  }

  return {
    content: state.content,
    reasoning: state.reasoning,
    contentSegments,
    reasoningSegments,
    startedToolCount: state.startedToolCount,
    version: state.version,
  };
}

/** Subscribe to snapshot changes for one session. Returns an unsubscribe fn. */
export function subscribeLiveRun(sessionId: string, listener: Listener): () => void {
  let subscribers = listeners.get(sessionId);
  if (!subscribers) {
    subscribers = new Set();
    listeners.set(sessionId, subscribers);
  }
  subscribers.add(listener);
  return () => {
    const current = listeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(sessionId);
  };
}

/** Test hook: clear all state. */
export function resetLiveRunStateForTests(): void {
  runs.clear();
  listeners.clear();
}
