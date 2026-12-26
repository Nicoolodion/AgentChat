import { z } from "zod";

import {
  NativeApiError,
  type NativeErrorCode,
  REASONING_EFFORTS,
  type NativeAgentSseEvent,
  type NativeUsage,
} from "@native-protocol";
import { appendMessageToChat, getChatByIdForUser, getChatDetailForUser, getConversationForModel, updateChatSettingsForUser } from "@/lib/chat-store";
import type { MessageAttachmentRef } from "@/lib/chat-types";
import { encodeUserAttachmentsPayload } from "@/lib/chat-types";
import {
  appendAttachmentSummaryToMessage,
  prepareAttachmentsForModel,
  AttachmentError,
} from "@/lib/attachments";
import { buildDefaultSystemPrompt } from "@/lib/prompts";
import {
  describeCompletionError,
  generateChatTitle,
  isModelAllowedForViewer,
  isPlaceholderChatTitle,
  normalizeDefaultModel,
  streamCompletionWithCallbacks,
} from "@/lib/providers";
import { getAppSettings } from "@/lib/app-settings";
import { prisma } from "@/lib/prisma";
import { getCustomAgentForUser } from "@/lib/custom-agents";
import { createHostWorkspace } from "@/lib/agent/workspace";
import { sandboxCreateWorkspace, sandboxHealthCheck } from "@/lib/agent/sandbox";
import { agentSignals } from "@/lib/agent/runner-store";
import {
  AgentTurnError,
  beginAgentSessionTurn,
  runPreparedAgentTurn,
} from "@/lib/agent/agent-turn-service";
import { normalizeNativeAgentEvent, toNativeTranscriptMessage } from "@/lib/native/cloud-mode";
import { nativeError, nativeJson, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { safeCloseStream, sseResponseHeaders, writeSseSync } from "@/lib/native/sse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const sendSchema = z
  .object({
    content: z.string().min(1).max(20_000),
    attachments: z.array(z.string().min(8).max(64)).max(40).optional(),
    agentEnabled: z.boolean().optional(),
    reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  })
  .strict();

/** GET /api/native/v1/chats/:chatId/messages — transcript messages. */
export async function GET(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { chatId } = await context.params;
    const detail = await getChatDetailForUser(guard.ctx.auth.userId, chatId, guard.ctx.auth.userKey);
    if (!detail) return nativeError("chat_not_found", "Chat not found.", 404);
    return nativeJson(
      {
        messages: detail.messages.map(toNativeTranscriptMessage),
        ownership: {
          ownerKind: detail.ownerKind === "desktop" ? "desktop" : "cloud",
          ownerDeviceId: detail.ownerDeviceId ?? null,
          detachedAt: detail.detachedAt ?? null,
        },
      },
      200,
    );
  } catch (error) {
    return toNativeErrorResponse(error, "native-chat-messages");
  }
}

