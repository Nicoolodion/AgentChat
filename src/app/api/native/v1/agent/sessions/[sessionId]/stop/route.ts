import { NativeApiError } from "@native-protocol";
import { prisma } from "@/lib/prisma";
import { agentSignals, requestGracefulStop } from "@/lib/agent/runner-store";
import { nativeError, nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { cancelHandoffContinuationsForChat } from "@/lib/native/handoffs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST /api/native/v1/agent/sessions/:sessionId/stop */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { sessionId } = await context.params;
    const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    if (!session || session.userId !== guard.ctx.auth.userId) {
      return nativeError("session_not_found", "Session not found.", 404);
    }
    const chat = await prisma.chat.findUnique({ where: { id: session.chatId } });
    if (chat) {
      const block = await getChatWriteBlock(chat);
      if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });
    }

    let graceful = false;
    try {
      const body = (await request.json()) as { graceful?: boolean } | null;
      graceful = body?.graceful === true;
    } catch {
      graceful = false;
    }

    if (graceful) {
      if (agentSignals.has(sessionId)) {
        requestGracefulStop(sessionId);
        return nativeJson({ stopped: true, graceful: true }, 200);
      }
      // No live run yet, but a pending auto-continuation may still be queued.
      const cancelled = await cancelHandoffContinuationsForChat(session.chatId).catch(() => 0);
      return nativeJson(
        { stopped: cancelled > 0, graceful: true, ...(cancelled > 0 ? { continuationCancelled: true } : {}) },
        200,
      );
    }

    const ac = agentSignals.get(sessionId);
    if (ac) ac.abort();
    await prisma.agentToolCall
      .updateMany({
        where: { sessionId, status: "running" },
        data: { status: "error", error: "Cancelled (session stopped)" },
      })
      .catch(() => undefined);
    // Durable stop: cancel any pending/started handoff continuation for this
    // chat so the sweeper/retry path can never resume it after the user stop.
    const cancelled = await cancelHandoffContinuationsForChat(session.chatId).catch(() => 0);
    return nativeJson(
      { stopped: true, ...(cancelled > 0 ? { continuationCancelled: true } : {}) },
      200,
    );
  } catch (error) {
    return toNativeErrorResponse(error, "native-agent-stop");
  }
}
