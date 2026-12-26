import { z } from "zod";

import {
  createChatForUser,
  getChatDetailForUser,
  listChatsForUser,
} from "@/lib/chat-store";
import { getCustomAgentForUser } from "@/lib/custom-agents";
import { nativeJson, requireNativeRequest, nativeError, readNativeJson, toNativeErrorResponse } from "@/lib/native/http";
import { resolveNativeChatModel, toNativeChatDetail, toNativeChatSummary } from "@/lib/native/cloud-mode";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const createSchema = z
  .object({
    title: z.string().max(120).optional(),
    model: z.string().min(1).max(200).optional(),
    webSearchEnabled: z.boolean().optional(),
    customAgentId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

/** GET /api/native/v1/chats?limit=&cursor=&q= — cloud chats (never staging). */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const url = new URL(request.url);
    const limitRaw = url.searchParams.get("limit");
    const limitParsed = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const limit =
      limitParsed !== undefined && Number.isFinite(limitParsed) ? limitParsed : undefined;
    const result = await listChatsForUser(guard.ctx.auth.userId, guard.ctx.auth.userKey, {
      limit,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    let chats = result.chats.map(toNativeChatSummary);
    if (q) {
      chats = chats.filter(
        (chat) =>
          chat.title.toLowerCase().includes(q) ||
          chat.lastMessagePreview.toLowerCase().includes(q) ||
          chat.model.toLowerCase().includes(q),
      );
    }
    return nativeJson({ chats, hasMore: result.hasMore, nextCursor: result.nextCursor }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-chats");
  }
}

/** POST /api/native/v1/chats — create a cloud chat. */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const parsed = createSchema.safeParse(await readNativeJson(request, 32 * 1024));
    if (!parsed.success) {
      return nativeError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid chat payload.", 400);
    }
    const model = await resolveNativeChatModel(parsed.data.model, guard.ctx.isAdmin);
    const customAgentId = parsed.data.customAgentId ?? null;
    if (customAgentId && !(await getCustomAgentForUser(guard.ctx.auth.userId, customAgentId))) {
      return nativeError("not_found", "Custom agent not found.", 404);
    }
    const chat = await createChatForUser({
      userId: guard.ctx.auth.userId,
      userKey: guard.ctx.auth.userKey,
      model,
      webSearchEnabled: parsed.data.webSearchEnabled ?? false,
      title: parsed.data.title,
      customAgentId,
    });
    const detail = await getChatDetailForUser(guard.ctx.auth.userId, chat.id, guard.ctx.auth.userKey);
    return nativeJson({ chat: detail ? toNativeChatDetail(detail) : toNativeChatSummary(chat) }, 201);
  } catch (error) {
    return toNativeErrorResponse(error, "native-chats-create");
  }
}
