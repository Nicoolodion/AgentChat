import { NativeApiError } from "@native-protocol";
import { prisma } from "@/lib/prisma";
import { toNativeArtifact, toNativeSessionInfo } from "@/lib/native/cloud-mode";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { nativeError, nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/agent/sessions/:sessionId — status, tool calls, artifacts. */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { sessionId } = await context.params;
    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: {
        chat: true,
        toolCalls: { orderBy: { createdAt: "asc" } },
        artifacts: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!session || session.userId !== guard.ctx.auth.userId) {
      return nativeError("session_not_found", "Session not found.", 404);
    }
    const block = await getChatWriteBlock(session.chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });
    return nativeJson(
      {
        session: toNativeSessionInfo(session, session.chatId),
        toolCalls: session.toolCalls.map((call) => ({
          id: call.id,
          toolCallId: call.id,
          toolName: call.toolName,
          status: call.status,
          arguments: call.arguments,
          result: call.result,
          error: call.error,
          durationMs: call.durationMs,
          createdAt: call.createdAt.toISOString(),
          completedAt: call.completedAt ? call.completedAt.toISOString() : null,
        })),
        artifacts: session.artifacts.map(toNativeArtifact),
      },
      200,
    );
  } catch (error) {
    return toNativeErrorResponse(error, "native-agent-session");
  }
}
