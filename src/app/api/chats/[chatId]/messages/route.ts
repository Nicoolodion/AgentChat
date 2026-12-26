import { NextResponse } from "next/server";
import { z } from "zod";

import {
  appendAttachmentSummaryToMessage,
  AttachmentError,
  getAttachmentForUser,
  prepareAttachmentsForModel,
  prepareAttachmentsTolerant,
} from "@/lib/attachments";
import { resolveAuthContext } from "@/lib/auth";
import { isAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { decryptString } from "@/lib/crypto";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";
import { log } from "@/lib/logger";
import {
  type ChatToolCall,
  type MessageAttachmentRef,
  encodeUserAttachmentsPayload,
} from "@/lib/chat-types";
import {
  appendMessageToChat,
  getChatByIdForUser,
  getConversationForModel,
  getConversationForModelFromLeaf,
  getMessageAttachmentRefsForUser,
  updateChatSettingsForUser,
} from "@/lib/chat-store";
import { getCustomAgentForUser } from "@/lib/custom-agents";
import { buildDefaultSystemPrompt } from "@/lib/prompts";
import { buildCharacterInstructions } from "@/lib/agent/character-prompt";
import { buildCharacterPromptSection } from "@/lib/character/card";
import { loadSelectedCharacter } from "@/lib/character/store";
import { streamCompletionWithCallbacks, generateChatTitle, isPlaceholderChatTitle, resolveModelContextLength, describeCompletionError, isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";
import { prisma } from "@/lib/prisma";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import type { AgentSseEvent } from "@/lib/agent/types";
import { toClientSession } from "@/lib/agent/session-view";
import { sandboxCreateWorkspace, sandboxFileWrite } from "@/lib/agent/sandbox";
import { createHostWorkspace } from "@/lib/agent/workspace";
import { activeAgents, agentSignals, claimAgentSessionForRun, clearGracefulStop } from "@/lib/agent/runner-store";
import { endLiveRun } from "@/lib/agent/live-state";

const schema = z.object({
  // Optional because a reroll re-runs the original user turn (its content is
  // read from the stored parent message).
  content: z.string().min(1).max(20_000).optional(),
  attachments: z.array(z.string().min(16).max(64)).max(40).optional(),
  agentEnabled: z.boolean().optional(),
  reasoningEffort: z.enum(["low", "medium", "high", "max"]).optional(),
  characterPath: z.string().max(400).optional(),
  /**
   * Swipe/reroll: regenerate this assistant message as a new sibling variant
   * under its original parent user message. No new user message is created.
   */
  rerollMessageId: z.string().min(1).max(64).optional(),
  /**
   * Edit branch: create a NEW user sibling under this user message's parent
   * (instead of deleting/overwriting the old branch) and answer it.
   */
  branchFromUserMessageId: z.string().min(1).max(64).optional(),
});

const encoder = new TextEncoder();

const agentLaunchLock = new Map<string, true>();

/**
 * Fold a bound Custom Agent's instructions into the system prompt. Character
 * agents additionally receive the character-builder guidance (JSON schema +
 * formatting rules) so the model knows how to collaborate on character sheets.
 */
function buildCustomAgentSystemPrompt(agent: {
  systemPrompt: string;
  agentMode: string;
}): string {
  if (agent.agentMode === "character") {
    return [agent.systemPrompt.trim(), buildCharacterInstructions()]
      .filter(Boolean)
      .join("\n\n");
  }
  return agent.systemPrompt;
}

function sendSseEvent(controller: ReadableStreamDefaultController, event: string, data: unknown) {
  // Terminal frames must not be deferred: they are sent right before close(),
  // so a microtask enqueue would land after the stream is closed and be lost.
  const terminal = event === "done" || event === "error";
  const encoded = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  if (!terminal && controller.desiredSize !== null && controller.desiredSize <= 0) {
    void Promise.resolve().then(() => {
      try { controller.enqueue(encoded); } catch { /* stream closed */ }
    });
  } else {
    try { controller.enqueue(encoded); } catch { /* controller closed — ignore */ }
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

const TITLE_TIMEOUT_MS = 20_000;

/**
 * Generate a title without ever holding the response open indefinitely. Title
 * generation is best-effort: a slow/unreachable title model must not delay the
 * done event or keep the SSE connection alive forever.
 */
async function generateTitleWithTimeout(input: {
  userMessage: string;
  assistantMessage: string;
  fallbackModel?: string;
  viewerIsAdmin?: boolean;
  providerSessionId?: string;
}): Promise<string | undefined> {
  return Promise.race([
    generateChatTitle(input).catch(() => undefined),
    new Promise<undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), TITLE_TIMEOUT_MS);
      // Do not keep the process alive just for the timeout.
      (timer as { unref?: () => void }).unref?.();
    }),
  ]);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const isAdmin = isAdminIdentity(auth);

    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid message payload." }, { status: 400 });
    }

    const { chatId } = await context.params;
    const chat = await getChatByIdForUser(auth.userId, chatId);
    if (!chat) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    const ownershipBlock = await getChatWriteBlock(chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);
    // ── Branching (reroll / edit) ───────────────────────────────────────────
    // A reroll regenerates an assistant message as a sibling variant; the
    // parent user message (and its attachments) is reused, so no new user row
    // is written. An edit branch writes a new user sibling under the edited
    // message's parent. Both keep the old branch intact — switching swipes
    // brings its follow-up messages back.
    let rerollParentId: string | null = null;
    let isReroll = false;
    let branchParentId: string | null | undefined;
    let branchAttachmentIds: string[] | null = null;
    if (parsed.data.rerollMessageId) {
      const target = await prisma.message.findFirst({
        where: { id: parsed.data.rerollMessageId, chatId, chat: { userId: auth.userId } },
        select: { id: true, role: true, parentId: true },
      });
      if (!target) {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }
      if (target.role !== "assistant") {
        return NextResponse.json({ error: "Only assistant messages can be rerolled." }, { status: 400 });
      }
      if (!target.parentId) {
        return NextResponse.json({ error: "Message has no parent turn to reroll." }, { status: 400 });
      }
      const parent = await prisma.message.findFirst({
        where: { id: target.parentId, chatId },
        select: { id: true, role: true },
      });
      if (!parent || parent.role !== "user") {
        return NextResponse.json({ error: "Message has no parent turn to reroll." }, { status: 400 });
      }
      rerollParentId = parent.id;
      isReroll = true;
    }
    if (parsed.data.branchFromUserMessageId) {
      const target = await prisma.message.findFirst({
        where: { id: parsed.data.branchFromUserMessageId, chatId, chat: { userId: auth.userId } },
        select: { id: true, role: true, parentId: true },
      });
      if (!target) {
        return NextResponse.json({ error: "Message not found" }, { status: 404 });
      }
      if (target.role !== "user") {
        return NextResponse.json({ error: "Only user messages can be edited into a new branch." }, { status: 400 });
      }
      branchParentId = target.parentId ?? null;
      // An edit re-uses the edited turn's attachments (the client does not
      // re-upload them). New attachments on an edit are not supported.
      branchAttachmentIds = (
        await getMessageAttachmentRefsForUser({
          userId: auth.userId,
          chatId: chat.id,
          messageId: target.id,
          userKey: auth.userKey,
        })
      ).map((a) => a.id);
    }

    // Resolve the text sent to the model. A reroll reuses the original user
    // turn verbatim (minus the persisted "Attached files" summary, which is
    // re-derived from the attachment refs below).
    let messageContent = parsed.data.content?.trim() ?? "";
    if (isReroll && rerollParentId) {
      const parent = await prisma.message.findUnique({
        where: { id: rerollParentId },
        select: { encryptedContent: true },
      });
      if (!parent) {
        return NextResponse.json({ error: "Message has no parent turn to reroll." }, { status: 400 });
      }
      messageContent = decryptString(parent.encryptedContent, auth.userKey)
        .replace(/\n\nAttached files:[\s\S]*$/, "")
        .trimEnd();
    }
    if (!messageContent) {
      return NextResponse.json({ error: "Message content is required." }, { status: 400 });
    }

    // ── Mode Locking ────────────────────────────────────────────────────────
    // If the chat has messages, the mode is already locked. Respect it.
    // If this is the first message, lock the mode to whatever the client sent.
    let agentEnabled = parsed.data.agentEnabled ?? false;

    // A bound Custom Agent with an explicit agentMode presets the runtime mode
    // and overrides the client's live choice (that is the point of the Agent
    // Mode dropdown). "undefined" keeps the historical live behavior.
    let boundAgentMode: string | undefined;
    if (chat.customAgentId) {
      const boundAgent = await getCustomAgentForUser(auth.userId, chat.customAgentId);
      if (boundAgent) boundAgentMode = boundAgent.agentMode;
    }
    if (boundAgentMode === "agent" || boundAgentMode === "character") {
      agentEnabled = true;
    } else if (boundAgentMode === "chat") {
      agentEnabled = false;
    }

    if (chat.agentModeLocked !== null) {
      // Chat is already locked — respect the stored mode, unless an explicit
      // preset overrides it (see above).
      agentEnabled = chat.agentModeLocked;
      if (boundAgentMode === "agent" || boundAgentMode === "character") {
        agentEnabled = true;
      } else if (boundAgentMode === "chat") {
        agentEnabled = false;
      }
    } else {
      // No mode locked yet — lock it now before proceeding
      await prisma.chat.update({
        where: { id: chat.id },
        data: { agentModeLocked: agentEnabled },
      });
    }

    // ── Desktop suppress path ──────────────────────────────────────────────
    // The user sent a message from the desktop UI on a chat that has a running
    // mobile task → flag it so the completion email/push is skipped (they're
    // already in front of the desktop and would be double-notified). Per-turn
    // logic (not sticky): the next email-originated reply resumes delivery.
    await prisma.mobileTask.updateMany({
      where: {
        chatId: chat.id,
        userId: auth.userId,
        status: { in: ["queued", "running"] },
      },
      data: { answeredFromDesktop: true },
    }).catch(() => undefined);

    // ── Agent Mode Routing ─────────────────────────────────────────────────
    if (agentEnabled) {
      // Resolve a bound Custom Agent (if any) so its system prompt + default
      // files + model are applied in agent mode too — previously the
      // custom-agent branch only ran in the non-agent path, so a chat bound to
      // a Custom Agent silently lost its persona/model/files in agent mode.
      let customAgentSystemPrompt: string | undefined;
      let customAgentModel: string | undefined;
      let defaultAttachmentIds: string[] = [];
      // The bound agent's mode decides whether this run gets the Character
      // tools + the active-card snapshot. Character mode already forced
      // agentEnabled=true above, so it always lands in this branch.
      let characterMode = false;
      if (chat.customAgentId) {
        const agent = await getCustomAgentForUser(auth.userId, chat.customAgentId);
        if (agent) {
          characterMode = agent.agentMode === "character";
          customAgentSystemPrompt = buildCustomAgentSystemPrompt(agent);
          customAgentModel = agent.model || undefined;
          defaultAttachmentIds = agent.defaultAttachmentIds;
        } else {
          await prisma.chat
            .update({ where: { id: chat.id }, data: { customAgentId: null } })
            .catch(() => undefined);
        }
      }
      // Effective model: the custom agent's model overrides the chat model so
      // binding a chat to an agent actually switches the model it runs on.
      const effectiveModel = customAgentModel ?? chat.model;
      if (!isModelAllowedForViewer(normalizeDefaultModel(effectiveModel), isAdmin)) {
        return NextResponse.json({ error: "This model is not available to your account." }, { status: 403 });
      }
      // A reroll reuses the original turn's attachments; the client does not
      // re-upload anything.
      const rerollAttachmentIds = isReroll && rerollParentId
        ? (await getMessageAttachmentRefsForUser({
            userId: auth.userId,
            chatId: chat.id,
            messageId: rerollParentId,
            userKey: auth.userKey,
          })).map((a) => a.id)
        : [];
      // Stage the custom agent's default files into the workspace + include in
      // the message's attachments so the orchestrator copies them into upload/.
      const mergedAttachments = [
        ...defaultAttachmentIds,
        ...(isReroll
          ? rerollAttachmentIds
          : branchAttachmentIds ?? parsed.data.attachments ?? []),
      ];
      return handleAgentMessage({
        request,
        auth,
        viewerIsAdmin: isAdmin,
        chat: { ...chat, model: effectiveModel },
        chatId,
        content: messageContent,
        attachments: mergedAttachments,
        reasoningEffort: parsed.data.reasoningEffort,
        customAgentSystemPrompt,
        characterMode,
        characterPath: parsed.data.characterPath,
        isReroll,
        rerollParentId: rerollParentId ?? undefined,
        branchParentId,
      });
    }

    let preparedAttachments = [];
    try {
      const attachmentIds = isReroll && rerollParentId
        ? (await getMessageAttachmentRefsForUser({
            userId: auth.userId,
            chatId: chat.id,
            messageId: rerollParentId,
            userKey: auth.userKey,
          })).map((a) => a.id)
        : branchAttachmentIds ?? parsed.data.attachments ?? [];
      // Rerolls / edits are tolerant: an attachment uploaded >30 days ago may
      // have expired, and that must not prevent regenerating the answer.
      const tolerant = isReroll || branchAttachmentIds !== null;
      preparedAttachments = tolerant
        ? await prepareAttachmentsTolerant({
            userId: auth.userId,
            userKey: auth.userKey,
            attachmentIds,
          })
        : await prepareAttachmentsForModel({
            userId: auth.userId,
            userKey: auth.userKey,
            attachmentIds,
          });
    } catch (error) {
      if (error instanceof AttachmentError) {
        return NextResponse.json({ error: error.message }, { status: error.statusCode });
      }
      throw error;
    }

    // ── Custom Agent ────────────────────────────────────────────────────────
    // If the chat is bound to a user-defined Custom Agent, apply that agent's
    // extra instructions to the system prompt and auto-inject its default
    // files (text/image content inlined; other types staged via the same
    // prepare pipeline) so they are always in context without the user having
    // to re-attach them.
    let customAgentSystemPrompt: string | undefined;
    // When bound to a Custom Agent its model wins over the stored chat model
    // (matching agent mode) so editing an agent's model takes effect on chats
    // already bound to it, without having to rebind the chat.
    let effectiveModel = chat.model;
    if (chat.customAgentId) {
      const agent = await getCustomAgentForUser(auth.userId, chat.customAgentId);
      if (agent) {
        customAgentSystemPrompt = buildCustomAgentSystemPrompt(agent);
        effectiveModel = agent.model || chat.model;
        if (agent.defaultAttachmentIds.length > 0) {
          const defaultAtts = await prepareAttachmentsTolerant({
            userId: auth.userId,
            userKey: auth.userKey,
            attachmentIds: agent.defaultAttachmentIds,
          });
          // Defaults first, then the user's explicit attachments for this turn.
          preparedAttachments = [...defaultAtts, ...preparedAttachments];
        }
      } else {
        // Agent was deleted but a chat still references it — clear the binding.
        await prisma.chat
          .update({ where: { id: chat.id }, data: { customAgentId: null } })
          .catch(() => undefined);
      }
    }

    if (!isModelAllowedForViewer(normalizeDefaultModel(effectiveModel), isAdmin)) {
      return NextResponse.json({ error: "This model is not available to your account." }, { status: 403 });
    }

    const persistedUserContent = appendAttachmentSummaryToMessage(
      messageContent,
      preparedAttachments,
    );
    const attachmentRefs: MessageAttachmentRef[] = preparedAttachments.map((attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind,
    }));

    // A reroll has no new user turn — the stored parent message is reused.
    const userMessage = isReroll
      ? undefined
      : await appendMessageToChat({
          chatId: chat.id,
          role: "user",
          parentId: branchParentId,
          content: persistedUserContent,
          toolPayload: attachmentRefs.length ? encodeUserAttachmentsPayload(attachmentRefs) : undefined,
          userKey: auth.userKey,
        });

    const priorConversation = isReroll && rerollParentId
      ? await getConversationForModelFromLeaf({
          userId: auth.userId,
          chatId: chat.id,
          userKey: auth.userKey,
          leafId: rerollParentId,
          includeLeaf: true,
          maxMessages: 30,
        })
      : await getConversationForModel({
          userId: auth.userId,
          chatId: chat.id,
          userKey: auth.userKey,
          maxMessages: 30,
        });

    const stream = new ReadableStream({
      async start(controller) {
        let completion;
        try {
          completion = await streamCompletionWithCallbacks(
            {
              model: effectiveModel,
              messages: [
                {
                  role: "system",
                  content: buildDefaultSystemPrompt({
                    extraInstructions: customAgentSystemPrompt,
                  }),
                },
                ...priorConversation,
              ],
              attachments: preparedAttachments,
              latestUserPrompt: messageContent,
              reasoningEffort: parsed.data.reasoningEffort,
              viewerIsAdmin: isAdmin,
              providerSessionId: chat.id,
            },
            {
              onTTFT: (ttftMs: number) => sendSseEvent(controller, "ttft", { ttftMs }),
              onContent: (text: string) => sendSseEvent(controller, "content", { text }),
              onReasoning: (text: string) => sendSseEvent(controller, "reasoning", { text }),
            },
          );
        } catch (error) {
          const err = error as Error & { status?: number; response?: { status?: number }; code?: string; error?: unknown };
          log.error("Model completion error", {
            message: err?.message,
            status: err?.status ?? err?.response?.status,
            code: err?.code,
            error: err?.error,
            name: err?.name,
          });

          const message = describeCompletionError(error);

          sendSseEvent(controller, "error", { message });
          safeClose(controller);
          return;
        }

        const streamEndTime = Date.now();
        const elapsedSec = (streamEndTime - (completion.ttftMs ?? streamEndTime)) / 1000;
        const avgTokensPerSecond = 
          elapsedSec > 0 && completion.usageCompletionTokens 
            ? completion.usageCompletionTokens / elapsedSec 
            : undefined;

        let assistantMessage;
        try {
          assistantMessage = await appendMessageToChat({
            chatId: chat.id,
            role: "assistant",
            // Rerolls attach the new variant to the SAME parent user message,
            // creating a sibling instead of replacing history.
            parentId: isReroll ? rerollParentId : undefined,
            content: completion.content,
            reasoning: completion.reasoning,
            userKey: auth.userKey,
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
        } catch (dbError) {
          log.error("DB write error", { error: String(dbError) });
          sendSseEvent(controller, "error", { message: "Failed to save response." });
          safeClose(controller);
          return;
        }

        // First exchange only (the user message was appended above, so the
        // first exchange has a single user turn). Never overwrite a chat the
        // user already renamed.
        const userTurns = priorConversation.filter((m) => m.role === "user").length;
        const shouldSetTitle = !isReroll && userTurns <= 1;

        // Send `done` before title generation so the stream finishes promptly.
        // The title arrives as a separate `title` event (and is persisted) —
        // otherwise a slow title model kept the message in the streaming state
        // long after the answer was complete.
        sendSseEvent(controller, "done", {
          userMessage,
          assistantMessage,
          meta: {
            selectedModel: effectiveModel,
            webSearchEnabled: chat.webSearchEnabled,
            providerModel: completion.providerModel,
            usagePromptTokens: completion.usagePromptTokens,
            usageCompletionTokens: completion.usageCompletionTokens,
            usageTotalTokens: completion.usageTotalTokens,
            usageCachedTokens: completion.usageCachedTokens,
            energyJoules: completion.energyJoules,
            energyKwh: completion.energyKwh,
            energyDurationSeconds: completion.energyDurationSeconds,
            ttftMs: completion.ttftMs,
            avgTokensPerSecond,
            finishReason: completion.finishReason,
            zdrFallback: completion.zdrFallback,
          },
        });

        if (shouldSetTitle) {
          const generatedTitle = await generateTitleWithTimeout({
            userMessage: messageContent,
            assistantMessage: completion.content,
            fallbackModel: effectiveModel,
            viewerIsAdmin: isAdmin,
            providerSessionId: chat.id,
          });
          if (generatedTitle && !isPlaceholderChatTitle(generatedTitle)) {
            await updateChatSettingsForUser({
              userId: auth.userId,
              chatId: chat.id,
              userKey: auth.userKey,
              title: generatedTitle,
            }).catch(() => {});
            sendSseEvent(controller, "title", { title: generatedTitle });
          }
        }

        safeClose(controller);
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
    log.error("Messages route error", { error: String(error) });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

// ── Agent Mode Handler ───────────────────────────────────────────────────────

class AgentAttachmentStageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentAttachmentStageError";
  }
}

async function handleAgentMessage(input: {
  request: Request;
  auth: { userId: string; userKey: Buffer };
  viewerIsAdmin: boolean;
  chat: { id: string; userId: string; model: string; webSearchEnabled: boolean };
  chatId: string;
  content: string;
  attachments: string[];
  reasoningEffort?: "low" | "medium" | "high" | "max";
  customAgentSystemPrompt?: string;
  /** True when the bound Custom Agent runs in character mode. Enables the
   *  character_* tools and injects the active card into the system prompt. */
  characterMode?: boolean;
  /** Preferred card path from the client (workspace-relative output/*.json). */
  characterPath?: string;
  /** Reroll: regenerate the assistant reply under an existing user message. */
  isReroll?: boolean;
  rerollParentId?: string;
  /** Edit branch: parent to attach the new user sibling under. */
  branchParentId?: string | null;
}) {
  const {
    auth,
    chat,
    chatId,
    content,
    attachments,
    reasoningEffort,
    customAgentSystemPrompt,
    isReroll = false,
    rerollParentId,
    branchParentId,
  } = input;

  if (agentLaunchLock.has(chatId)) {
    return NextResponse.json({ error: "Agent is already running for this chat." }, { status: 409 });
  }
  agentLaunchLock.set(chatId, true);

  try {
    // Find or create/reset agent session (upsert avoids unique constraint violation on chatId)
    let agentSession = await prisma.agentSession.upsert({
      where: { chatId },
      create: {
        chatId,
        userId: auth.userId,
        status: "idle",
        workspacePath: "",
      },
      // Do NOT write `status: "idle"` here — a concurrent/live run may already
      // be thinking/executing and this upsert must not clobber it. The atomic
      // claim below transitions terminal→thinking; a live row simply loses the
      // claim and returns 409.
      update: {},
    });

    // ── Atomic session claim (shared across all launch entrypoints) ────────
    // Exactly one concurrent caller can transition idle→thinking. This replaces
    // the old non-atomic `activeAgents.has` + status check that two intersecting
    // requests could both pass before either set `thinking`.
    const claim = await claimAgentSessionForRun(agentSession.id);
    if (!claim.claimed) {
      // Release the launch lock immediately: no stream is created on this path,
      // so its `finally` (the normal release point) never runs. Without this the
      // chat stays permanently locked after a lost claim.
      agentLaunchLock.delete(chatId);
      return NextResponse.json(
        { error: claim.reason === "not_found" ? "Session not found." : "Agent is already running for this chat." },
        { status: 409 },
      );
    }

    const sessionId = agentSession.id;

    // Ensure the host workspace exists keyed by the agent session id, and keep
    // the stored workspacePath consistent with every read/write helper.
    const hostWorkspacePath = await createHostWorkspace(sessionId).catch(() => "");
    if (hostWorkspacePath && agentSession.workspacePath !== hostWorkspacePath) {
      agentSession = await prisma.agentSession
        .update({ where: { id: sessionId }, data: { workspacePath: hostWorkspacePath } })
        .catch(() => ({ ...agentSession, workspacePath: hostWorkspacePath }));
    }

    // Ensure workspace directories exist in sandbox
    try {
      await sandboxCreateWorkspace(sessionId);
    } catch (err) {
      console.error("[Agent] Failed to create workspace:", err);
    }

    // ── Active Character card (character agents only) ──────────────────────
    // Load the selected card on EVERY character message so the model always
    // starts with the current card in context and does not need a file_read
    // round-trip. If no card exists yet, continue without a snapshot — the
    // character_* tools will guide the agent to create one.
    let effectiveCustomAgentPrompt = customAgentSystemPrompt;
    let activeCharacterPath: string | null = null;
    if (input.characterMode === true) {
      const loaded = await loadSelectedCharacter(
        sessionId,
        input.characterPath?.trim() || null,
      ).catch(() => null);
      if (loaded) {
        activeCharacterPath = loaded.path;
        const characterContext = buildCharacterPromptSection({
          path: loaded.path,
          text: loaded.text,
          raw: loaded.raw,
          health: loaded.health,
        });
        effectiveCustomAgentPrompt = [customAgentSystemPrompt?.trim(), characterContext]
          .filter((part): part is string => Boolean(part))
          .join("\n\n");
      }
    }

    // ── Copy user attachments into agent workspace upload/ ──────────────────
    const attachmentRefs: MessageAttachmentRef[] = [];
    for (const attachmentId of attachments) {
      try {
        const { meta, bytes } = await getAttachmentForUser({
          userId: auth.userId,
          userKey: auth.userKey,
          attachmentId,
        });
        const destPath = `upload/${meta.fileName}`;
        // Write to sandbox
        await sandboxFileWrite(sessionId, destPath, bytes.toString("base64"), "base64");

        attachmentRefs.push({
          id: meta.id,
          fileName: meta.fileName,
          mimeType: meta.mimeType,
          size: meta.size,
          kind: meta.kind,
        });
      } catch (err) {
        console.error("[Agent] Failed to copy attachment to workspace:", attachmentId, err);
        throw new AgentAttachmentStageError(
          "Failed to stage an attached file in the session workspace. Please retry.",
        );
      }
    }

    // Fetch the conversation history BEFORE persisting the new user message.
    // Otherwise getConversationForModel would include the just-appended message
    // and the orchestrator would append it again (duplication the model saw as a
    // repeated user turn).
    let priorConversation: Awaited<ReturnType<typeof getConversationForModel>>;
    let userMessage: Awaited<ReturnType<typeof appendMessageToChat>> | undefined;
    let isFirstExchange: boolean;
    try {
      if (isReroll && rerollParentId) {
        // Reroll: the original user turn is reused. The orchestrator appends
        // `content` itself, so history must be the ancestors EXCLUDING it.
        priorConversation = await getConversationForModelFromLeaf({
          userId: auth.userId,
          chatId: chat.id,
          userKey: auth.userKey,
          leafId: rerollParentId,
          includeLeaf: false,
          maxMessages: 30,
        });
        isFirstExchange = false;
      } else {
        priorConversation =
          branchParentId === undefined
            ? await getConversationForModel({
                userId: auth.userId,
                chatId: chat.id,
                userKey: auth.userKey,
                maxMessages: 30,
              })
            : branchParentId
              ? await getConversationForModelFromLeaf({
                  userId: auth.userId,
                  chatId: chat.id,
                  userKey: auth.userKey,
                  leafId: branchParentId,
                  includeLeaf: true,
                  maxMessages: 30,
                })
              : [];
        // Fetched before the new user message is persisted, so an empty user
        // history means this is the first exchange and the chat needs a title.
        isFirstExchange = priorConversation.filter((m) => m.role === "user").length === 0;

        // Persist user message (with attachment refs so the UI can render them)
        userMessage = await appendMessageToChat({
          chatId: chat.id,
          role: "user",
          parentId: branchParentId,
          content,
          toolPayload: attachmentRefs.length
            ? encodeUserAttachmentsPayload(attachmentRefs)
            : undefined,
          userKey: auth.userKey,
        });
      }
    } catch (setupErr) {
      // Never leave the session claimed (thinking) with no orchestrator.
      console.error("[Agent Setup Error]", setupErr);
      await prisma.agentSession
        .update({ where: { id: sessionId }, data: { status: "idle" } })
        .catch(() => undefined);
      agentLaunchLock.delete(chatId);
      return NextResponse.json(
        {
          error:
            setupErr instanceof AgentAttachmentStageError
              ? setupErr.message
              : "Failed to start agent run.",
        },
        { status: 500 },
      );
    }

    const stream = new ReadableStream({
      async start(controller) {
        const ac = new AbortController();
        activeAgents.set(sessionId, ac);
        agentSignals.set(sessionId, ac);
        // NOTE: we intentionally do NOT abort the agent when the client (SSE)
        // disconnects. A browser page refresh / tab close aborts
        // `request.signal`, but the agent must keep running server-side so the
        // user can re-attach via /stream (refresh-safe sessions). Only the
        // explicit /stop route cancels by calling abort() on this controller.
        // The run also has its own safety stops: maxToolCalls, iteration cap,
        // and per-tool timeouts.

      const toolCallMap = new Map<string, ChatToolCall>();
      // Tool outputs are captured per toolCallId from the `tool_output` event so
      // they can be persisted onto the assistant message (and therefore survive
      // a page refresh / be included in exports).
      const toolOutputMap = new Map<string, string>();
      let completionResult: {
        content: string;
        reasoning?: string;
        reasoningSegments?: { text: string; beforeToolIndex: number }[];
        contentSegments?: { text: string; beforeToolIndex: number }[];
        toolCallsCount: number;
        runDurationMs?: number;
        finishReason?: string;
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

      // wrap sendEvent to intercept tool_start / tool_output / tool_done and
      // build ChatToolCalls that carry their arguments + output + error so they
      // can be persisted on the final assistant message. Persisted tool calls
      // are the source of truth after a refresh (the in-memory map is only used
      // to assemble the persisted row).
      const wrappedSendEvent = (event: AgentSseEvent) => {
        if (event.type === "tool_start") {
          const d = event.data as { toolCallId?: string; toolName?: string; arguments?: Record<string, unknown> };
          const toolCallId = d.toolCallId ?? `tc-${Date.now()}`;
          toolCallMap.set(toolCallId, {
            toolCallId,
            toolName: d.toolName ?? "unknown",
            status: "running",
            arguments: d.arguments,
          });
        }
        if (event.type === "tool_output") {
          const d = event.data as { toolCallId?: string; output?: string };
          const toolCallId = d.toolCallId ?? "";
          if (toolCallId) {
            const prev = toolOutputMap.get(toolCallId) ?? "";
            toolOutputMap.set(toolCallId, prev + (d.output ?? ""));
          }
        }
        if (event.type === "tool_done") {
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
            if (output) existing.output = output;
            if (d.error) existing.error = d.error;
          } else if (d.toolName) {
            toolCallMap.set(toolCallId, {
              toolCallId,
              toolName: d.toolName,
              status: d.ok ? "success" : "error",
              durationMs: d.durationMs,
              output,
              error: d.error,
            } as ChatToolCall);
          }
        }
        sendSseEvent(controller, event.type, event.data);
      };

      // Send the session state immediately so the client knows the session
      // id before the first LLM chunk arrives. This is critical for network-
      // error recovery: if the SSE pipe breaks mid-stream, the client can
      // re-attach to the still-running session via the /stream route using
      // this id — without it the client has no way to discover the session.
      sendSseEvent(controller, "session", { session: toClientSession(agentSession) });

      try {
        const modelContextLength = await resolveModelContextLength(chat.model).catch(() => undefined);
        completionResult = await runAgentExecution({
          sessionId,
          providerSessionId: chat.id,
          userMessage: content,
          priorConversation,
          model: chat.model,
          sendEvent: wrappedSendEvent,
          signal: ac.signal,
          reasoningEffort,
          modelContextLength,
          customAgentInstructions: effectiveCustomAgentPrompt,
          characterToolsEnabled: input.characterMode === true,
          characterPath: activeCharacterPath,
          viewerIsAdmin: input.viewerIsAdmin,
          // Interactive web chat: the run may pause on ask_user and continue
          // in the same stream once the user answers.
          allowUserQuestions: true,
        });

        // Persist assistant message with toolCalls (incl. arguments + output) and
        // ordered content/reasoning segments so the timeline survives refresh.
        let assistantMessage;
        const finalToolCalls = Array.from(toolCallMap.values());
        try {
          assistantMessage = await appendMessageToChat({
            chatId: chat.id,
            role: "assistant",
            parentId: isReroll ? rerollParentId : undefined,
            content: completionResult.content,
            reasoning: completionResult.reasoning,
            reasoningSegments: completionResult.reasoningSegments,
            contentSegments: completionResult.contentSegments,
            toolCalls: finalToolCalls.length ? finalToolCalls : undefined,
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
          session: updatedSession ? toClientSession(updatedSession) : null,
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
            totalDurationMs: completionResult.runDurationMs ?? 0,
            finishReason: completionResult.finishReason,
            providerModel: completionResult.providerModel,
            usagePromptTokens: completionResult.usagePromptTokens,
            usageCompletionTokens: completionResult.usageCompletionTokens,
            usageTotalTokens: completionResult.usageTotalTokens,
            usageCachedTokens: completionResult.usageCachedTokens,
            energyJoules: completionResult.energyJoules,
            energyKwh: completionResult.energyKwh,
            energyDurationSeconds: completionResult.energyDurationSeconds,
            ttftMs: completionResult.ttftMs,
            avgTokensPerSecond: completionResult.avgTokensPerSecond,
          },
          assistantMessage: assistantMessage ?? undefined,
          userMessage,
        });

        // Title generation runs after `done` so the answer finishes immediately.
        // It used to be skipped entirely for agent runs, leaving every agent
        // chat as "New chat".
        if (isFirstExchange) {
          const generatedTitle = await generateTitleWithTimeout({
            userMessage: content,
            assistantMessage: completionResult.content,
            fallbackModel: chat.model,
            viewerIsAdmin: input.viewerIsAdmin,
            providerSessionId: chat.id,
          });
          if (generatedTitle && !isPlaceholderChatTitle(generatedTitle)) {
            await updateChatSettingsForUser({
              userId: auth.userId,
              chatId: chat.id,
              userKey: auth.userKey,
              title: generatedTitle,
            }).catch(() => {});
            sendSseEvent(controller, "title", { title: generatedTitle });
          }
        }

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
            session: finalSession
              ? toClientSession(finalSession)
              : toClientSession({ ...agentSession!, status: "idle" }),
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
            session: finalSession
              ? toClientSession(finalSession)
              : toClientSession({ ...agentSession!, status: "error" }),
            artifacts: artifactsPayload,
            meta: { totalToolCalls: completionResult?.toolCallsCount ?? 0, totalDurationMs: completionResult?.runDurationMs ?? 0 },
          });
        }
        // A stopped/failed first run should still get a real title instead of
        // staying "New chat" forever. Best-effort, after `done`.
        if (isFirstExchange) {
          const generatedTitle = await generateTitleWithTimeout({
            userMessage: content,
            assistantMessage: completionResult?.content ?? "",
            fallbackModel: chat.model,
            viewerIsAdmin: input.viewerIsAdmin,
            providerSessionId: chat.id,
          });
          if (generatedTitle && !isPlaceholderChatTitle(generatedTitle)) {
            await updateChatSettingsForUser({
              userId: auth.userId,
              chatId: chat.id,
              userKey: auth.userKey,
              title: generatedTitle,
            }).catch(() => {});
            sendSseEvent(controller, "title", { title: generatedTitle });
          }
        }
        safeClose(controller);
      } finally {
        activeAgents.delete(sessionId);
        agentSignals.delete(sessionId);
        clearGracefulStop(sessionId);
        agentLaunchLock.delete(chatId);
        // Backstop for paths that update the session row directly (abort /
        // execution error) instead of going through updateSessionStatus.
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
    agentLaunchLock.delete(chatId);
    throw error;
  }
}
