import type { Chat, Message } from "@prisma/client";

import { decryptString, encryptString } from "@/lib/crypto";
import {
  decodeUserAttachmentsPayload,
  type ChatDetail,
  type ChatListItem,
  type ChatMessage,
  type ChatToolCall,
  type MessageAttachmentRef,
  type MessageSegment,
} from "@/lib/chat-types";
import {
  buildActivePath,
  collectSubtreeIds,
  variantInfoByMessageId,
  type VariantInfo,
} from "@/lib/chat-tree";
import { prisma } from "@/lib/prisma";
import { deleteHostWorkspace } from "@/lib/agent/workspace";

type ChatWithLatestMessage = Chat & {
  messages: Message[];
  ownerDevice?: { name: string } | null;
};

/**
 * Validate + normalize a persisted ChatToolCall JSON array. Older rows only
 * store {toolCallId, toolName, status, durationMs}; newer rows also carry
 * arguments/output/error. We accept both and strip anything malformed so a
 * single bad row never breaks the whole chat.
 */
export function normalizeToolCalls(raw: unknown): ChatToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChatToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const tc = item as Record<string, unknown>;
    if (typeof tc.toolCallId !== "string" || typeof tc.toolName !== "string") continue;
    const status = tc.status === "running" || tc.status === "success" || tc.status === "error" ? tc.status : "running";
    const call: ChatToolCall = {
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      status,
    };
    if (typeof tc.durationMs === "number") call.durationMs = tc.durationMs;
    if (tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)) {
      call.arguments = tc.arguments as Record<string, unknown>;
    }
    if (typeof tc.output === "string") call.output = tc.output;
    if (typeof tc.error === "string") call.error = tc.error;
    out.push(call);
  }
  return out.length ? out : undefined;
}

export function normalizeSegments(raw: unknown): MessageSegment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MessageSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const seg = item as Record<string, unknown>;
    if (typeof seg.text !== "string") continue;
    if (typeof seg.beforeToolIndex !== "number") continue;
    out.push({ text: seg.text, beforeToolIndex: seg.beforeToolIndex });
  }
  return out.length ? out : undefined;
}

