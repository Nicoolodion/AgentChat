/**
 * POST /api/matrix/personas/[id]/chat — SSE streaming chat with a persona.
 * Body: { message: string }
 * Streams the same SSE event family as /api/chats/[chatId]/messages.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { getPersona } from "@/lib/matrix/personas";
import { buildPersonaInstructions } from "@/lib/matrix/personas";
import { PERSONA_TOOL_SCHEMAS, PERSONA_TOOL_PROMPT } from "@/lib/matrix/persona-memory";
import { resolveOwner } from "@/lib/matrix/modes";
import { appendMessageToChat, getConversationForModel } from "@/lib/chat-store";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import { claimAgentSessionForRun, agentSignals } from "@/lib/agent/runner-store";
import { normalizeDefaultModel } from "@/lib/providers";
import { effectiveMatrixModel, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import type { AgentSseEvent } from "@/lib/agent/types";

const schema = z.object({ message: z.string().min(1).max(20_000) });
const encoder = new TextEncoder();

function sendSseEvent(controller: ReadableStreamDefaultController, event: string, data: unknown) {
  try {
    controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  } catch {
    /* stream closed */
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  const auth = guard.auth;

  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  const { message } = parsed.data;

  // Resolve owner and build persona instructions.
  const owner = await resolveOwner();
  await reloadAppSettings();
  const model = normalizeDefaultModel(persona.model || effectiveMatrixModel());
  const customAgentInstructions = await buildPersonaInstructions(persona);

  // Claim the session (blocks concurrent runs).
  const claim = await claimAgentSessionForRun(persona.agentSessionId);
  if (!claim.claimed) {
    return NextResponse.json({ error: "Persona is already running — please wait." }, { status: 409 });
  }

  // Persist user message.
  await appendMessageToChat({
    chatId: persona.chatId,
    role: "user",
    content: message,
    userKey: owner.userKey,
  });

  const priorConversation = await getConversationForModel({
    userId: owner.userId,
    chatId: persona.chatId,
    userKey: owner.userKey,
    maxMessages: 30,
  });

  const stream = new ReadableStream({
    async start(controller) {
      const ac = new AbortController();
      agentSignals.set(persona.agentSessionId, ac);

      try {
        sendSseEvent(controller, "session", { session: { id: persona.agentSessionId, status: "thinking" } });

        // Post an "I'm on it" notice to Matrix for long-looking tasks.
        if (persona.roomId && env.MATRIX_HOMESERVER_URL) {
          const seemsLong = /search|research|analyze|generate|create|build|download|fetch|convert|write a|make a|find|compare|summarize/i.test(message);
          if (seemsLong) {
            const { sendNotice } = await import("@/lib/matrix/client");
            await sendNotice(persona.roomId, `On it — working on: "${message.slice(0, 100)}"`).catch(() => undefined);
          }
        }

        const completion = await runAgentExecution({
          sessionId: persona.agentSessionId,
          providerSessionId: persona.chatId,
          userMessage: message,
          priorConversation,
          model,
          sendEvent: (event: AgentSseEvent) => {
            sendSseEvent(controller, event.type, event.data);
          },
          signal: ac.signal,
          customAgentInstructions,
          extraToolSchemas: PERSONA_TOOL_SCHEMAS,
          extraPromptSection: PERSONA_TOOL_PROMPT,
        });

        let assistantMessage;
        try {
          assistantMessage = await appendMessageToChat({
            chatId: persona.chatId,
            role: "assistant",
            content: completion.content,
            reasoning: completion.reasoning,
            userKey: owner.userKey,
            usagePromptTokens: completion.usagePromptTokens,
            usageCompletionTokens: completion.usageCompletionTokens,
            usageTotalTokens: completion.usageTotalTokens,
            usageCachedTokens: completion.usageCachedTokens,
            energyJoules: completion.energyJoules,
            energyKwh: completion.energyKwh,
            energyDurationSeconds: completion.energyDurationSeconds,
            providerModel: completion.providerModel,
            ttftMs: completion.ttftMs,
            avgTokensPerSecond: completion.avgTokensPerSecond,
          });
        } catch (dbErr) {
          console.error("[Persona Chat] DB write error:", dbErr);
          sendSseEvent(controller, "error", { message: "Failed to save response." });
        }

        // Post to Matrix room (best-effort, but log errors).
        if (persona.roomId && env.MATRIX_HOMESERVER_URL) {
          const { sendText } = await import("@/lib/matrix/client");
          await sendText(persona.roomId, completion.content).catch((e: unknown) => {
            console.error(`[Persona Chat] Matrix sendText failed for ${persona.name}:`, e);
          });
        }

        sendSseEvent(controller, "done", {
          assistantMessage,
          meta: {
            totalToolCalls: completion.toolCallsCount,
            totalDurationMs: completion.runDurationMs ?? 0,
          },
        });
        controller.close();
      } catch (err) {
        const msg = (err as Error)?.name === "AbortError" ? "Stopped by user" : (err as Error)?.message ?? "Agent execution failed";
        sendSseEvent(controller, "error", { message: msg });
        sendSseEvent(controller, "done", { meta: { totalToolCalls: 0, totalDurationMs: 0 } });
        controller.close();
      } finally {
        agentSignals.delete(persona.agentSessionId);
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
