/**
 * Shared chat ownership / handoff-lease write guards.
 *
 * Used by web cookie routes and bearer native routes so detached desktop chats
 * and chats with an in-flight handoff reject every write with the same 409
 * error codes.
 */
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

export type ChatOwnershipFields = {
  id: string;
  userId: string;
  nativeStaging: boolean;
  ownerKind: string;
  ownerDeviceId: string | null;
  detachedAt: Date | null;
  clientOrigin: string | null;
};

export type ChatWriteBlock = {
  status: number;
  code: "chat_owned_by_desktop" | "chat_detached" | "chat_staging" | "handoff_state_conflict";
  message: string;
  details?: Record<string, unknown>;
};

export const ACTIVE_HANDOFF_STATUSES = ["preparing", "uploading", "ready", "committing"] as const;

export async function getActiveHandoffForChat(
  chatId: string,
  opts?: { excludeHandoffId?: string },
): Promise<{ id: string; direction: string; status: string } | null> {
  const row = await prisma.nativeHandoff.findFirst({
    where: {
      chatId,
      status: { in: [...ACTIVE_HANDOFF_STATUSES] },
      expiresAt: { gt: new Date() },
      ...(opts?.excludeHandoffId ? { id: { not: opts.excludeHandoffId } } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, direction: true, status: true },
  });
  return row;
}

/**
 * Returns a write block when the chat cannot accept mutations from a cloud/
 * web route: hidden staging chats, chats owned by a desktop device, or chats
 * with an active handoff lease. Returns null when writes are allowed.
 */
export async function getChatWriteBlock(
  chat: ChatOwnershipFields,
  opts?: { excludeHandoffId?: string; allowStaging?: boolean; allowDetached?: boolean },
): Promise<ChatWriteBlock | null> {
  if (chat.nativeStaging && !opts?.allowStaging) {
    return {
      status: 409,
      code: "chat_staging",
      message: "This chat is a hidden staging workspace and cannot be edited directly.",
      details: { chatId: chat.id },
    };
  }
  if (chat.ownerKind === "desktop" && !opts?.allowDetached) {
    return {
      status: 409,
      code: "chat_owned_by_desktop",
      message: "This chat is currently owned by your desktop app.",
      details: {
        chatId: chat.id,
        ownerDeviceId: chat.ownerDeviceId,
        detachedAt: chat.detachedAt ? chat.detachedAt.toISOString() : null,
      },
    };
  }
  const handoff = await getActiveHandoffForChat(chat.id, {
    excludeHandoffId: opts?.excludeHandoffId,
  });
  if (handoff) {
    return {
      status: 409,
      code: "handoff_state_conflict",
      message: "A handoff is in progress for this chat. Try again when it completes.",
      details: { handoffId: handoff.id, direction: handoff.direction, status: handoff.status },
    };
  }
  return null;
}

export function chatWriteBlockJson(block: ChatWriteBlock): NextResponse {
  return NextResponse.json(
    { error: block.message, code: block.code, ...(block.details ? { details: block.details } : {}) },
    { status: block.status },
  );
}