function decryptMessage(
  row: Message,
  userKey: Buffer,
  variant?: VariantInfo,
): ChatMessage {
  const rawToolCalls = row.encryptedToolCalls
    ? decryptString(row.encryptedToolCalls, userKey)
    : undefined;
  const rawReasoningSegments = row.encryptedReasoningSegments
    ? decryptString(row.encryptedReasoningSegments, userKey)
    : undefined;
  const rawContentSegments = row.encryptedContentSegments
    ? decryptString(row.encryptedContentSegments, userKey)
    : undefined;
  return {
    id: row.id,
    role: row.role as ChatMessage["role"],
    parentId: row.parentId ?? null,
    ...(variant ? { variantIndex: variant.index, variantCount: variant.count } : {}),
    content: decryptString(row.encryptedContent, userKey),
    reasoning: row.encryptedReasoning
      ? decryptString(row.encryptedReasoning, userKey)
      : undefined,
    reasoningSegments: rawReasoningSegments
      ? normalizeSegments(safeJson(rawReasoningSegments))
      : undefined,
    contentSegments: rawContentSegments
      ? normalizeSegments(safeJson(rawContentSegments))
      : undefined,
    toolPayload: row.encryptedToolPayload
      ? decryptString(row.encryptedToolPayload, userKey)
      : undefined,
    toolCalls: rawToolCalls ? normalizeToolCalls(safeJson(rawToolCalls)) : undefined,
    usagePromptTokens: row.usagePromptTokens ?? undefined,
    usageCompletionTokens: row.usageCompletionTokens ?? undefined,
    usageTotalTokens: row.usageTotalTokens ?? undefined,
    usageCachedTokens: row.usageCachedTokens ?? undefined,
    energyJoules: row.energyJoules ?? undefined,
    energyKwh: row.energyKwh ?? undefined,
    energyDurationSeconds: row.energyDurationSeconds ?? undefined,
    providerModel: row.providerModel ?? undefined,
    ttftMs: row.ttftMs ?? undefined,
    avgTokensPerSecond: row.avgTokensPerSecond ?? undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function chatToListItem(
  chat: ChatWithLatestMessage,
  userKey: Buffer,
  previewMessage?: { encryptedContent: string } | null,
): ChatListItem {
  const latest = previewMessage ?? chat.messages[0];
  const preview = latest
    ? decryptString(latest.encryptedContent, userKey).slice(0, 120)
    : "No messages yet";

  return {
    id: chat.id,
    title: decryptString(chat.encryptedTitle, userKey),
    model: chat.model,
    webSearchEnabled: chat.webSearchEnabled,
    agentModeLocked: chat.agentModeLocked,
    customAgentId: chat.customAgentId ?? null,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
    lastMessagePreview: preview,
    ownerKind: chat.ownerKind === "desktop" ? "desktop" : "cloud",
    ownerDeviceId: chat.ownerDeviceId ?? null,
    ownerDeviceName: chat.ownerDevice?.name ?? null,
    detachedAt: chat.detachedAt ? chat.detachedAt.toISOString() : null,
    clientOrigin: chat.clientOrigin ?? null,
  };
}

export async function createChatForUser(input: {
  userId: string;
  userKey: Buffer;
  model: string;
  webSearchEnabled: boolean;
  title?: string;
  customAgentId?: string | null;
}): Promise<ChatListItem> {
  const title = input.title?.trim() || "New chat";
  const chat = await prisma.chat.create({
    data: {
      userId: input.userId,
      encryptedTitle: encryptString(title, input.userKey),
      model: input.model,
      webSearchEnabled: input.webSearchEnabled,
      customAgentId: input.customAgentId ?? null,
    },
    include: {
      messages: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });

  return chatToListItem(chat, input.userKey);
}

const DEFAULT_CHAT_PAGE_SIZE = 100;
const MAX_CHAT_PAGE_SIZE = 200;

/**
 * Opaque pagination cursor: base64url of `${updatedAt.toISOString()}|${id}`.
 * Decoding is defensive — any malformed cursor is ignored (treated as the
 * first page) rather than throwing a 500.
 */
function encodeChatCursor(chat: { updatedAt: Date; id: string }): string {
  return Buffer.from(`${chat.updatedAt.toISOString()}|${chat.id}`, "utf8").toString("base64url");
}

function decodeChatCursor(cursor: string | undefined): { updatedAt: Date; id: string } | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const sep = raw.indexOf("|");
    if (sep < 0) return null;
    const updatedAt = new Date(raw.slice(0, sep));
    const id = raw.slice(sep + 1);
    if (!id || Number.isNaN(updatedAt.getTime())) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

export async function listChatsForUser(
  userId: string,
  userKey: Buffer,
  opts?: { limit?: number; cursor?: string },
): Promise<{ chats: ChatListItem[]; hasMore: boolean; nextCursor: string | null }> {
  // Cap the sidebar page so a heavy user's many chats don't decrypt/sort
  // unbounded. Default 100 matches the existing UI. Cursor pagination is
  // keyed on (updatedAt, id) so same-millisecond rows page deterministically.
  const limit = Math.min(Math.max(opts?.limit ?? DEFAULT_CHAT_PAGE_SIZE, 1), MAX_CHAT_PAGE_SIZE);
  const cursor = decodeChatCursor(opts?.cursor);
  const chats = await prisma.chat.findMany({
    where: {
      userId,
      nativeStaging: false,
      ...(cursor
        ? {
            OR: [
              { updatedAt: { lt: cursor.updatedAt } },
              { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    include: {
      messages: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      ownerDevice: { select: { name: true } },
    },
  });
  // Drop the extra row used only to detect "has more".
  const hasMore = chats.length > limit;
  if (hasMore) chats.pop();

  // Preview the active branch leaf rather than whichever sibling row was
  // written last (rerolls/edits leave hidden siblings with newer timestamps).
  const activeLeafIds = chats
    .map((chat) => chat.activeLeafId)
    .filter((id): id is string => Boolean(id));
  const previewById = new Map<string, { id: string; encryptedContent: string }>();
  if (activeLeafIds.length > 0) {
    const previewRows = await prisma.message.findMany({
      where: { id: { in: activeLeafIds } },
      select: { id: true, encryptedContent: true },
    });
    for (const row of previewRows) previewById.set(row.id, row);
  }

  const items = chats
    .map((chat) => {
      try {
        return chatToListItem(
          chat,
          userKey,
          chat.activeLeafId ? previewById.get(chat.activeLeafId) ?? chat.messages[0] : chat.messages[0],
        );
      } catch {
        return null;
      }
    })
    .filter((c): c is ChatListItem => c !== null);

  // Cursor is derived from the last DB row (the paging key), not the last
  // successfully-decrypted item, so one bad row can't strand pagination.
  const last = chats[chats.length - 1];
  const nextCursor = hasMore && last ? encodeChatCursor(last) : null;

  return { chats: items, hasMore, nextCursor };
}

export async function getChatDetailForUser(
  userId: string,
  chatId: string,
  userKey: Buffer,
): Promise<ChatDetail | null> {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, userId, nativeStaging: false },
    include: {
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
      agentSession: {
        select: { id: true, status: true },
      },
      ownerDevice: { select: { name: true } },
    },
  });

  if (!chat) return null;

  // Only the active branch is part of the visible transcript. Sibling
  // variants (rerolls/edits) stay in the DB, and each visible message carries
  // its position/count so the UI can render the swipe arrows.
  const activePath = buildActivePath(chat.messages, chat.activeLeafId);
  const variants = variantInfoByMessageId(chat.messages);

  return {
    id: chat.id,
    title: decryptString(chat.encryptedTitle, userKey),
    model: chat.model,
    webSearchEnabled: chat.webSearchEnabled,
    agentModeLocked: chat.agentModeLocked,
    customAgentId: chat.customAgentId ?? null,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
    messages: activePath
      .map((msg) => {
        try {
          return decryptMessage(msg, userKey, variants.get(msg.id));
        } catch {
          return null;
        }
      })
      .filter((m): m is ChatMessage => m !== null),
    agentSession: chat.agentSession
      ? { id: chat.agentSession.id, status: chat.agentSession.status }
      : null,
    ownerKind: chat.ownerKind === "desktop" ? "desktop" : "cloud",
    ownerDeviceId: chat.ownerDeviceId ?? null,
    ownerDeviceName: chat.ownerDevice?.name ?? null,
    detachedAt: chat.detachedAt ? chat.detachedAt.toISOString() : null,
    clientOrigin: chat.clientOrigin ?? null,
  };
}

export async function updateChatSettingsForUser(input: {
  userId: string;
  chatId: string;
  userKey: Buffer;
  model?: string;
  webSearchEnabled?: boolean;
  title?: string;
  customAgentId?: string | null;
}): Promise<ChatDetail | null> {
  const existing = await prisma.chat.findFirst({
    where: { id: input.chatId, userId: input.userId, nativeStaging: false },
    include: { messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] }, agentSession: { select: { id: true, status: true } }, ownerDevice: { select: { name: true } } },
  });

  if (!existing) return null;

  const updated = await prisma.chat.update({
    where: { id: input.chatId },
    data: {
      model: input.model ?? existing.model,
      webSearchEnabled:
        typeof input.webSearchEnabled === "boolean"
          ? input.webSearchEnabled
          : existing.webSearchEnabled,
      encryptedTitle:
        typeof input.title === "string"
          ? encryptString(input.title.trim() || "New chat", input.userKey)
          : existing.encryptedTitle,
      // Allow explicitly clearing (null) or setting the agent binding.
      customAgentId:
        input.customAgentId === undefined
          ? existing.customAgentId
          : input.customAgentId,
    },
    include: { messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] }, agentSession: { select: { id: true, status: true } }, ownerDevice: { select: { name: true } } },
  });

  const activePath = buildActivePath(updated.messages, updated.activeLeafId);
  const variants = variantInfoByMessageId(updated.messages);

  return {
    id: updated.id,
    title: decryptString(updated.encryptedTitle, input.userKey),
    model: updated.model,
    webSearchEnabled: updated.webSearchEnabled,
    agentModeLocked: updated.agentModeLocked,
    customAgentId: updated.customAgentId ?? null,
    createdAt: updated.createdAt.toISOString(),
    updatedAt: updated.updatedAt.toISOString(),
    // Some legacy rows may not decrypt (e.g. a key migration in progress or a
    // pre-production row). Rather than failing the whole PATCH, return those
    // messages as empty placeholders so the chat remains usable.
    messages: activePath.map((msg) => {
      try {
        return decryptMessage(msg, input.userKey, variants.get(msg.id));
      } catch {
        return {
          id: msg.id,
          role: msg.role as ChatMessage["role"],
          parentId: msg.parentId ?? null,
          content: "",
          createdAt: msg.createdAt.toISOString(),
        } as ChatMessage;
      }
    }),
    agentSession: updated.agentSession
      ? { id: updated.agentSession.id, status: updated.agentSession.status }
      : null,
    ownerKind: updated.ownerKind === "desktop" ? "desktop" : "cloud",
    ownerDeviceId: updated.ownerDeviceId ?? null,
    ownerDeviceName: updated.ownerDevice?.name ?? null,
    detachedAt: updated.detachedAt ? updated.detachedAt.toISOString() : null,
    clientOrigin: updated.clientOrigin ?? null,
  };
}

export async function deleteChatForUser(userId: string, chatId: string): Promise<boolean> {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, userId, nativeStaging: false },
    include: { agentSession: { select: { id: true } } },
  });
  if (!chat) return false;

  if (chat.agentSession) {
    try {
      // Host workspaces may have been created keyed by either chatId (sessions
      // route) or the agent session id (execute/files routes). Delete both
      // candidate dirs idempotently so neither orphans.
      await deleteHostWorkspace(chatId);
      await deleteHostWorkspace(chat.agentSession.id);
    } catch {
      // best-effort; don't block chat deletion
    }
  }

  const deleted = await prisma.chat.deleteMany({
    where: { id: chatId, userId },
  });

  return deleted.count > 0;
}

