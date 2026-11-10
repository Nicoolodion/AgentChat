import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { FilespaceError, isUniqueConstraintError } from "@/lib/filespace/errors";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import { parseKeyEnvelope } from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/filespace/invites/:inviteId/accept
 * The invitee's browser unwraps the workspace key with the one-time invite
 * code and re-wraps it for their own vault public key. The server only sees
 * that new envelope.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ inviteId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "invite");
    const { inviteId } = await context.params;
    const body = await readFilespaceJson(request);
    const envelope = parseKeyEnvelope(body.wrappedWorkspaceKey, "Workspace key envelope");

    const invite = await prisma.filespaceInvite.findUnique({
      where: { id: inviteId },
      include: {
        workspace: {
          select: {
            id: true,
            encryptedMetadata: true,
            creatorId: true,
            createdAt: true,
          },
        },
      },
    });

    if (!invite || invite.invitedUserId !== auth.userId) {
      throw new FilespaceError("Invitation not found.", 404);
    }
    if (invite.expiresAt.getTime() <= Date.now()) {
      await prisma.filespaceInvite.delete({ where: { id: invite.id } }).catch(() => undefined);
      throw new FilespaceError("This invitation has expired.", 410);
    }

    const vault = await prisma.filespaceVault.findUnique({
      where: { userId: auth.userId },
      select: { publicKey: true },
    });
    if (!vault) {
      throw new FilespaceError("Set up your filespace vault before accepting.", 409);
    }

    const memberCount = await prisma.filespaceMember.count({
      where: { workspaceId: invite.workspaceId },
    });
    if (memberCount >= 8) {
      throw new FilespaceError("This workspace already has the maximum of 8 members.", 409);
    }

    try {
      await prisma.$transaction(async (tx) => {
        await tx.filespaceMember.create({
          data: {
            workspaceId: invite.workspaceId,
            userId: auth.userId,
            role: "member",
            wrappedWorkspaceKey: envelope.text,
            ephemeralPublicKey: envelope.ephemeralPublicKey,
            keyIv: envelope.iv,
          },
        });
        await tx.filespaceInvite.delete({ where: { id: invite.id } });
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new FilespaceError("You are already a member of this workspace.", 409);
      }
      throw error;
    }

    await recordFilespaceEvent({
      workspaceId: invite.workspaceId,
      actorId: auth.userId,
      type: "invite.accepted",
    });

    return NextResponse.json({
      workspace: {
        id: invite.workspace.id,
        encryptedMetadata: invite.workspace.encryptedMetadata,
        creatorId: invite.workspace.creatorId,
        createdAt: invite.workspace.createdAt.toISOString(),
        role: "member",
      },
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
