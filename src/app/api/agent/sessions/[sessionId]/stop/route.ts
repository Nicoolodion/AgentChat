import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { agentSignals, requestGracefulStop } from "@/lib/agent/runner-store";
import { requireCsrfHeader } from "@/lib/csrf";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";

/**
 * POST /api/agent/sessions/:sessionId/stop
 * Request the agent to stop gracefully (sets status to idle and aborts in-flight LLM calls).
 *
 * Body: { graceful?: boolean } — when true, the run stops after the
 * currently-executing tool finishes (at the next tool boundary) instead of
 * hard-aborting mid-tool.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> }
) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { sessionId } = await context.params;

    const session = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (session.userId !== auth.userId) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const chat = await prisma.chat.findUnique({ where: { id: session.chatId } });
    if (chat) {
      const ownershipBlock = await getChatWriteBlock(chat);
      if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);
    }

    // Optional graceful mode: finish the in-flight tool, then stop at the next
    // tool boundary. No hard abort — the orchestrator exits cleanly after the
    // current round of tool calls.
    let graceful = false;
    try {
      const body = (await request.json().catch(() => null)) as { graceful?: boolean } | null;
      graceful = body?.graceful === true;
    } catch {
      // No/empty body — hard stop as before.
    }
    if (graceful) {
      // Only arm a graceful stop when a run is actually active; arming it on an
      // idle session would poison the NEXT run after its first tool round.
      if (agentSignals.has(sessionId)) {
        requestGracefulStop(sessionId);
        return NextResponse.json({ stopped: true, graceful: true });
      }
      return NextResponse.json({ stopped: false, graceful: true });
    }

    // Abort the in-flight LLM stream if any. The orchestrator's own abort
    // branch is the single source of truth for the final session status
    // (idle + "[Session stopped by user.]" notice + running-tool cleanup), so
    // we do NOT set the session status here — that would race the
    // orchestrator and double-write / clobber the persisted assistant message.
    const ac = agentSignals.get(sessionId);
    if (ac) {
      ac.abort();
      // Don't delete from agentSignals here: the orchestrator's finally block
      // owns cleanup. Deleting early would let a concurrent launch re-claim.
    }

    // Mark any "running" tool calls as cancelled immediately so the client UI
    // reflects the stop without waiting for the orchestrator's abort branch
    // (which may be blocked on an in-flight LLM stream that hasn't yet
    // honoured the abort). Idempotent with the orchestrator's own cleanup.
    await prisma.agentToolCall.updateMany({
      where: { sessionId, status: "running" },
      data: { status: "error", error: "Cancelled (session stopped)" },
    }).catch(() => undefined);

    return NextResponse.json({ stopped: true });
  } catch (error) {
    console.error("[Agent Stop Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
