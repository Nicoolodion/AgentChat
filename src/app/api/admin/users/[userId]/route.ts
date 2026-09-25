import { NextResponse } from "next/server";
import { z } from "zod";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { deleteUserAccount } from "@/lib/admin-users";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";

const schema = z.object({
  confirmUsername: z.string().min(1).max(64),
});

/**
 * DELETE /api/admin/users/[userId] — permanently remove an account and all of
 * its data (chats, workspaces, uploads, sessions, tokens, ...). The caller
 * must echo the exact username in `confirmUsername`.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { userId } = await params;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("Username confirmation required.", 400);

  const target = await prisma.user.findUnique({
    where: { id: userId },
    select: { username: true },
  });
  if (!target) return jsonError("User not found.", 404);

  if (parsed.data.confirmUsername.trim().toLowerCase() !== target.username.toLowerCase()) {
    return jsonError("Username does not match — deletion cancelled.", 400);
  }

  const result = await deleteUserAccount(userId);
  if (!result.ok) return jsonError(result.error, result.status);

  logAdminAction("User deleted", {
    username: guard.auth.username,
    target: target.username,
    chats: result.deletedChats,
    workspaces: result.deletedWorkspaces,
  });
  log.info("[Admin] Account data removed", { target: target.username, id: userId });

  return NextResponse.json({
    ok: true,
    deleted: { username: target.username, chats: result.deletedChats },
  });
}
