/**
 * Stream an existing agent session in real-time.
 *
 * Used after a page refresh: the client calls this endpoint to re-attach
 * to a session that is still running on the server. The server replays the
 * already-persisted tool calls (from the database) as a `restore` event
 * and then live-streams any new SSE events until the session finishes.
 *
 * This is what enables "refresh the page and everything keeps streaming".
 */
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { safeParseArgs } from "@/lib/agent/parse-args";
import { toClientSession } from "@/lib/agent/session-view";
import { getLiveSnapshot, subscribeLiveRun } from "@/lib/agent/live-state";
import { getPendingQuestion } from "@/lib/agent/ask-user";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";

const querySchema = z.object({
  fromCreatedAt: z.string().datetime().optional(),
});

const encoder = new TextEncoder();

const POLL_INTERVAL_MS = 2000;
const MAX_STREAM_DURATION_MS = 15 * 60 * 1000;

// SSE comment heartbeat: a long quiet turn (a slow tool, a model thinking with
// no output) must still push bytes so intermediaries don't idle-drop the
// connection. Comments are ignored by EventSource but keep the pipe warm.
const HEARTBEAT_INTERVAL_MS = 15 * 1000;

// Backpressure: when the ReadableStream queue is over this high-water mark of
// *bytes*, drop non-live (replay) events and let the client tail the DB on
// reconnect rather than buffering unbounded output for a slow reader.
const BACKPRESSURE_BYTES = 1 * 1024 * 1024;

function sse(controller: ReadableStreamDefaultController, event: string, data: unknown) {
  const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try { controller.enqueue(encoded); } catch { /* controller closed — ignore */ }
}

