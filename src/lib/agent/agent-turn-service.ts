/**
 * Shared agent-turn service.
 *
 * Extracted from `/api/agent/sessions/[sessionId]/execute` so the cookie web
 * route and the bearer native cloud-mode routes run the exact same
 * claim/attachment/persist/cleanup flow and emit identical SSE event names.
 */
import { appendMessageToChat, getChatByIdForUser, getConversationForModel } from "@/lib/chat-store";
import { getAttachmentForUser } from "@/lib/attachments";
import { createHostWorkspace } from "@/lib/agent/workspace";
import { sandboxFileWrite } from "@/lib/agent/sandbox";
import { toClientSession } from "@/lib/agent/session-view";
import type { AgentSseEvent } from "@/lib/agent/types";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import {
  activeAgents,
  agentSignals,
  claimAgentSessionForRun,
  clearGracefulStop,
} from "@/lib/agent/runner-store";
import { endLiveRun } from "@/lib/agent/live-state";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";
import { prisma } from "@/lib/prisma";

import { getChatWriteBlock } from "@/lib/native/ownership";

export class AgentTurnError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = "AgentTurnError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export type AgentTurnEmitter = (event: string, data: unknown) => void;

export type PreparedAgentTurn = {
  sessionId: string;
  chatId: string;
  model: string;
  userId: string;
  userKey: Buffer;
  isAdmin: boolean;
  message: string;
  priorConversation: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  sessionFallback: {
    id: string;
    chatId: string;
    userId: string;
    status: string;
    createdAt: Date;
    updatedAt: Date;
    [key: string]: unknown;
  };
};

