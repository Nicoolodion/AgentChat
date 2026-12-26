import { z } from "zod";

import { NativeApiError, type NativeAgentSessionInfo } from "@native-protocol";
import { getChatByIdForUser } from "@/lib/chat-store";
import { prisma } from "@/lib/prisma";
import { sandboxCreateWorkspace, sandboxHealthCheck } from "@/lib/agent/sandbox";
import { createHostWorkspace, deleteHostWorkspace } from "@/lib/agent/workspace";
import { toNativeSessionInfo } from "@/lib/native/cloud-mode";
import { nativeError, nativeJson, readNativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { getChatWriteBlock } from "@/lib/native/ownership";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const createSchema = z.object({ chatId: z.string().min(1).max(120) }).strict();
const ACTIVE_STATUSES = ["thinking", "executing"];

/** POST /api/native/v1/agent/sessions — ensure/reactivate an agent session for a cloud chat. */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;
  try {
    const parsed = createSchema.safeParse(await readNativeJson(request, 8 * 1024));
    if (!parsed.success) return nativeError("invalid_request", "Invalid request body.", 400);
    const { chatId } = parsed.data;
    const chat = await getChatByIdForUser(ctx.auth.userId, chatId);
    if (!chat) return nativeError("chat_not_found", "Chat not found.", 404);
    const block = await getChatWriteBlock(chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });

    const existing = await prisma.agentSession.findUnique({ where: { chatId } });
    if (existing && ACTIVE_STATUSES.includes(existing.status)) {
      return nativeJson<{ session: NativeAgentSessionInfo }>(
        { session: toNativeSessionInfo(existing, chatId) },
        200,
      );
    }
    if (existing && chat.agentModeLocked === true) {
      const reactivated = await prisma.agentSession.update({
        where: { id: existing.id },
        data: { status: "idle", errorMessage: null, completedAt: null },
      });
      return nativeJson<{ session: NativeAgentSessionInfo }>(
        { session: toNativeSessionInfo(reactivated, chatId) },
        200,
      );
    }
    if (existing && !["completed", "error"].includes(existing.status)) {
      return nativeJson<{ session: NativeAgentSessionInfo }>(
        { session: toNativeSessionInfo(existing, chatId) },
        200,
      );
    }
    if (existing) {
      await deleteHostWorkspace(existing.id).catch(() => undefined);
      await prisma.agentSession.delete({ where: { id: existing.id } });
    }

    const session = await prisma.agentSession.create({
      data: { chatId, userId: ctx.auth.userId, status: "idle", workspacePath: "" },
    });
    await createHostWorkspace(session.id).catch(() => undefined);
    const healthy = await sandboxHealthCheck().catch(() => false);
    if (healthy) await sandboxCreateWorkspace(session.id).catch(() => undefined);
    if (chat.agentModeLocked !== true) {
      await prisma.chat.update({ where: { id: chatId }, data: { agentModeLocked: true } });
    }
    return nativeJson<{ session: NativeAgentSessionInfo }>(
      { session: toNativeSessionInfo(session, chatId) },
      201,
    );
  } catch (error) {
    return toNativeErrorResponse(error, "native-agent-sessions");
  }
}
