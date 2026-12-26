import { z } from "zod";

import { NativeApiError } from "@native-protocol";
import {
  deleteChatForUser,
  getChatByIdForUser,
  getChatDetailForUser,
  updateChatSettingsForUser,
} from "@/lib/chat-store";
import { getCustomAgentForUser } from "@/lib/custom-agents";
import {
  isModelAllowedForViewer,
  normalizeDefaultModel,
} from "@/lib/providers";
import { nativeError, nativeJson, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { toNativeChatDetail } from "@/lib/native/cloud-mode";
import { getChatWriteBlock } from "@/lib/native/ownership";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const patchSchema = z
  .object({
    title: z.string().max(120).optional(),
    model: z.string().min(1).max(200).optional(),
    webSearchEnabled: z.boolean().optional(),
    customAgentId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

/** GET /api/native/v1/chats/:chatId — full detail (messages + ownership). */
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
    return nativeJson({ chat: toNativeChatDetail(detail) }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-chat");
  }
}

/** PATCH /api/native/v1/chats/:chatId — title/model/mode update (writes blocked when detached). */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { chatId } = await context.params;
    const parsed = patchSchema.safeParse(await readNativeJson(request, 32 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid update payload.", 400);
    }
    const chat = await getChatByIdForUser(guard.ctx.auth.userId, chatId);
    if (!chat) return nativeError("chat_not_found", "Chat not found.", 404);
    const block = await getChatWriteBlock(chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });

    if (parsed.data.model) {
      const normalized = normalizeDefaultModel(parsed.data.model);
      if (!isModelAllowedForViewer(normalized, guard.ctx.isAdmin)) {
        return nativeError("model_not_allowed", "This model is not available to your account.", 403);
      }
    }
    if (
      parsed.data.customAgentId &&
      !(await getCustomAgentForUser(guard.ctx.auth.userId, parsed.data.customAgentId))
    ) {
      return nativeError("not_found", "Custom agent not found.", 404);
    }
    const updated = await updateChatSettingsForUser({
      userId: guard.ctx.auth.userId,
      chatId,
      userKey: guard.ctx.auth.userKey,
      model: parsed.data.model ? normalizeDefaultModel(parsed.data.model) : undefined,
      webSearchEnabled: parsed.data.webSearchEnabled,
      title: parsed.data.title,
      customAgentId: parsed.data.customAgentId,
    });
    if (!updated) return nativeError("chat_not_found", "Chat not found.", 404);
    return nativeJson({ chat: toNativeChatDetail(updated) }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-chat-patch");
  }
}

/** DELETE /api/native/v1/chats/:chatId — delete cloud copy (allowed for detached chats too). */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { chatId } = await context.params;
    const deleted = await deleteChatForUser(guard.ctx.auth.userId, chatId);
    if (!deleted) return nativeError("chat_not_found", "Chat not found.", 404);
    return nativeJson({ ok: true }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-chat-delete");
  }
}
