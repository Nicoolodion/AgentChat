/**
 * Shared agent-turn service.
 *
 * Extracted from `/api/agent/sessions/[sessionId]/execute` so the cookie web
 * route and the bearer native cloud-mode routes run the exact same
 * claim/attachment/persist/cleanup flow and emit identical SSE event names.
 */
import {
  appendMessageToChat,
  getChatByIdForUser,
  getConversationForModel,
  updateChatSettingsForUser,
} from "@/lib/chat-store";
import {
  appendAttachmentSummaryToMessage,
  AttachmentError,
  getAttachmentForUser,
  type PreparedAttachment,
} from "@/lib/attachments";
import {
  encodeUserAttachmentsPayload,
  type ChatMessage,
  type ChatToolCall,
  type MessageAttachmentRef,
  type MessageSegment,
} from "@/lib/chat-types";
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
import {
  generateChatTitle,
  isModelAllowedForViewer,
  isPlaceholderChatTitle,
  lookupCachedModel,
  normalizeDefaultModel,
} from "@/lib/providers";
import { getAppSettings } from "@/lib/app-settings";
import { decryptString } from "@/lib/crypto";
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
  /** True when there was no earlier user turn before this one. */
  isFirstExchange: boolean;
  /** Data-URL images attached to this turn (for multimodal models). */
  userImages?: string[];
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

/**
 * Collects ordered content/reasoning segments and tool-call state from the
 * orchestrator's SSE events. Used both to persist the final assistant message
 * (segments + toolCalls with arguments/output) and to salvage partial output
 * when a run is stopped mid-stream.
 */
export type AgentTurnCollector = {
  handle(event: AgentSseEvent): void;
  flush(): void;
  getContent(): string;
  getReasoning(): string;
  getContentSegments(): MessageSegment[];
  getReasoningSegments(): MessageSegment[];
  getToolCalls(): ChatToolCall[];
};