function mapArtifacts(
  artifacts: Array<{
    id: string;
    sessionId: string;
    fileName: string;
    mimeType: string;
    size: number;
    kind: string;
    storagePath: string;
    description: string | null;
    createdAt: Date;
  }>,
) {
  return artifacts.map((a) => ({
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
}

/**
 * Validate + claim + prepare an agent turn BEFORE opening an SSE stream, so
 * guard failures (409 already running, 409 chat owned by desktop, 403 model)
 * remain normal JSON responses. On any failure the claim is released.
 */
export async function beginAgentSessionTurn(input: {
  userId: string;
  userKey: Buffer;
  sessionId: string;
  message: string;
  attachments?: string[];
  isAdmin: boolean;
}): Promise<PreparedAgentTurn> {
  const { userId, userKey, sessionId, message, attachments, isAdmin } = input;

  const sessionRow = await prisma.agentSession.findUnique({ where: { id: sessionId } });
  if (!sessionRow) throw new AgentTurnError("session_not_found", "Session not found", 404);
  if (sessionRow.userId !== userId) throw new AgentTurnError("forbidden", "Access denied", 403);

  const chat = await getChatByIdForUser(userId, sessionRow.chatId);
  if (!chat) throw new AgentTurnError("chat_not_found", "Chat not found", 404);
  const block = await getChatWriteBlock(chat);
  if (block) throw new AgentTurnError(block.code, block.message, block.status, block.details);
  if (!isModelAllowedForViewer(normalizeDefaultModel(chat.model), isAdmin)) {
    throw new AgentTurnError(
      "model_not_allowed",
      "This model is not available to your account.",
      403,
    );
  }

  const claim = await claimAgentSessionForRun(sessionId);
  if (!claim.claimed) {
    throw new AgentTurnError(
      claim.reason === "not_found" ? "session_not_found" : "run_active",
      claim.reason === "not_found" ? "Session not found" : "Session is already running",
      409,
    );
  }

  const releaseClaim = async () => {
    await prisma.agentSession
      .update({ where: { id: sessionId }, data: { status: "idle" } })
      .catch(() => undefined);
  };

  try {
    await createHostWorkspace(sessionId).catch(() => undefined);

    if (attachments && attachments.length > 0) {
      for (const attachmentId of attachments) {
        try {
          const { meta, bytes } = await getAttachmentForUser({
            userId,
            userKey,
            attachmentId,
          });
          await sandboxFileWrite(
            sessionId,
            `upload/${meta.fileName}`,
            bytes.toString("base64"),
            "base64",
          );
        } catch (attachErr) {
          console.error("[Agent Attachment Copy Error]", attachErr);
        }
      }
    }

    let priorConversation: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    try {
      priorConversation = await getConversationForModel({
        userId,
        chatId: chat.id,
        userKey,
        maxMessages: 30,
      });
      await appendMessageToChat({
        chatId: chat.id,
        role: "user",
        content: message,
        userKey,
      });
    } catch (setupErr) {
      console.error("[Agent Setup Error]", setupErr);
      throw new AgentTurnError("internal_error", "Failed to start agent run", 500);
    }

    return {
      sessionId,
      chatId: chat.id,
      model: chat.model,
      userId,
      userKey,
      isAdmin,
      message,
      priorConversation,
      sessionFallback: sessionRow as unknown as PreparedAgentTurn["sessionFallback"],
    };
  } catch (error) {
    await releaseClaim();
    throw error;
  }
}

/** Run a prepared turn, streaming orchestrator events via `onEvent`. */
export async function runPreparedAgentTurn(
  turn: PreparedAgentTurn,
  onEvent: AgentTurnEmitter,
  options: { allowUserQuestions?: boolean } = {},
): Promise<void> {
  const { sessionId, chatId, model, userKey, isAdmin, message, priorConversation, sessionFallback } =
    turn;
  let completionResult: Awaited<ReturnType<typeof runAgentExecution>> | null = null;
  const ac = new AbortController();
  activeAgents.set(sessionId, ac);
  agentSignals.set(sessionId, ac);

  try {
    completionResult = await runAgentExecution({
      sessionId,
      providerSessionId: chatId,
      userMessage: message,
      priorConversation,
      model,
      sendEvent: (event: AgentSseEvent) => onEvent(event.type, event.data),
      signal: ac.signal,
      viewerIsAdmin: isAdmin,
      allowUserQuestions: options.allowUserQuestions ?? false,
    });

    let assistantMessage;
    try {
      assistantMessage = await appendMessageToChat({
        chatId,
        role: "assistant",
        content: completionResult.content,
        reasoning: completionResult.reasoning,
        userKey,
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
      onEvent("error", { message: "Failed to save response." });
    }

    const artifacts = await prisma.agentArtifact.findMany({ where: { sessionId } });
    const updatedSession = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    onEvent("done", {
      session: updatedSession ? toClientSession(updatedSession) : updatedSession,
      artifacts: mapArtifacts(artifacts),
      meta: {
        totalToolCalls: completionResult.toolCallsCount,
        totalDurationMs: completionResult.runDurationMs ?? 0,
      },
      assistantMessage: assistantMessage ?? undefined,
    });
  } catch (error) {
    const partialArtifacts = await prisma.agentArtifact
      .findMany({ where: { sessionId } })
      .catch(() => []);
    const artifactsPayload = mapArtifacts(partialArtifacts);
    if ((error as Error).name === "AbortError") {
      await prisma.agentSession.update({
        where: { id: sessionId },
        data: { status: "idle", errorMessage: "Stopped by user", completedAt: new Date() },
      });
      const finalSession = await prisma.agentSession
        .findUnique({ where: { id: sessionId } })
        .catch(() => null);
      onEvent("error", { message: "Stopped by user" });
      onEvent("done", {
        session: toClientSession(
          finalSession ??
            ({ ...sessionFallback, status: "idle", errorMessage: "Stopped by user", completedAt: new Date() } as never),
        ),
        artifacts: artifactsPayload,
        meta: {
          totalToolCalls: completionResult?.toolCallsCount ?? 0,
          totalDurationMs: completionResult?.runDurationMs ?? 0,
        },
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
      onEvent("error", { message: "Agent execution failed" });
      onEvent("done", {
        session: toClientSession(
          finalSession ??
            ({ ...sessionFallback, status: "idle", errorMessage: "Stopped by user", completedAt: new Date() } as never),
        ),
        artifacts: artifactsPayload,
        meta: {
          totalToolCalls: completionResult?.toolCallsCount ?? 0,
          totalDurationMs: completionResult?.runDurationMs ?? 0,
        },
      });
    }
  } finally {
    activeAgents.delete(sessionId);
    agentSignals.delete(sessionId);
    clearGracefulStop(sessionId);
    endLiveRun(sessionId);
  }
}

/** Convenience wrapper: begin + run (caller must NOT need pre-stream JSON errors). */
export async function runAgentSessionTurn(input: {
  userId: string;
  userKey: Buffer;
  sessionId: string;
  message: string;
  attachments?: string[];
  isAdmin: boolean;
  onEvent: AgentTurnEmitter;
}): Promise<void> {
  const turn = await beginAgentSessionTurn(input);
  await runPreparedAgentTurn(turn, input.onEvent);
}
