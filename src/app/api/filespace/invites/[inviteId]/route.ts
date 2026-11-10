import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Revoke (owner) or decline (invitee) an invitation. */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ inviteId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "invite");
    const { inviteId } = await context.params;

    const invite = await prisma.filespaceInvite.findUnique({
      where: { id: inviteId },
      select: {
        id: true,
        invitedUserId: true,
        workspaceId: true,
        workspace: { select: { creatorId: true } },
      },
    });
    if (!invite) throw new FilespaceError("Invitation not found.", 404);

    const isInvitee = invite.invitedUserId === auth.userId;
    const isOwner = invite.workspace.creatorId === auth.userId;
    if (!isInvitee && !isOwner) {
      throw new FilespaceError("Invitation not found.", 404);
    }

    await prisma.filespaceInvite.delete({ where: { id: invite.id } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