export function createAgentTurnEventCollector(): AgentTurnCollector {
  let content = "";
  let reasoning = "";
  const contentSegments: MessageSegment[] = [];
  const reasoningSegments: MessageSegment[] = [];
  let currentContentSeg = "";
  let currentReasoningSeg = "";
  let startedToolCount = 0;
  const toolCallMap = new Map<string, ChatToolCall>();
  const toolOutputMap = new Map<string, string>();

  const flush = () => {
    if (currentReasoningSeg.trim().length > 0) {
      reasoningSegments.push({ text: currentReasoningSeg, beforeToolIndex: startedToolCount });
    }
    if (currentContentSeg.trim().length > 0) {
      contentSegments.push({ text: currentContentSeg, beforeToolIndex: startedToolCount });
    }
    currentReasoningSeg = "";
    currentContentSeg = "";
  };

  const handle = (event: AgentSseEvent) => {
    switch (event.type) {
      case "content": {
        const text = (event.data as { text?: string }).text ?? "";
        if (!text) break;
        content += text;
        currentContentSeg += text;
        break;
      }
      case "reasoning": {
        const text = (event.data as { text?: string }).text ?? "";
        if (!text) break;
        reasoning += text;
        currentReasoningSeg += text;
        break;
      }
      case "tool_start": {
        flush();
        const d = event.data as {
          toolCallId?: string;
          toolName?: string;
          arguments?: Record<string, unknown>;
        };
        const toolCallId = d.toolCallId ?? `tc-${Date.now()}`;
        toolCallMap.set(toolCallId, {
          toolCallId,
          toolName: d.toolName ?? "unknown",
          status: "running",
          arguments: d.arguments,
        });
        startedToolCount++;
        break;
      }
      case "tool_output": {
        const d = event.data as { toolCallId?: string; output?: string };
        const toolCallId = d.toolCallId ?? "";
        if (!toolCallId) break;
        const next = (toolOutputMap.get(toolCallId) ?? "") + (d.output ?? "");
        toolOutputMap.set(toolCallId, next);
        const existing = toolCallMap.get(toolCallId);
        if (existing) existing.output = next;
        break;
      }
      case "tool_done": {
        const d = event.data as {
          toolCallId?: string;
          toolName?: string;
          ok?: boolean;
          durationMs?: number;
          error?: string;
        };
        const toolCallId = d.toolCallId ?? "";
        const existing = toolCallMap.get(toolCallId);
        const output = toolOutputMap.get(toolCallId);
        if (existing) {
          existing.status = d.ok ? "success" : "error";
          existing.durationMs = d.durationMs;
          if (output !== undefined) existing.output = output;
          if (d.error) existing.error = d.error;
        } else if (d.toolName) {
          toolCallMap.set(toolCallId, {
            toolCallId,
            toolName: d.toolName,
            status: d.ok ? "success" : "error",
            durationMs: d.durationMs,
            output,
            error: d.error,
          });
        }
        break;
      }
      case "retry_marker": {
        const d = event.data as { contentTruncatedTo?: number };
        if (typeof d.contentTruncatedTo === "number") {
          content = content.slice(0, Math.max(0, d.contentTruncatedTo));
          // The orchestrator truncates its current content segment and emits a
          // retry marker; mirror it so partial fallback never keeps rolled-back
          // text.
          currentContentSeg = "";
          const last = contentSegments[contentSegments.length - 1];
          if (last && content.length < last.text.length) {
            contentSegments.pop();
          }
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    handle,
    flush,
    getContent: () => content,
    getReasoning: () => reasoning,
    getContentSegments: () => contentSegments,
    getReasoningSegments: () => reasoningSegments,
    getToolCalls: () => Array.from(toolCallMap.values()),
  };
}

const TITLE_TIMEOUT_MS = 20_000;

function generateTitleWithTimeout(input: Parameters<typeof generateChatTitle>[0]): Promise<string> {
  return Promise.race([
    generateChatTitle(input).catch(() => ""),
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(""), TITLE_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    }),
  ]);
}

/**
 * Shared first-exchange title generation for agent turns, tasks and handoff
 * continuations. Only overwrites a placeholder title by default (so a chat the
 * user renamed is never clobbered); `force` preserves the old task behavior of
 * replacing the prompt-derived initial title with a generated one.
 */
export async function maybeAutoGenerateChatTitle(input: {
  userId: string;
  chatId: string;
  userKey: Buffer;
  userMessage: string;
  assistantMessage: string;
  chatModel?: string;
  viewerIsAdmin: boolean;
  providerSessionId?: string;
  titleModel?: string;
  force?: boolean;
  emit?: (event: string, data: unknown) => void;
}): Promise<string | undefined> {
  const chat = await prisma.chat
    .findUnique({ where: { id: input.chatId }, select: { encryptedTitle: true } })
    .catch(() => null);
  if (!chat) return undefined;
  if (!input.force) {
    let currentTitle = "";
    try {
      currentTitle = decryptString(chat.encryptedTitle, input.userKey);
    } catch {
      return undefined;
    }
    if (!isPlaceholderChatTitle(currentTitle)) return undefined;
  }

  const settings = getAppSettings();
  const allowed = (candidate: string | undefined): string | undefined => {
    const normalized = candidate ? normalizeDefaultModel(candidate) : "";
    if (!normalized) return undefined;
    return isModelAllowedForViewer(normalized, input.viewerIsAdmin) ? normalized : undefined;
  };
  const primary = allowed(input.titleModel ?? settings.models.title) ?? allowed(input.chatModel);
  const fallback = allowed(input.chatModel) ?? allowed(settings.models.default);
  if (!primary && !fallback) return undefined;

  const title = await generateTitleWithTimeout({
    userMessage: input.userMessage,
    assistantMessage: input.assistantMessage,
    model: primary,
    fallbackModel: fallback,
    viewerIsAdmin: input.viewerIsAdmin,
    providerSessionId: input.providerSessionId,
  });
  if (!title || isPlaceholderChatTitle(title)) return undefined;

  await updateChatSettingsForUser({
    userId: input.userId,
    chatId: input.chatId,
    userKey: input.userKey,
    title,
  }).catch(() => undefined);
  input.emit?.("title", { title });
  return title;
}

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

function mapCompletionUsage(
  result: Awaited<ReturnType<typeof runAgentExecution>> | null,
): Record<string, unknown> | undefined {
  if (!result) return undefined;
  const usage: Record<string, unknown> = {};
  if (result.usagePromptTokens !== undefined) usage.promptTokens = result.usagePromptTokens;
  if (result.usageCompletionTokens !== undefined) usage.completionTokens = result.usageCompletionTokens;
  if (result.usageTotalTokens !== undefined) usage.totalTokens = result.usageTotalTokens;
  if (result.usageCachedTokens !== undefined) usage.cachedTokens = result.usageCachedTokens;
  if (result.energyJoules !== undefined) usage.energyJoules = result.energyJoules;
  if (result.energyKwh !== undefined) usage.energyKwh = result.energyKwh;
  if (result.energyDurationSeconds !== undefined) {
    usage.energyDurationSeconds = result.energyDurationSeconds;
  }
  if (result.providerModel) usage.providerModel = result.providerModel;
  if (result.ttftMs !== undefined) usage.ttftMs = result.ttftMs;
  if (result.avgTokensPerSecond !== undefined) usage.avgTokensPerSecond = result.avgTokensPerSecond;
  return Object.keys(usage).length > 0 ? usage : undefined;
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

    const preparedAttachments: PreparedAttachment[] = [];
    const userImages: string[] = [];
    if (attachments && attachments.length > 0) {
      for (const attachmentId of attachments) {
        let meta: Awaited<ReturnType<typeof getAttachmentForUser>>["meta"];
        let bytes: Buffer;
        try {
          ({ meta, bytes } = await getAttachmentForUser({
            userId,
            userKey,
            attachmentId,
          }));
        } catch (attachErr) {
          console.error("[Agent Attachment Load Error]", attachmentId, attachErr);
          const status = attachErr instanceof AttachmentError ? attachErr.statusCode : 400;
          const code =
            status === 404 ? "not_found" : status === 413 ? "payload_too_large" : "invalid_request";
          throw new AgentTurnError(
            code,
            attachErr instanceof Error ? attachErr.message : "Attachment could not be loaded.",
            status,
            { attachmentId },
          );
        }
        try {
          await sandboxFileWrite(
            sessionId,
            `upload/${meta.fileName}`,
            bytes.toString("base64"),
            "base64",
          );
        } catch (stageErr) {
          console.error("[Agent Attachment Stage Error]", attachmentId, meta.fileName, stageErr);
          throw new AgentTurnError(
            "internal_error",
            `Failed to stage attachment "${meta.fileName}" in the session workspace.`,
            500,
            { attachmentId, fileName: meta.fileName },
          );
        }
        preparedAttachments.push({
          id: meta.id,
          fileName: meta.fileName,
          mimeType: meta.mimeType,
          size: meta.size,
          kind: meta.kind,
          images:
            meta.kind === "image"
              ? [{ label: meta.fileName, mimeType: meta.mimeType, buffer: bytes }]
              : [],
        });
        if (meta.kind === "image" && /^image\/(png|jpe?g|webp|gif)$/i.test(meta.mimeType)) {
          userImages.push(`data:${meta.mimeType};base64,${bytes.toString("base64")}`);
        }
      }
    }

    const attachmentRefs: MessageAttachmentRef[] = preparedAttachments.map((attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind,
    }));
    const persistedUserContent = appendAttachmentSummaryToMessage(message, preparedAttachments);

    let priorConversation: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    let isFirstExchange = false;
    try {
      priorConversation = await getConversationForModel({
        userId,
        chatId: chat.id,
        userKey,
        maxMessages: 30,
      });
      isFirstExchange = priorConversation.filter((m) => m.role === "user").length === 0;
      await appendMessageToChat({
        chatId: chat.id,
        role: "user",
        content: persistedUserContent,
        toolPayload: attachmentRefs.length
          ? encodeUserAttachmentsPayload(attachmentRefs)
          : undefined,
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
      isFirstExchange,
      ...(userImages.length > 0 ? { userImages } : {}),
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
  const collector = createAgentTurnEventCollector();
  // Reuse a pre-registered controller (e.g. stop/focus coordination) instead of
  // overwriting it; stop signals must reach the run that is actually executing.
  const existingAc = agentSignals.get(sessionId);
  const ac = existingAc ?? new AbortController();
  if (!existingAc) {
    agentSignals.set(sessionId, ac);
  }
  activeAgents.set(sessionId, ac);

  const emitEvent = (event: string, data: unknown) => {
    onEvent(event, data);
  };
  const sendEvent = (event: AgentSseEvent) => {
    collector.handle(event);
    onEvent(event.type, event.data);
  };

  const persistPartial = async (fromResult: boolean): Promise<ChatMessage | undefined> => {
    collector.flush();
    const rawContent = fromResult && completionResult ? completionResult.content : collector.getContent();
    const reasoning =
      fromResult && completionResult ? completionResult.reasoning : collector.getReasoning() || undefined;
    const contentSegments =
      (fromResult && completionResult ? completionResult.contentSegments : undefined) ??
      collector.getContentSegments();
    const reasoningSegments =
      (fromResult && completionResult ? completionResult.reasoningSegments : undefined) ??
      collector.getReasoningSegments();
    const toolCalls = collector.getToolCalls();
    const meaningfulContent = rawContent
      .replace(/\n*\s*\[Session stopped by user\.\]\s*$/i, "")
      .trim();
    const hasPartial =
      meaningfulContent.length > 0 ||
      Boolean(reasoning && reasoning.trim().length > 0) ||
      toolCalls.length > 0;
    if (!hasPartial) return undefined;
    try {
      return await appendMessageToChat({
        chatId,
        role: "assistant",
        content: meaningfulContent.length > 0 ? rawContent : "",
        reasoning,
        reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
        contentSegments: contentSegments.length ? contentSegments : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        userKey,
        usagePromptTokens: completionResult?.usagePromptTokens,
        usageCompletionTokens: completionResult?.usageCompletionTokens,
        usageTotalTokens: completionResult?.usageTotalTokens,
        usageCachedTokens: completionResult?.usageCachedTokens,
        energyJoules: completionResult?.energyJoules,
        energyKwh: completionResult?.energyKwh,
        energyDurationSeconds: completionResult?.energyDurationSeconds,
        providerModel: completionResult?.providerModel,
        ttftMs: completionResult?.ttftMs,
        avgTokensPerSecond: completionResult?.avgTokensPerSecond,
      });
    } catch (dbError) {
      console.error("[DB Write Error]", dbError);
      emitEvent("error", { message: "Failed to save partial response." });
      return undefined;
    }
  };

  // Only attach image parts when the catalog does not reject vision; files
  // are staged + summarized either way so image_analyze still works.
  const modelCaps = lookupCachedModel(normalizeDefaultModel(model));
  const userImages =
    modelCaps?.supportsVision === false ? undefined : turn.userImages;

  try {
    completionResult = await runAgentExecution({
      sessionId,
      providerSessionId: chatId,
      userMessage: message,
      priorConversation,
      model,
      sendEvent,
      signal: ac.signal,
      viewerIsAdmin: isAdmin,
      allowUserQuestions: options.allowUserQuestions ?? false,
      ...(userImages ? { userImages } : {}),
    });

    if (ac.signal.aborted) {
      // The orchestrator returns normally when a stop lands between turns.
      // Persist only real partial output (never a bare "stopped" placeholder).
      const partialMessage = await persistPartial(true);
      const artifacts = await prisma.agentArtifact
        .findMany({ where: { sessionId } })
        .catch(() => []);
      await prisma.agentSession
        .update({
          where: { id: sessionId },
          data: { status: "idle", errorMessage: "Stopped by user", completedAt: new Date() },
        })
        .catch(() => undefined);
      const finalSession = await prisma.agentSession
        .findUnique({ where: { id: sessionId } })
        .catch(() => null);
      emitEvent("error", { message: "Stopped by user" });
      emitEvent("done", {
        session: toClientSession(
          finalSession ??
            ({ ...sessionFallback, status: "idle", errorMessage: "Stopped by user", completedAt: new Date() } as never),
        ),
        artifacts: mapArtifacts(artifacts),
        meta: {
          totalToolCalls: completionResult?.toolCallsCount ?? collector.getToolCalls().length,
          totalDurationMs: completionResult?.runDurationMs ?? 0,
        },
        ...(partialMessage ? { assistantMessage: partialMessage } : {}),
        usage: mapCompletionUsage(completionResult),
        finishReason: completionResult?.finishReason,
        zdrFallback: completionResult?.zdrFallback,
      });
      if (model) {
        await maybeAutoGenerateChatTitle({
          userId: turn.userId,
          chatId,
          userKey,
          userMessage: message,
          assistantMessage: completionResult?.content ?? collector.getContent(),
          chatModel: model,
          viewerIsAdmin: isAdmin,
          providerSessionId: chatId,
          emit: emitEvent,
        }).catch(() => undefined);
      }
      return;
    }

    collector.flush();
    const contentSegments =
      completionResult.contentSegments ?? collector.getContentSegments();
    const reasoningSegments =
      completionResult.reasoningSegments ?? collector.getReasoningSegments();
    const toolCalls = collector.getToolCalls();
    let assistantMessage: ChatMessage | undefined;
    try {
      assistantMessage = await appendMessageToChat({
        chatId,
        role: "assistant",
        content: completionResult.content,
        reasoning: completionResult.reasoning,
        reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
        contentSegments: contentSegments.length ? contentSegments : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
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
      emitEvent("error", { message: "Failed to save response." });
    }

    const artifacts = await prisma.agentArtifact.findMany({ where: { sessionId } });
    const updatedSession = await prisma.agentSession.findUnique({ where: { id: sessionId } });
    emitEvent("done", {
      session: updatedSession ? toClientSession(updatedSession) : updatedSession,
      artifacts: mapArtifacts(artifacts),
      meta: {
        totalToolCalls: completionResult.toolCallsCount,
        totalDurationMs: completionResult.runDurationMs ?? 0,
      },
      assistantMessage: assistantMessage ?? undefined,
      usage: mapCompletionUsage(completionResult),
      finishReason: completionResult.finishReason,
      zdrFallback: completionResult.zdrFallback,
    });

    await maybeAutoGenerateChatTitle({
        userId: turn.userId,
        chatId,
        userKey,
        userMessage: message,
        assistantMessage: completionResult.content,
        chatModel: model,
        viewerIsAdmin: isAdmin,
        providerSessionId: chatId,
        emit: emitEvent,
      }).catch(() => undefined);
  } catch (error) {
    const partialArtifacts = await prisma.agentArtifact
      .findMany({ where: { sessionId } })
      .catch(() => []);
    const artifactsPayload = mapArtifacts(partialArtifacts);
    if ((error as Error).name === "AbortError" || ac.signal.aborted) {
      const partialMessage = await persistPartial(false);
      await prisma.agentSession.update({
        where: { id: sessionId },
        data: { status: "idle", errorMessage: "Stopped by user", completedAt: new Date() },
      });
      const finalSession = await prisma.agentSession
        .findUnique({ where: { id: sessionId } })
        .catch(() => null);
      emitEvent("error", { message: "Stopped by user" });
      emitEvent("done", {
        session: toClientSession(
          finalSession ??
            ({ ...sessionFallback, status: "idle", errorMessage: "Stopped by user", completedAt: new Date() } as never),
        ),
        artifacts: artifactsPayload,
        meta: {
          totalToolCalls: completionResult?.toolCallsCount ?? collector.getToolCalls().length,
          totalDurationMs: completionResult?.runDurationMs ?? 0,
        },
        ...(partialMessage ? { assistantMessage: partialMessage } : {}),
        usage: mapCompletionUsage(completionResult),
        finishReason: completionResult?.finishReason,
        zdrFallback: completionResult?.zdrFallback,
      });
      await maybeAutoGenerateChatTitle({
        userId: turn.userId,
        chatId,
        userKey,
        userMessage: message,
        assistantMessage: collector.getContent(),
        chatModel: model,
        viewerIsAdmin: isAdmin,
        providerSessionId: chatId,
        emit: emitEvent,
      }).catch(() => undefined);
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
      emitEvent("error", { message: "Agent execution failed" });
      emitEvent("done", {
        session: toClientSession(
          finalSession ??
            ({ ...sessionFallback, status: "idle", errorMessage: "Stopped by user", completedAt: new Date() } as never),
        ),
        artifacts: artifactsPayload,
        meta: {
          totalToolCalls: completionResult?.toolCallsCount ?? collector.getToolCalls().length,
          totalDurationMs: completionResult?.runDurationMs ?? 0,
        },
      });
    }
  } finally {
    if (activeAgents.get(sessionId) === ac) activeAgents.delete(sessionId);
    if (agentSignals.get(sessionId) === ac) agentSignals.delete(sessionId);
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