const MAX_MESSAGES_PER_CHAT = 500;
const PRUNE_INTERVAL = 50;

export async function appendMessageToChat(input: {
  chatId: string;
  role: "system" | "user" | "assistant" | "tool";
  /**
   * Explicit parent override for branched writes (reroll / edit). When omitted,
   * the message is appended to the chat's current active leaf — the normal
   * linear case.
   */
  parentId?: string | null;
  content: string;
  userKey: Buffer;
  reasoning?: string;
  reasoningSegments?: MessageSegment[];
  contentSegments?: MessageSegment[];
  toolPayload?: string;
  toolCalls?: ChatToolCall[];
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
}): Promise<ChatMessage> {
  const message = await prisma.$transaction(async (tx) => {
    let parentId: string | null;
    if (input.parentId !== undefined) {
      parentId = input.parentId;
    } else {
      const chat = await tx.chat.findUnique({
        where: { id: input.chatId },
        select: { activeLeafId: true },
      });
      parentId = chat?.activeLeafId ?? null;
    }

    const created = await tx.message.create({
      data: {
        chatId: input.chatId,
        parentId,
        role: input.role,
        encryptedContent: encryptString(input.content, input.userKey),
        encryptedReasoning: input.reasoning
          ? encryptString(input.reasoning, input.userKey)
          : null,
        encryptedReasoningSegments: input.reasoningSegments?.length
          ? encryptString(JSON.stringify(input.reasoningSegments), input.userKey)
          : null,
        encryptedContentSegments: input.contentSegments?.length
          ? encryptString(JSON.stringify(input.contentSegments), input.userKey)
          : null,
        encryptedToolPayload: input.toolPayload
          ? encryptString(input.toolPayload, input.userKey)
          : null,
        encryptedToolCalls: input.toolCalls?.length
          ? encryptString(JSON.stringify(input.toolCalls), input.userKey)
          : null,
        usagePromptTokens: input.usagePromptTokens,
        usageCompletionTokens: input.usageCompletionTokens,
        usageTotalTokens: input.usageTotalTokens,
        usageCachedTokens: input.usageCachedTokens,
        energyJoules: input.energyJoules,
        energyKwh: input.energyKwh,
        energyDurationSeconds: input.energyDurationSeconds,
        providerModel: input.providerModel,
        ttftMs: input.ttftMs,
        avgTokensPerSecond: input.avgTokensPerSecond,
      },
    });

    // The new message becomes the tip of the active branch. In a linear chat
    // this is just the append; after a reroll/edit it re-points the chat at the
    // freshly created variant.
    await tx.chat.update({
      where: { id: input.chatId },
      data: { activeLeafId: created.id },
    });

    return created;
  });

  const chatMessageCount = await prisma.message.count({ where: { chatId: input.chatId } });
  if (chatMessageCount - MAX_MESSAGES_PER_CHAT >= PRUNE_INTERVAL) {
    const oldest = await prisma.message.findMany({
      where: { chatId: input.chatId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: chatMessageCount - MAX_MESSAGES_PER_CHAT,
      select: { id: true },
    });
    await prisma.message.deleteMany({
      where: { id: { in: oldest.map((m) => m.id) } },
    });
  }

  // Attach swipe position/count so a freshly appended variant immediately
  // renders "2/2" (and the previous sibling can be reached with the arrows).
  let variant: VariantInfo | undefined;
  if (input.role !== "system" && input.role !== "tool") {
    const siblingCount = await prisma.message.count({
      where: { chatId: input.chatId, role: input.role, parentId: message.parentId },
    });
    if (siblingCount > 1) variant = { index: siblingCount, count: siblingCount };
  }

  return decryptMessage(message, input.userKey, variant);
}

export async function getChatByIdForUser(userId: string, chatId: string): Promise<Chat | null> {
  return prisma.chat.findFirst({ where: { id: chatId, userId, nativeStaging: false } });
}

export async function getChatWithAgentSessionByIdForUser(userId: string, chatId: string): Promise<(Chat & { agentSession: { id: string; status: string } | null }) | null> {
  return prisma.chat.findFirst({
    where: { id: chatId, userId, nativeStaging: false },
    include: { agentSession: { select: { id: true, status: true } } },
  });
}

export async function deleteMessageForUser(userId: string, chatId: string, messageId: string): Promise<boolean> {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, userId },
    select: { activeLeafId: true },
  });
  if (!chat) return false;

  const rows = await prisma.message.findMany({
    where: { chatId },
    select: { id: true, parentId: true, role: true, createdAt: true },
  });
  const message = rows.find((r) => r.id === messageId);
  if (!message) return false;

  // Deleting a message deletes the branch it heads, otherwise its children
  // would be orphaned by a dangling parentId.
  const subtree = collectSubtreeIds(rows, messageId);
  const ids = [messageId, ...subtree];
  const deletingActiveLeaf = Boolean(chat.activeLeafId && ids.includes(chat.activeLeafId));

  await prisma.$transaction(async (tx) => {
    await tx.message.deleteMany({ where: { id: { in: ids } } });
    if (deletingActiveLeaf) {
      await tx.chat.update({
        where: { id: chatId },
        data: { activeLeafId: message.parentId ?? null },
      });
    }
  });
  return true;
}

