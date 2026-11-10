import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; userId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId, userId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const leavingSelf = userId === auth.userId;
    if (leavingSelf) {
      const workspace = await prisma.filespaceWorkspace.findUnique({
        where: { id: workspaceId },
        select: { creatorId: true },
      });
      if (workspace?.creatorId === auth.userId) {
        throw new FilespaceError(
          "The owner cannot leave. Delete the workspace instead.",
          409,
        );
      }
    } else {
      await requireWorkspaceOwner(workspaceId, auth.userId);
    }

    const member = await prisma.filespaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { id: true, role: true },
    });
    if (!member) throw new FilespaceError("Member not found.", 404);
    if (member.role === "owner") {
      throw new FilespaceError("The owner cannot be removed.", 409);
    }

    await prisma.filespaceMember.delete({ where: { id: member.id } });
    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: leavingSelf ? "member.left" : "member.removed",
    });

    return NextResponse.json({
      ok: true,
      rekeyRecommended: true,
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