function sseComment(controller: ReadableStreamDefaultController, comment: string) {
  const encoded = encoder.encode(`: ${comment}\n\n`);
  try { controller.enqueue(encoded); } catch { /* controller closed — ignore */ }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { sessionId } = await context.params;
  const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!session) {
    return new Response(JSON.stringify({ error: "Session not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (session.userId !== auth.userId) {
    return new Response(JSON.stringify({ error: "Access denied" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const chatForOwnership = await prisma.chat.findUnique({ where: { id: session.chatId } });
  if (chatForOwnership) {
    const ownershipBlock = await getChatWriteBlock(chatForOwnership);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);
  }

  const url = new URL(request.url);
  const parsed = querySchema.safeParse({ fromCreatedAt: url.searchParams.get("fromCreatedAt") ?? undefined });
  const fromTs = parsed.success && parsed.data.fromCreatedAt ? new Date(parsed.data.fromCreatedAt).getTime() : 0;

  // Replay persisted tool calls so the UI can rebuild its timeline on refresh.
  // Tools that existed *before* `fromTs` are still replayed when they are still
  // `running` — otherwise a tool created before re-attach whose output arrived
  // later would never get its replay_tool_output/done and the timeline would be
  // stuck "running" forever. Completed historical tools are excluded only when a
  // `fromCreatedAt` watermark is present.
  const toolCalls = await prisma.agentToolCall.findMany({
    where: {
      sessionId,
      ...(fromTs > 0 ? { OR: [{ createdAt: { gt: new Date(fromTs) } }, { status: "running" }] } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const isLive = session.status === "thinking" || session.status === "executing";

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;

      // Declared before safeClose so every close path clears it.
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let liveFlushTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribeLive: (() => void) | undefined;
      let lastLiveVersion = -1;

      // Push the in-progress assistant turn (content + reasoning + ordered
      // segments) so a client that just refreshed does not see only tool calls
      // until the run finishes. Snapshots are coalesced on the orchestrator's
      // change notifications to at most ~6/sec.
      const pushLiveState = () => {
        if (closed) return;
        const snapshot = getLiveSnapshot(sessionId);
        if (!snapshot || snapshot.version === lastLiveVersion) return;
        lastLiveVersion = snapshot.version;
        sse(controller, "live_state", { state: snapshot });
      };

      const safeClose = () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (liveFlushTimer) clearTimeout(liveFlushTimer);
        unsubscribeLive?.();
        unsubscribeLive = undefined;
        try { controller.close(); } catch {}
      };

      // Best-effort backpressure guard: if the reader is far behind, drop
      // non-live (replay) events so we never buffer unbounded output for a slow
      // reader on a long run. Live transitions are still emitted.
      const backpressured = () => {
        try { return controller.desiredSize !== null && controller.desiredSize <= -BACKPRESSURE_BYTES / 1024; } catch { return false; }
      };

      // Timers are declared up-front so the abort/cap handlers can clear them
      // before the poll loop assigns them (they fire after the poll starts).
      let pollTimer: ReturnType<typeof setTimeout> | undefined;

      // Abort handler: close the *stream* (do NOT abort the agent — the agent
      // runs server-side and must keep going so a refresh can re-attach).
      const onAbort = () => {
        if (pollTimer) clearTimeout(pollTimer);
        if (capTimer) clearTimeout(capTimer);
        safeClose();
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      // Safety: cap connection at MAX_STREAM_DURATION_MS. The client can simply
      // re-open /stream (it replays all persisted transitions) to keep tailing.
      const capTimer = setTimeout(() => {
        if (pollTimer) clearTimeout(pollTimer);
        safeClose();
      }, MAX_STREAM_DURATION_MS);

      try {
        // 1. Hand the client back the current session state.
        sse(controller, "session", { session: toClientSession(session) });

        // A re-attached client must still see an open ask_user question;
        // otherwise the run would wait invisibly for an answer.
        const pendingQuestion = getPendingQuestion(sessionId);
        if (pendingQuestion) {
          sse(controller, "question", pendingQuestion);
        }

        // Transition tracker: emits each tool-call lifecycle event AT MOST ONCE
        // per connection, keyed by toolCallId. This fixes:
        //   - a tool still running when the client re-attached never got its
        //     completed output/done emitted (its id was already "seen");
        //   - a tool completed before re-attach could be replayed AND re-emitted.
        const emittedStart = new Set<string>();
        const emittedOutput = new Set<string>();
        const emittedDone = new Set<string>();
        // High-water mark cursor for incremental polling: we only fetch NEW
        // tools (created after the cursor) plus still-running + pending tools.
        // This turns the per-poll O(n) re-fetch into O(new+pending) for long
        // sessions. "Pending" = started but not yet done — a tool that was
        // `running` during the initial replay then completed before the first
        // poll MUST be re-fetched so its replay_tool_output/done gets emitted.
        let lastSeenTs = session.createdAt.getTime();
        let lastSeenId = "";
        const seenIds = new Set<string>();
        const pendingIds = new Set<string>();

        const emitTransitions = (list: typeof toolCalls, isReplay = false) => {
          if (isReplay && backpressured()) return;
          for (const tc of list) {
            // Skip tools strictly before the watermark that already completed
            // (avoid replaying old completed tools on every reconnect).
            if (fromTs > 0 && tc.createdAt.getTime() <= fromTs && tc.status !== "running" && !seenIds.has(tc.id)) {
              seenIds.add(tc.id);
              continue;
            }
            if (!emittedStart.has(tc.id)) {
              emittedStart.add(tc.id);
              sse(controller, "replay_tool_start", {
                toolCallId: tc.id,
                toolName: tc.toolName,
                arguments: safeParseArgs(tc.arguments),
                timestamp: tc.createdAt.getTime(),
              });
            }
            if (!emittedOutput.has(tc.id) && tc.result) {
              emittedOutput.add(tc.id);
              sse(controller, "replay_tool_output", {
                toolCallId: tc.id,
                output: tc.result.slice(0, 4000),
                timestamp: tc.createdAt.getTime() + 1,
              });
            }
            if (!emittedDone.has(tc.id) && (tc.status === "success" || tc.status === "error")) {
              emittedDone.add(tc.id);
              pendingIds.delete(tc.id);
              sse(controller, "replay_tool_done", {
                toolCallId: tc.id,
                toolName: tc.toolName,
                ok: tc.status === "success",
                durationMs: tc.durationMs ?? 0,
                error: tc.status === "error" ? (tc.error ?? undefined) : undefined,
                timestamp: (tc.completedAt ?? tc.createdAt).getTime(),
              });
            } else if (!emittedDone.has(tc.id)) {
              // Tool started but not done yet → track it so the poll re-fetches
              // it until it reaches a terminal status.
              pendingIds.add(tc.id);
            }
          }
          // Advance the incremental cursor.
          for (const tc of list) {
            const t = tc.createdAt.getTime();
            if (t > lastSeenTs || (t === lastSeenTs && tc.id > lastSeenId)) {
              lastSeenTs = t;
              lastSeenId = tc.id;
            }
          }
        };

        // Only replay persisted tool calls when the session is still running.
        // For completed/error/idle sessions the assistant message already
        // carries its tool calls — replaying here would duplicate them.
        if (isLive) {
          emitTransitions(toolCalls, true);
          pushLiveState();
          unsubscribeLive = subscribeLiveRun(sessionId, () => {
            if (closed || liveFlushTimer) return;
            liveFlushTimer = setTimeout(() => {
              liveFlushTimer = undefined;
              pushLiveState();
            }, 150);
          });
        }

        // 2. If the session is no longer running, we're done.
        if (!isLive) {
          const artifacts = await prisma.agentArtifact.findMany({
            where: { sessionId },
            orderBy: { createdAt: "asc" },
          });
          sse(controller, "done", { session: toClientSession(session), artifacts: artifacts.map(toClientArtifact) });
          safeClose();
          return;
        }

        // 2b. Heartbeat while the session is running. Cleared by safeClose on
        // every terminal path. Mirrors the enqueue path of `sse`.
        heartbeatTimer = setInterval(() => {
          if (closed) return;
          sseComment(controller, "ping");
        }, HEARTBEAT_INTERVAL_MS);

        // 3. Poll for tool-call state transitions + status changes while the
        // session is running. Uses a self-scheduling timeout so a slow DB poll
        // never overlaps the next tick (setInterval with an async callback can).
        let lastEmittedStatus: string | undefined;
        // Tracks the last plan snapshot sent to this client so we only emit
        // plan_update when the orchestrator has actually rewritten the plan.
        let lastEmittedPlan: string | undefined;
        const poll = async () => {
          if (closed) return;
          try {
            // Incremental fetch: new tools (createdAt > cursor), still-running
            // tools, AND pending tools (started but not done — they may have
            // completed since the initial replay and need their output/done
            // emitted). The compound index [sessionId, createdAt] covers this.
            const orClauses: Record<string, unknown>[] = [
              { createdAt: { gt: new Date(lastSeenTs) } },
              { status: "running" },
            ];
            if (pendingIds.size > 0) {
              orClauses.push({ id: { in: [...pendingIds] } });
            }
            const fresh = await prisma.agentToolCall.findMany({
              where: {
                sessionId,
                OR: orClauses,
              },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            });
            emitTransitions(fresh, false);
            // Fallback: the subscription handles token-level updates; this
            // catches a snapshot created between subscription setup and the
            // first token, or a notification dropped while backpressured.
            pushLiveState();

            const cur = await prisma.agentSession.findUnique({ where: { id: sessionId } });
            if (cur) {
              if (cur.status !== lastEmittedStatus && cur.status !== session.status) {
                lastEmittedStatus = cur.status;
                sse(controller, "status", { status: cur.status, step: cur.errorMessage ?? undefined });
              }
              // Working-plan updates: the orchestrator persists the plan
              // snapshot onto the session row (throttled to every 5s), so
              // surface any change to re-attached clients here. The poll is
              // the only live source of plan changes after a refresh — the
              // original SSE stream that carried plan_update is long gone.
              if (
                typeof cur.planSnapshot === "string" &&
                cur.planSnapshot.length > 0 &&
                cur.planSnapshot !== lastEmittedPlan
              ) {
                lastEmittedPlan = cur.planSnapshot;
                sse(controller, "plan_update", {
                  plan: cur.planSnapshot,
                  step: cur.lastStep ?? "",
                });
              }
              if (cur.status !== "thinking" && cur.status !== "executing") {
                const artifacts = await prisma.agentArtifact.findMany({
                  where: { sessionId },
                  orderBy: { createdAt: "asc" },
                });
                sse(controller, "done", { session: toClientSession(cur), artifacts: artifacts.map(toClientArtifact) });
                safeClose();
                return;
              }
            }
          } catch (err) {
            console.warn("[Agent Stream] poll error", err);
          }
          if (!closed) {
            pollTimer = setTimeout(() => { void poll(); }, POLL_INTERVAL_MS);
          }
        };
        pollTimer = setTimeout(() => { void poll(); }, POLL_INTERVAL_MS);
      } catch (err) {
        console.error("[Agent Stream Error]", err);
        try {
          sse(controller, "error", { message: err instanceof Error ? err.message : "Stream failed" });
          safeClose();
        } catch {}
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

function toClientArtifact(a: {
  id: string;
  sessionId: string;
  fileName: string;
  mimeType: string;
  size: number;
  kind: string;
  storagePath: string;
  description: string | null;
  createdAt: Date;
}) {
  return {
    id: a.id,
    sessionId: a.sessionId,
    fileName: a.fileName,
    mimeType: a.mimeType,
    size: a.size,
    kind: a.kind,
    storagePath: a.storagePath,
    description: a.description ?? undefined,
    createdAt: a.createdAt.toISOString(),
  };
}
