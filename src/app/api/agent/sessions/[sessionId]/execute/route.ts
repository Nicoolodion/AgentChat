import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { isAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { getChatByIdForUser, getConversationForModel, appendMessageToChat } from "@/lib/chat-store";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";
import { prisma } from "@/lib/prisma";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import type { AgentSseEvent } from "@/lib/agent/types";
import { getAttachmentForUser } from "@/lib/attachments";
import { createHostWorkspace } from "@/lib/agent/workspace";
import { sandboxFileWrite } from "@/lib/agent/sandbox";
import { toClientSession } from "@/lib/agent/session-view";
import { activeAgents, agentSignals, claimAgentSessionForRun, clearGracefulStop } from "@/lib/agent/runner-store";
import { endLiveRun } from "@/lib/agent/live-state";

const executeSchema = z.object({
  message: z.string().min(1).max(20_000),
  attachments: z.array(z.string().min(16).max(64)).max(40).optional(),
});

const encoder = new TextEncoder();

function sendSseEvent(
  controller: ReadableStreamDefaultController,
  event: string,
  data: unknown
) {
  // Backpressure-safe enqueue: when the client is slow (or the controller is
  // errored/closed) a synchronous enqueue throws, which would otherwise abort
  // a long-running agent turn mid-execution. Schedule the write on a microtask
  // when the queue is full, and swallow errors from a closed stream so the
  // orchestrator keeps making progress (its results are still persisted to the
  // DB and surfaced on refresh via the stream route).
  //
  // Terminal frames (done/error) are never deferred: they are sent right before
  // close(), so a microtask enqueue would land after close and be lost.
  const terminal = event === "done" || event === "error";
  try {
    const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (!terminal && controller.desiredSize !== null && controller.desiredSize <= 0) {
      void Promise.resolve().then(() => {
        try { controller.enqueue(encoded); } catch { /* stream closed */ }
      });
    } else {
      controller.enqueue(encoded);
    }
  } catch {
    /* controller closed — ignore */
  }
}

/** Close a response stream, ignoring the error a cancelled stream raises. */
function safeClose(controller: ReadableStreamDefaultController) {
  try {
    controller.close();
  } catch {
    /* already closed / cancelled by the client */
  }
}

/**
 * POST /api/agent/sessions/:sessionId/execute
 * SSE stream for agent execution.
 *
 * Before the agent runs, any user attachments referenced by ID are:
 *  1. Decrypted from the encrypted host data store
 *  2. Copied into the session's workspace upload/ directory on the host
 *  3. Visible inside the sandbox via the bind-mounted workspace volume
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
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    const isAdmin = isAdminIdentity(auth);

    const { sessionId } = await context.params;

    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) {
      return new Response(JSON.stringify({ error: "Session not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (session.userId !== auth.userId) {
      return new Response(JSON.stringify({ error: "Access denied" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    // ── Atomic session claim (shared across all launch entrypoints) ────────
    // Exactly one concurrent caller can transition idle/error/completed→thinking.
    // This replaces the old non-atomic `["thinking","executing"].includes`
    // status check that two intersecting requests could both pass.
    const claim = await claimAgentSessionForRun(sessionId);
    if (!claim.claimed) {
      const msg =
        claim.reason === "not_found" ? "Session not found" : "Session is already running";
      return new Response(JSON.stringify({ error: msg }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    }

    const parsed = executeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      // Release the claim we just took so a bad request doesn't lock the session.
      await prisma.agentSession.update({ where: { id: sessionId }, data: { status: "idle" } })
        .catch(() => undefined);
      return new Response(JSON.stringify({ error: "Invalid request body" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const { message, attachments } = parsed.data;

    // Any failure after the claim must release it, otherwise the session stays
    // "thinking" until the 15-minute sweeper runs.
    const releaseClaim = () =>
      prisma.agentSession
        .update({ where: { id: sessionId }, data: { status: "idle" } })
        .catch(() => undefined);

    const chat = await getChatByIdForUser(auth.userId, session.chatId);
    if (!chat) {
      await releaseClaim();
      return new Response(JSON.stringify({ error: "Chat not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!isModelAllowedForViewer(normalizeDefaultModel(chat.model), isAdmin)) {
      await releaseClaim();
      return new Response(JSON.stringify({ error: "This model is not available to your account." }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    // ── Ensure host workspace exists ────────────────────────────────────────
    await createHostWorkspace(sessionId).catch(() => undefined);

    // ── Copy decrypted attachments into workspace upload/ ───────────────────
    // The session workspace is owned by a per-session uid (mode 0700), so the
    // host process cannot write into it directly. Proxy through the sandbox
    // server, which drops to the session uid.
    if (attachments && attachments.length > 0) {
      for (const attachmentId of attachments) {
        try {
          const { meta, bytes } = await getAttachmentForUser({
            userId: auth.userId,
            userKey: auth.userKey,
            attachmentId,
          });

          await sandboxFileWrite(
            sessionId,
            `upload/${meta.fileName}`,
            bytes.toString("base64"),
            "base64"
          );
        } catch (attachErr) {
          console.error("[Agent Attachment Copy Error]", attachErr);
          // Continue execution — the agent may still work without this file
        }
      }
    }

    // Fetch history BEFORE persisting the new user message, otherwise
    // getConversationForModel includes it and the orchestrator appends the same
    // user turn again (the model sees the instruction twice).
    let priorConversation: Awaited<ReturnType<typeof getConversationForModel>>;
    try {
      priorConversation = await getConversationForModel({
        userId: auth.userId,
        chatId: chat.id,
        userKey: auth.userKey,
        maxMessages: 30,
      });

      // Persist user message
      await appendMessageToChat({
        chatId: chat.id,
        role: "user",
        content: message,
        userKey: auth.userKey,
      });
    } catch (setupErr) {
      console.error("[Agent Setup Error]", setupErr);
      await releaseClaim();
      return new Response(JSON.stringify({ error: "Failed to start agent run" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }

    const stream = new ReadableStream({
      async start(controller) {
        let completionResult: {
          content: string;
          reasoning?: string;
          toolCallsCount: number;
          runDurationMs?: number;
          usagePromptTokens?: number;
          usageCompletionTokens?: number;
          usageTotalTokens?: number;
          usageCachedTokens?: number;
          energyJoules?: number;
          energyKwh?: number;
          energyDurationSeconds?: number;
          providerModel?: string;
          ttftMs?: number;
          avgTokensPerSecond?: number;
        } | null = null;

        const ac = new AbortController();
        activeAgents.set(sessionId, ac);
        agentSignals.set(sessionId, ac);
        // NOTE: we intentionally do NOT abort the agent when the client (SSE)
        // disconnects. A browser page refresh / tab close aborts
        // `request.signal`, but the agent must keep running server-side so the
        // user can re-attach via /stream (refresh-safe sessions). Only the
        // explicit /stop route cancels by calling abort() on this controller.

        try {
          completionResult = await runAgentExecution({
            sessionId,
            providerSessionId: chat.id,
            userMessage: message,
            priorConversation,
            model: chat.model,
            sendEvent: (event: AgentSseEvent) => {
              sendSseEvent(controller, event.type, event.data);
            },
            signal: ac.signal,
            viewerIsAdmin: isAdmin,
            // This route always has a live browser on the stream, so the run
            // may pause on an ask_user question and continue when answered.
            allowUserQuestions: true,
          });

          // Persist assistant message
          let assistantMessage;
          try {
            assistantMessage = await appendMessageToChat({
              chatId: chat.id,
              role: "assistant",
              content: completionResult.content,
              reasoning: completionResult.reasoning,
              userKey: auth.userKey,
              usagePromptTokens: completionResult.usagePromptTokens,
              usageCompletionTokens: completionResult.usageCompletionTokens,
              usageTotalTokens: completionResult.usageTotalTokens,
              usageCachedTokens: completionResult.usageCachedTokens,
              energyJoules: completionResult.energyJoules,
              energyKwh: completionResult.energyKwh,
              energyDurationSeconds: completionResult.energyDurationSeconds,
              providerModel: completionResult.providerModel,
              ttftMs: completionResult.ttftMs,
              avgTokensPerSecond: completionResult.avgTokensPerSecond,
            });
          } catch (dbError) {
            console.error("[DB Write Error]", dbError);
            sendSseEvent(controller, "error", { message: "Failed to save response." });
          }

          const artifacts = await prisma.agentArtifact.findMany({
            where: { sessionId },
          });

          const updatedSession = await prisma.agentSession.findUnique({
            where: { id: sessionId },
          });

          sendSseEvent(controller, "done", {
            session: updatedSession ? toClientSession(updatedSession) : updatedSession,
            artifacts: artifacts.map((a) => ({
              id: a.id,
              sessionId: a.sessionId,
              fileName: a.fileName,
              mimeType: a.mimeType,
              size: a.size,
              kind: a.kind,
              storagePath: a.storagePath,
              description: a.description ?? undefined,
              createdAt: a.createdAt.toISOString(),
            })),
            meta: {
              totalToolCalls: completionResult.toolCallsCount,
              // Real wall-clock duration of the whole agent run, measured by the
              // orchestrator (runStartMs..return). Previously hardcoded to 0.
              totalDurationMs: completionResult.runDurationMs ?? 0,
            },
            assistantMessage: assistantMessage ?? undefined,
          });

          safeClose(controller);
        } catch (error) {
          // Surface the artifacts that were produced before the failure/stop so
          // the client's Artifacts panel is not wiped to empty on abort.
          const partialArtifacts = await prisma.agentArtifact
            .findMany({ where: { sessionId } })
            .catch(() => []);
          const artifactsPayload = partialArtifacts.map((a) => ({
            id: a.id,
            sessionId: a.sessionId,
            fileName: a.fileName,
            mimeType: a.mimeType,
            size: a.size,
            kind: a.kind,
            storagePath: a.storagePath,
            description: a.description ?? undefined,
            createdAt: a.createdAt.toISOString(),
          }));

          if ((error as Error).name === "AbortError") {
            await prisma.agentSession.update({
              where: { id: sessionId },
              data: { status: "idle", errorMessage: "Stopped by user", completedAt: new Date() },
            });
            const finalSession = await prisma.agentSession
              .findUnique({ where: { id: sessionId } })
              .catch(() => null);
            sendSseEvent(controller, "error", { message: "Stopped by user" });
            sendSseEvent(controller, "done", {
              session: toClientSession(finalSession ?? { ...session, status: "idle" }),
              artifacts: artifactsPayload,
              meta: { totalToolCalls: completionResult?.toolCallsCount ?? 0, totalDurationMs: completionResult?.runDurationMs ?? 0 },
            });
          } else {
            console.error("[Agent Execution Error]", error);
            const errMsg = error instanceof Error ? error.message : "Agent execution failed";
            await prisma.agentSession.update({
              where: { id: sessionId },
              data: { status: "error", errorMessage: errMsg, completedAt: new Date() },
            });
            const finalSession = await prisma.agentSession
              .findUnique({ where: { id: sessionId } })
              .catch(() => null);
            sendSseEvent(controller, "error", { message: "Agent execution failed" });
            sendSseEvent(controller, "done", {
              session: toClientSession(finalSession ?? { ...session, status: "error" }),
              artifacts: artifactsPayload,
              meta: { totalToolCalls: completionResult?.toolCallsCount ?? 0, totalDurationMs: completionResult?.runDurationMs ?? 0 },
            });
          }
          safeClose(controller);
        } finally {
          activeAgents.delete(sessionId);
          agentSignals.delete(sessionId);
          clearGracefulStop(sessionId);
          endLiveRun(sessionId);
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
  } catch (error) {
    console.error("[Agent Execute Route Error]", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}
