import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { isAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import {
  AgentTurnError,
  beginAgentSessionTurn,
  runPreparedAgentTurn,
} from "@/lib/agent/agent-turn-service";

const executeSchema = z.object({
  message: z.string().min(1).max(20_000),
  attachments: z.array(z.string().min(16).max(64)).max(40).optional(),
});

const encoder = new TextEncoder();

function sendSseEvent(
  controller: ReadableStreamDefaultController,
  event: string,
  data: unknown,
) {
  // Backpressure-safe enqueue (see original route): non-terminal frames may be
  // deferred on a microtask; terminal frames are always enqueued immediately.
  const terminal = event === "done" || event === "error";
  try {
    const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (!terminal && controller.desiredSize !== null && controller.desiredSize <= 0) {
      void Promise.resolve().then(() => {
        try {
          controller.enqueue(encoded);
        } catch {
          /* stream closed */
        }
      });
    } else {
      controller.enqueue(encoded);
    }
  } catch {
    /* controller closed — ignore */
  }
}

function safeClose(controller: ReadableStreamDefaultController) {
  try {
    controller.close();
  } catch {
    /* already closed / cancelled by the client */
  }
}

function jsonError(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * POST /api/agent/sessions/:sessionId/execute
 * SSE stream for agent execution. Delegates to the shared agent-turn service
 * so native cloud-mode routes run the exact same flow.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const auth = await resolveAuthContext(request);
    if (!auth) return jsonError("unauthorized", "Unauthorized", 401);
    const isAdmin = isAdminIdentity(auth);

    const parsed = executeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError("invalid_request", "Invalid request body", 400);

    const { sessionId } = await context.params;

    let prepared: Awaited<ReturnType<typeof beginAgentSessionTurn>>;
    try {
      prepared = await beginAgentSessionTurn({
        userId: auth.userId,
        userKey: auth.userKey,
        sessionId,
        message: parsed.data.message,
        attachments: parsed.data.attachments,
        isAdmin,
      });
    } catch (error) {
      if (error instanceof AgentTurnError) {
        return jsonError(error.code, error.message, error.status);
      }
      throw error;
    }

    const stream = new ReadableStream({
      async start(controller) {
        try {
          await runPreparedAgentTurn(
            prepared,
            (event, data) => {
            sendSseEvent(controller, event, data);
          },
            { allowUserQuestions: true },
          );
        } catch (error) {
          console.error("[Agent Execute Route Error]", error);
          sendSseEvent(controller, "error", { message: "Agent execution failed" });
        } finally {
          safeClose(controller);
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    console.error("[Agent Execute Route Error]", error);
    return jsonError("internal_error", "Internal server error", 500);
  }
}