/**
 * POST /api/native/v1/chats/:chatId/messages
 * Cloud-mode chat turn (SSE): agent sessions stream normalized agent events;
 * plain chats stream content/reasoning/done (+ title on first exchange).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const { chatId } = await context.params;
    const parsed = sendSchema.safeParse(await readNativeJson(request, 1024 * 1024));
    if (!parsed.success) {
      return nativeError(
        "invalid_request",
        parsed.error.issues[0]?.message ?? "Invalid message payload.",
        400,
      );
    }
    const chat = await getChatByIdForUser(ctx.auth.userId, chatId);
    if (!chat) return nativeError("chat_not_found", "Chat not found.", 404);
    const block = await getChatWriteBlock(chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });

    const attachmentIds = parsed.data.attachments ?? [];

    let agentMode = chat.agentModeLocked;
    if (agentMode === null) {
      agentMode = parsed.data.agentEnabled === true;
      await prisma.chat.update({ where: { id: chat.id }, data: { agentModeLocked: agentMode } });
    }

    if (agentMode) {
      let session = await prisma.agentSession.findUnique({ where: { chatId: chat.id } });
      if (!session) {
        session = await prisma.agentSession.create({
          data: { chatId: chat.id, userId: chat.userId, status: "idle", workspacePath: "" },
        });
        const workspacePath = await createHostWorkspace(session.id).catch(() => "");
        session = await prisma.agentSession.update({
          where: { id: session.id },
          data: { workspacePath },
        });
        const healthy = await sandboxHealthCheck().catch(() => false);
        if (healthy) await sandboxCreateWorkspace(session.id).catch(() => undefined);
      }
      if (
        agentSignals.has(session.id) ||
        session.status === "thinking" ||
        session.status === "executing"
      ) {
        return nativeError("run_active", "Agent is already running for this chat.", 409);
      }

      let prepared: Awaited<ReturnType<typeof beginAgentSessionTurn>>;
      try {
        prepared = await beginAgentSessionTurn({
          userId: ctx.auth.userId,
          userKey: ctx.auth.userKey,
          sessionId: session.id,
          message: parsed.data.content,
          attachments: attachmentIds,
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
                const normalized = normalizeNativeAgentEvent(event, data, chat.id);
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
    }

    // ── Plain chat completion ────────────────────────────────────────────────
    let preparedAttachments;
    try {
      preparedAttachments = await prepareAttachmentsForModel({
        userId: ctx.auth.userId,
        userKey: ctx.auth.userKey,
        attachmentIds,
      });
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new NativeApiError("invalid_request", error.message, error.statusCode);
      }
      throw error;
    }

    let effectiveModel = chat.model;
    let customAgentSystemPrompt: string | undefined;
    if (chat.customAgentId) {
      const agent = await getCustomAgentForUser(ctx.auth.userId, chat.customAgentId);
      if (agent) {
        effectiveModel = agent.model || chat.model;
        customAgentSystemPrompt = agent.systemPrompt;
      }
    }
    if (!isModelAllowedForViewer(normalizeDefaultModel(effectiveModel), ctx.isAdmin)) {
      return nativeError("model_not_allowed", "This model is not available to your account.", 403);
    }

    const persistedUserContent = appendAttachmentSummaryToMessage(
      parsed.data.content,
      preparedAttachments,
    );
    const attachmentRefs: MessageAttachmentRef[] = preparedAttachments.map((attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind,
    }));

    // Fetch history BEFORE persisting this turn, then add the current user
    // message explicitly. (Fetching after appending also works, but this makes
    // the first-exchange/title detection unambiguous and keeps the model
    // message list exactly one copy of the current prompt.)
    const priorConversation = await getConversationForModel({
      userId: ctx.auth.userId,
      chatId: chat.id,
      userKey: ctx.auth.userKey,
      maxMessages: 30,
    });
    const isFirstExchange = priorConversation.filter((m) => m.role === "user").length === 0;
    await appendMessageToChat({
      chatId: chat.id,
      role: "user",
      content: persistedUserContent,
      toolPayload: attachmentRefs.length ? encodeUserAttachmentsPayload(attachmentRefs) : undefined,
      userKey: ctx.auth.userKey,
    });
    const modelMessages = [
      ...priorConversation,
      { role: "user" as const, content: persistedUserContent },
    ];

    const stream = new ReadableStream({
      start(controller) {
        void (async () => {
          const startedAt = Date.now();
          try {
            const completion = await streamCompletionWithCallbacks(
              {
                model: effectiveModel,
                messages: [
                  {
                    role: "system",
                    content: buildDefaultSystemPrompt({ extraInstructions: customAgentSystemPrompt }),
                  },
                  ...modelMessages,
                ],
                attachments: preparedAttachments,
                latestUserPrompt: parsed.data.content,
                reasoningEffort: parsed.data.reasoningEffort,
                viewerIsAdmin: ctx.isAdmin,
                providerSessionId: chat.id,
              },
              {
                onTTFT: () => undefined,
                onContent: (text) => {
                  writeSseSync(controller, "content", { text });
                },
                onReasoning: (text) => {
                  writeSseSync(controller, "reasoning", { text });
                },
              },
            );
            const elapsedMs = Date.now() - startedAt;
            const avgTokensPerSecond =
              completion.usageCompletionTokens && completion.ttftMs !== undefined
                ? Math.round(
                    (completion.usageCompletionTokens /
                      Math.max(1, (elapsedMs - completion.ttftMs) / 1000)) *
                      10,
                  ) / 10
                : undefined;
            const assistantMessage = await appendMessageToChat({
              chatId: chat.id,
              role: "assistant",
              content: completion.content,
              reasoning: completion.reasoning,
              userKey: ctx.auth.userKey,
              usagePromptTokens: completion.usagePromptTokens,
              usageCompletionTokens: completion.usageCompletionTokens,
              usageTotalTokens: completion.usageTotalTokens,
              usageCachedTokens: completion.usageCachedTokens,
              energyJoules: completion.energyJoules,
              energyKwh: completion.energyKwh,
              energyDurationSeconds: completion.energyDurationSeconds,
              providerModel: completion.providerModel,
              ttftMs: completion.ttftMs,
              avgTokensPerSecond,
            });
            const usage: NativeUsage = {
              ...(completion.usagePromptTokens !== undefined
                ? { promptTokens: completion.usagePromptTokens }
                : {}),
              ...(completion.usageCompletionTokens !== undefined
                ? { completionTokens: completion.usageCompletionTokens }
                : {}),
              ...(completion.usageTotalTokens !== undefined
                ? { totalTokens: completion.usageTotalTokens }
                : {}),
              ...(completion.usageCachedTokens !== undefined
                ? { cachedTokens: completion.usageCachedTokens }
                : {}),
              ...(completion.energyJoules !== undefined
                ? { energyJoules: completion.energyJoules }
                : {}),
              ...(completion.energyKwh !== undefined ? { energyKwh: completion.energyKwh } : {}),
              ...(completion.energyDurationSeconds !== undefined
                ? { energyDurationSeconds: completion.energyDurationSeconds }
                : {}),
              ...(completion.providerModel ? { providerModel: completion.providerModel } : {}),
              ...(completion.ttftMs !== undefined ? { ttftMs: completion.ttftMs } : {}),
              ...(avgTokensPerSecond !== undefined ? { avgTokensPerSecond } : {}),
            };
            const doneEvent: NativeAgentSseEvent = {
              type: "done",
              data: {
                session: null,
                artifacts: [],
                meta: { totalToolCalls: 0, totalDurationMs: elapsedMs },
                assistantMessage: toNativeTranscriptMessage(assistantMessage),
                usage,
                finishReason: completion.finishReason,
                zdrFallback: completion.zdrFallback,
              },
            };
            writeSseSync(controller, doneEvent.type, doneEvent.data);

            if (isFirstExchange) {
              const settings = getAppSettings();
              const titleModel = normalizeDefaultModel(settings.models.title);
              const title = await generateChatTitle({
                userMessage: parsed.data.content,
                assistantMessage: completion.content,
                model: isModelAllowedForViewer(titleModel, ctx.isAdmin) ? titleModel : undefined,
                fallbackModel: effectiveModel,
                viewerIsAdmin: ctx.isAdmin,
                providerSessionId: chat.id,
              }).catch(() => "");
              if (title && !isPlaceholderChatTitle(title)) {
                await updateChatSettingsForUser({
                  userId: ctx.auth.userId,
                  chatId: chat.id,
                  userKey: ctx.auth.userKey,
                  title,
                }).catch(() => undefined);
                writeSseSync(controller, "title", { title });
              }
            }
          } catch (error) {
            writeSseSync(controller, "error", { message: describeCompletionError(error) });
          } finally {
            safeCloseStream(controller);
          }
        })();
      },
    });
    return new Response(stream, { headers: sseResponseHeaders() });
  } catch (error) {
    return toNativeErrorResponse(error, "native-chat-send");
  }
}
