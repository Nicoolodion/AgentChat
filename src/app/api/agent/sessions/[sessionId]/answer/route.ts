import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { answerQuestion } from "@/lib/agent/ask-user";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";

const answerSchema = z.object({
  questionId: z.string().min(1).max(200),
  answers: z.array(z.string().min(1).max(2_000)).min(1).max(20),
});

/**
 * POST /api/agent/sessions/:sessionId/answer
 *
 * Resolve a pending ask_user question. The agent run is still open server-side;
 * this only delivers the user's choice to the waiting tool call.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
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
      select: { userId: true, chatId: true, chat: true },
    });
    if (!session || !session.chat) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (session.userId !== auth.userId) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const ownershipBlock = await getChatWriteBlock(session.chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    const parsed = answerSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const result = answerQuestion(
      sessionId,
      parsed.data.questionId,
      parsed.data.answers,
    );
    if (!result.ok) {
      const status =
        result.code === "invalid" ? 400 : result.code === "mismatch" ? 409 : 404;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }

    return NextResponse.json({
      ok: true,
      questionId: result.question.questionId,
      answers: result.answers,
    });
  } catch (error) {
    console.error("[Agent Answer Route Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
