import { NextResponse } from "next/server";
import { z } from "zod";

import {
  deleteChatForUser,
  getChatDetailForUser,
  updateChatSettingsForUser,
} from "@/lib/chat-store";
import { getCustomAgentForUser } from "@/lib/custom-agents";
import { isAdminIdentity } from "@/lib/admin";
import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";
import { getChatByIdForUser } from "@/lib/chat-store";
import { isModelAllowedForViewer, normalizeDefaultModel } from "@/lib/providers";

const updateSchema = z.object({
  model: z.string().min(1).max(150).optional(),
  webSearchEnabled: z.boolean().optional(),
  title: z.string().max(120).optional(),
  customAgentId: z.string().min(1).max(64).nullable().optional(),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { chatId } = await context.params;
  if (chatId === "new-chat") {
    return NextResponse.json({ error: "Invalid chat ID" }, { status: 400 });
  }
  const chat = await getChatDetailForUser(auth.userId, chatId, auth.userKey);
  if (!chat) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }

  return NextResponse.json({ chat });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid update payload." }, { status: 400 });
  }

  const { chatId } = await context.params;
  const existingChat = await getChatByIdForUser(auth.userId, chatId);
  if (!existingChat) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }
  const ownershipBlock = await getChatWriteBlock(existingChat);
  if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

  if (
    parsed.data.model &&
    !isModelAllowedForViewer(normalizeDefaultModel(parsed.data.model), isAdminIdentity(auth))
  ) {
    return NextResponse.json({ error: "This model is not available to your account." }, { status: 403 });
  }

  if (
    parsed.data.customAgentId &&
    !(await getCustomAgentForUser(auth.userId, parsed.data.customAgentId))
  ) {
    return NextResponse.json({ error: "Custom agent not found." }, { status: 404 });
  }

  const updated = await updateChatSettingsForUser({
    userId: auth.userId,
    chatId,
    userKey: auth.userKey,
    model: parsed.data.model,
    webSearchEnabled: parsed.data.webSearchEnabled,
    title: parsed.data.title,
    customAgentId: parsed.data.customAgentId,
  });

  if (!updated) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }

  return NextResponse.json({ chat: updated });
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { chatId } = await context.params;
  const existingChat = await getChatByIdForUser(auth.userId, chatId);
  if (!existingChat) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }
  const ownershipBlock = await getChatWriteBlock(existingChat);
  if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

  const deleted = await deleteChatForUser(auth.userId, chatId);
  if (!deleted) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }

  return NextResponse.json({ ok: true });
}