/**
 * Append continuation text to an existing assistant message. Used by the
 * "Continue generating" flow: the model resumes after a truncation and its new
 * output is grafted onto the same persisted message so the full response stays
 * coherent. Returns the updated message (decrypted) or null if not found.
 *
 * `reasoning` continues are not supported — only content segments are appended.
 */
export async function appendContentToMessageForUser(input: {
  userId: string;
  chatId: string;
  messageId: string;
  userKey: Buffer;
  appendContent: string;
}): Promise<ChatMessage | null> {
  const updated = await prisma.$transaction(async (tx) => {
    const message = await tx.message.findFirst({
      where: { id: input.messageId, chatId: input.chatId, chat: { userId: input.userId } },
    });
    if (!message) return null;

    const existingContent = decryptString(message.encryptedContent, input.userKey);
    return tx.message.update({
      where: { id: input.messageId },
      data: {
        encryptedContent: encryptString(existingContent + input.appendContent, input.userKey),
      },
    });
  });

  if (!updated) return null;
  return decryptMessage(updated, input.userKey);
}

/**
 * Append a content segment that was emitted on the *tail* of a message (after
 * the last tool call). Used by the agent "Continue generating" flow so the
 * continued text is persisted in the same ordered-segment structure the
 * timeline renders. `beforeToolIndex` is set to the existing tool-call count so
 * the continuation renders after everything else.
 */
