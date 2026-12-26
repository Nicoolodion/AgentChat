import { z } from "zod";

import { NativeApiError, type NativeErrorCode } from "@native-protocol";
import {
  AgentTurnError,
  beginAgentSessionTurn,
  runPreparedAgentTurn,
} from "@/lib/agent/agent-turn-service";
import { normalizeNativeAgentEvent } from "@/lib/native/cloud-mode";
import { nativeError, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { safeCloseStream, sseResponseHeaders, writeSseSync } from "@/lib/native/sse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const executeSchema = z
  .object({
    message: z.string().min(1).max(20_000),
    attachments: z.array(z.string().min(8).max(64)).max(40).optional(),
  })
  .strict();

/**
 * POST /api/native/v1/agent/sessions/:sessionId/execute
 * SSE normalized agent turn over the shared agent-turn service.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const parsed = executeSchema.safeParse(await readNativeJson(request, 1024 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", "Invalid request body.", 400);
    }
    const { sessionId } = await context.params;

    let prepared: Awaited<ReturnType<typeof beginAgentSessionTurn>>;
    try {
      prepared = await beginAgentSessionTurn({
        userId: ctx.auth.userId,
        userKey: ctx.auth.userKey,
        sessionId,
        message: parsed.data.message,
        attachments: parsed.data.attachments,
        isAdmin: ctx.isAdmin,
      });
    } catch (error) {
      if (error instanceof AgentTurnError) {
        throw new NativeApiError(error.code as NativeErrorCode, error.message, error.status, {
          details: error.details,
        });
      }
      throw error;
    }

    const stream = new ReadableStream({
      start(controller) {
        void (async () => {
          try {
            await runPreparedAgentTurn(prepared, (event, data) => {
              const normalized = normalizeNativeAgentEvent(event, data, prepared.chatId);
              writeSseSync(controller, normalized.type, normalized.data);
            });
          } catch (error) {
            writeSseSync(controller, "error", {
              message: error instanceof Error ? error.message : "Agent execution failed",
            });
          } finally {
            safeCloseStream(controller);
          }
        })();
      },
    });
    return new Response(stream, { headers: sseResponseHeaders() });
  } catch (error) {
    return toNativeErrorResponse(error, "native-agent-execute");
  }
}
