import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { agentSignals } from "@/lib/agent/runner-store";
import { requireCsrfHeader } from "@/lib/csrf";

/**
 * POST /api/agent/sessions/:sessionId/stop
 * Request the agent to stop gracefully (sets status to idle and aborts in-flight LLM calls).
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
