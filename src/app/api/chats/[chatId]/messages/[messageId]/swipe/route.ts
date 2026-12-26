import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { log } from "@/lib/logger";
import { getChatByIdForUser, getChatDetailForUser } from "@/lib/chat-store";
import { deepestLeafId, findSibling } from "@/lib/chat-tree";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";
import { prisma } from "@/lib/prisma";

const schema = z.object({
  direction: z.union([z.literal("prev"), z.literal("next"), z.literal(-1), z.literal(1)]),
});

/**
 * POST /api/chats/:chatId/messages/:messageId/swipe
 *
 * Switch to the previous/next sibling variant of a message (reroll / edit).
 * Sets the chat's active leaf to the newest descendant of that sibling, which
 * is what restores the follow-up messages that were hidden when the branch was
 * created. Returns the freshly loaded active transcript.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ chatId: string; messageId: string }> },
) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid swipe payload." }, { status: 400 });
    }

    const { chatId, messageId } = await context.params;
    const chat = await getChatByIdForUser(auth.userId, chatId);
    if (!chat) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    const ownershipBlock = await getChatWriteBlock(chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    const rows = await prisma.message.findMany({
      where: { chatId },
      select: { id: true, parentId: true, role: true, createdAt: true },
    });

    const direction = parsed.data.direction === "prev" || parsed.data.direction === -1 ? -1 : 1;
    const sibling = findSibling(rows, messageId, direction);
    if (!sibling) {
      return NextResponse.json(
        { error: direction === -1 ? "No previous variant." : "No next variant." },
        { status: 400 },
      );
    }

    const leafId = deepestLeafId(rows, sibling.id) ?? sibling.id;
    await prisma.chat.update({
      where: { id: chatId },
      data: { activeLeafId: leafId },
    });

    const detail = await getChatDetailForUser(auth.userId, chatId, auth.userKey);
    if (!detail) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    return NextResponse.json({ chat: detail });
  } catch (error) {
    log.error("Swipe route error", { error: String(error) });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