export async function appendTailSegmentToMessageForUser(input: {
  userId: string;
  chatId: string;
  messageId: string;
  userKey: Buffer;
  segmentText: string;
  beforeToolIndex: number;
}): Promise<ChatMessage | null> {
  const updated = await prisma.$transaction(async (tx) => {
    const message = await tx.message.findFirst({
      where: { id: input.messageId, chatId: input.chatId, chat: { userId: input.userId } },
    });
    if (!message) return null;

    const existingSegmentsRaw = message.encryptedContentSegments
      ? decryptString(message.encryptedContentSegments, input.userKey)
      : "[]";
    const existingSegments = (safeJson(existingSegmentsRaw) ?? []) as MessageSegment[];
    existingSegments.push({ text: input.segmentText, beforeToolIndex: input.beforeToolIndex });

    const existingContent = decryptString(message.encryptedContent, input.userKey);

    return tx.message.update({
      where: { id: input.messageId },
      data: {
        encryptedContent: encryptString(existingContent + input.segmentText, input.userKey),
        encryptedContentSegments: encryptString(JSON.stringify(existingSegments), input.userKey),
      },
    });
  });

  if (!updated) return null;
  return decryptMessage(updated, input.userKey);
}

type ConversationMessage = { role: "system" | "user" | "assistant"; content: string };
type MinimalMessageRow = { id: string; parentId: string | null; role: string; createdAt: Date };
const CONVERSATION_ROLES = new Set(["system", "user", "assistant"]);
const DEFAULT_CONTEXT_MESSAGES = 30;

