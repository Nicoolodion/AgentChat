import { prisma } from "@/lib/prisma";
import { getLiveSnapshot, subscribeLiveRun } from "@/lib/agent/live-state";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { toNativeArtifact, toNativeSessionInfo } from "@/lib/native/cloud-mode";
import { nativeError, requireNativeRequest } from "@/lib/native/http";
import { safeCloseStream, sseResponseHeaders, writeSseSync } from "@/lib/native/sse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const POLL_MS = 2000;
const HEARTBEAT_MS = 15000;
const MAX_DURATION_MS = 15 * 60 * 1000;
const ACTIVE = ["thinking", "executing"];

/**
 * GET /api/native/v1/agent/sessions/:sessionId/stream
 * Re-attach SSE: session snapshot -> persisted tool-call replay -> live
 * snapshots/status polling until the run finishes (heartbeat every 15s, hard
 * 15-minute cap; clients reconnect with the same URL).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const ctx = guard.ctx;
  try {
    const { sessionId } = await context.params;
    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: true },
    });
    if (!session || session.userId !== ctx.auth.userId) {
      return nativeError("session_not_found", "Session not found.", 404);
    }
    const block = await getChatWriteBlock(session.chat);
    if (block) return nativeError(block.code, block.message, block.status, block.details);

    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        let lastSeenToolTs = new Date(0);
        let lastVersion = -1;
        let lastStatus = "";
        const subscription: { current?: () => void } = {};
        const timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = [];

        const close = () => {
          if (closed) return;
          closed = true;
          for (const t of timers) {
            clearTimeout(t as ReturnType<typeof setTimeout>);
            clearInterval(t as ReturnType<typeof setInterval>);
          }
          subscription.current?.();
          safeCloseStream(controller);
        };

        const emit = (event: string, data: unknown) => {
          if (!closed) writeSseSync(controller, event, data);
        };

        const emitNewToolCalls = async () => {
          const calls = await prisma.agentToolCall.findMany({
            where: { sessionId, createdAt: { gt: lastSeenToolTs } },
            orderBy: { createdAt: "asc" },
            take: 200,
          });
          for (const call of calls) {
            lastSeenToolTs = call.createdAt;
            let args: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(call.arguments || "{}");
              if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
            } catch {
              args = {};
            }
            emit("replay_tool_start", {
              toolCallId: call.id,
              toolName: call.toolName,
              arguments: args,
              timestamp: call.createdAt.getTime(),
            });
            if (call.result) {
              emit("replay_tool_output", {
                toolCallId: call.id,
                output: call.result,
                timestamp: call.createdAt.getTime(),
              });
            }
            if (call.status !== "running" && call.status !== "pending") {
              emit("replay_tool_done", {
                toolCallId: call.id,
                toolName: call.toolName,
                ok: call.status === "success",
                durationMs: call.durationMs ?? 0,
                ...(call.error ? { error: call.error } : {}),
                timestamp: (call.completedAt ?? call.createdAt).getTime(),
              });
            }
          }
        };

        const finishIfDone = async (): Promise<boolean> => {
          const cur = await prisma.agentSession.findUnique({
            where: { id: sessionId },
            include: { artifacts: { orderBy: { createdAt: "asc" } } },
          });
          if (!cur) return true;
          if (cur.status !== lastStatus) {
            lastStatus = cur.status;
            emit("status", { status: cur.status, ...(cur.lastStep ? { step: cur.lastStep } : {}) });
          }
          if (ACTIVE.includes(cur.status)) return false;
          await emitNewToolCalls();
          const toolCount = await prisma.agentToolCall.count({ where: { sessionId } });
          emit("done", {
            session: toNativeSessionInfo(cur, cur.chatId),
            artifacts: cur.artifacts.map(toNativeArtifact),
            meta: { totalToolCalls: toolCount, totalDurationMs: 0 },
          });
          close();
          return true;
        };

        const drain = async () => {
          if (closed) return;
          try {
            const snapshot = getLiveSnapshot(sessionId);
            if (snapshot && snapshot.version !== lastVersion) {
              lastVersion = snapshot.version;
              emit("live_state", { state: snapshot as unknown as Record<string, unknown> });
            }
            await emitNewToolCalls();
            await finishIfDone();
          } catch {
            // transient DB error; next poll retries
          }
        };

        timers.push(setTimeout(() => void drain(), 0));
        timers.push(setInterval(() => void drain(), POLL_MS));
        timers.push(
          setInterval(() => {
            if (!closed) writeSseSync(controller, "ping", {});
          }, HEARTBEAT_MS),
        );
        timers.push(setTimeout(close, MAX_DURATION_MS));
        subscription.current = subscribeLiveRun(sessionId, () => void drain());
        request.signal.addEventListener("abort", close, { once: true });
        emit("session", { session: toNativeSessionInfo(session, session.chatId) });
      },
    });
    return new Response(stream, { headers: sseResponseHeaders() });
  } catch (error) {
    return nativeError("internal_error", error instanceof Error ? error.message : "Stream failed.", 500);
  }
}
