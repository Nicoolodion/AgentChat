import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { deleteHostWorkspace } from "@/lib/agent/workspace";
import { agentSignals } from "@/lib/agent/runner-store";
import { getPendingQuestion } from "@/lib/agent/ask-user";
import { toClientSession } from "@/lib/agent/session-view";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";

const patchSchema = z.object({
  status: z.enum(["idle", "completed", "error"]).optional(),
});

function notFound() {
  return NextResponse.json({ error: "Session not found" }, { status: 404 });
}

function forbidden() {
  return NextResponse.json({ error: "Access denied" }, { status: 403 });
}

/**
 * GET /api/agent/sessions/:sessionId
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> }
) {
  try {
    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { sessionId } = await context.params;

    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: { select: { nativeStaging: true } } },
    });
    if (!session) return notFound();
    if (session.userId !== auth.userId) return forbidden();
    // Hidden staging workspaces never surface through user-facing session routes.
    if (!session.chat || session.chat.nativeStaging) return notFound();

    const toolCalls = await prisma.agentToolCall.findMany({
      where: { sessionId },
      orderBy: { createdAt: "asc" },
    });

    const artifacts = await prisma.agentArtifact.findMany({
      where: { sessionId },
      orderBy: { createdAt: "asc" },
    });

    return NextResponse.json({
      session: toClientSession(session),
      toolCalls,
      artifacts,
      // Survives a refresh: the client can re-render the question card even if
      // the original SSE stream is gone.
      pendingQuestion: getPendingQuestion(sessionId),
    });
  } catch (error) {
    console.error("[Agent Session GET Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/agent/sessions/:sessionId
 */
export async function DELETE(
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

    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: true },
    });
    if (!session) return notFound();
    if (session.userId !== auth.userId) return forbidden();
    if (!session.chat) return notFound();
    const ownershipBlock = await getChatWriteBlock(session.chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    const ac = agentSignals.get(sessionId);
    if (ac) {
      ac.abort();
      agentSignals.delete(sessionId);
    }

    await deleteHostWorkspace(session.id).catch((cleanupErr: unknown) => {
      console.error("[Agent Workspace Cleanup Error]", cleanupErr);
    });

    await prisma.agentSession.update({
      where: { id: sessionId },
      data: {
        status: "completed",
        completedAt: new Date(),
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[Agent Session DELETE Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PATCH /api/agent/sessions/:sessionId
 */
export async function PATCH(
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

    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: true },
    });
    if (!session) return notFound();
    if (session.userId !== auth.userId) return forbidden();
    if (!session.chat) return notFound();
    const ownershipBlock = await getChatWriteBlock(session.chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    if (agentSignals.has(sessionId)) {
      return NextResponse.json(
        { error: "Agent is currently running for this session." },
        { status: 409 }
      );
    }

    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const updateData: Partial<{ status: string; completedAt: Date | null }> = {};
    if (parsed.data.status) {
      updateData.status = parsed.data.status;
      if (parsed.data.status === "completed" || parsed.data.status === "error") {
        updateData.completedAt = new Date();
      } else if (parsed.data.status === "idle") {
        updateData.completedAt = null;
      }
    }

    const updated = await prisma.agentSession.update({
      where: { id: sessionId },
      data: updateData,
    });

    return NextResponse.json({ session: toClientSession(updated) });
  } catch (error) {
    console.error("[Agent Session PATCH Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