/**
 * Load the cheap structural columns for a chat's whole message tree. Ciphertext
 * is deliberately excluded so a long chat's context build does not decrypt
 * hundreds of (possibly huge) tool outputs just to walk the ancestor chain.
 */
async function loadChatTree(userId: string, chatId: string): Promise<{
  activeLeafId: string | null;
  rows: MinimalMessageRow[];
} | null> {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, userId },
    select: { activeLeafId: true },
  });
  if (!chat) return null;

  const rows = await prisma.message.findMany({
    where: { chatId },
    select: { id: true, parentId: true, role: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return { activeLeafId: chat.activeLeafId, rows };
}

/**
 * Materialize (decrypt) only the selected path rows that will be sent to the
 * model, preserving chronological order.
 */
async function materializeConversation(
  path: MinimalMessageRow[],
  userKey: Buffer,
  maxMessages: number,
): Promise<ConversationMessage[]> {
  const selected = path
    .filter((row) => CONVERSATION_ROLES.has(row.role))
    .slice(-Math.max(1, maxMessages));
  if (selected.length === 0) return [];

  const full = await prisma.message.findMany({
    where: { id: { in: selected.map((row) => row.id) } },
    select: { id: true, role: true, encryptedContent: true },
  });
  const byId = new Map(full.map((row) => [row.id, row] as const));

  const out: ConversationMessage[] = [];
  for (const row of selected) {
    const found = byId.get(row.id);
    if (!found) continue;
    out.push({
      role: found.role as ConversationMessage["role"],
      content: decryptString(found.encryptedContent, userKey),
    });
  }
  return out;
}

export async function getConversationForModel(input: {
  userId: string;
  chatId: string;
  userKey: Buffer;
  maxMessages?: number;
}): Promise<ConversationMessage[]> {
  const tree = await loadChatTree(input.userId, input.chatId);
  if (!tree) return [];
  const path = buildActivePath(tree.rows, tree.activeLeafId);
  return materializeConversation(path, input.userKey, input.maxMessages ?? DEFAULT_CONTEXT_MESSAGES);
}

/**
 * Build model context from an explicit message (treated as the leaf) instead of
 * the chat's active leaf. Used by reroll: the conversation must end at the user
 * message whose assistant reply is being regenerated, NOT at the (possibly
 * later) active branch tip.
 *
 * `includeLeaf: false` returns only the ancestors — the shape the agent
 * orchestrator expects (it appends the user message itself).
 */
export async function getConversationForModelFromLeaf(input: {
  userId: string;
  chatId: string;
  userKey: Buffer;
  leafId: string;
  includeLeaf?: boolean;
  maxMessages?: number;
}): Promise<ConversationMessage[]> {
  const tree = await loadChatTree(input.userId, input.chatId);
  if (!tree) return [];
  const path = buildActivePath(tree.rows, input.leafId);
  if (input.includeLeaf === false) path.pop();
  return materializeConversation(path, input.userKey, input.maxMessages ?? DEFAULT_CONTEXT_MESSAGES);
}

/**
 * Decrypt the attachment references stored on a user message. Used when a
 * reroll re-runs the original turn and needs the same attachments in context.
 */
export async function getMessageAttachmentRefsForUser(input: {
  userId: string;
  chatId: string;
  messageId: string;
  userKey: Buffer;
}): Promise<MessageAttachmentRef[]> {
  const row = await prisma.message.findFirst({
    where: { id: input.messageId, chatId: input.chatId, chat: { userId: input.userId } },
    select: { encryptedToolPayload: true },
  });
  if (!row?.encryptedToolPayload) return [];
  try {
    return decodeUserAttachmentsPayload(
      decryptString(row.encryptedToolPayload, input.userKey),
    );
  } catch {
    return [];
  }
}
