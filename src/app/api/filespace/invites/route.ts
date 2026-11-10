import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/filespace/invites
 * Pending invitations for the signed-in account. The encrypted workspace
 * metadata is included so the invitee can preview the workspace name the
 * moment their browser unwraps the invite key — the server still cannot read
 * it.
 */
export async function GET(request: Request) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");

    const invites = await prisma.filespaceInvite.findMany({
      where: {
        invitedUserId: auth.userId,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      include: {
        workspace: {
          select: {
            id: true,
            encryptedMetadata: true,
            createdAt: true,
            creator: { select: { id: true, username: true } },
            _count: { select: { members: true } },
          },
        },
        invitedBy: { select: { id: true, username: true } },
      },
    });

    return NextResponse.json({
      invites: invites.map((invite) => ({
        id: invite.id,
        workspaceId: invite.workspaceId,
        encryptedMetadata: invite.workspace.encryptedMetadata,
        encryptedWorkspaceKey: invite.encryptedWorkspaceKey,
        kdfSalt: invite.kdfSalt,
        kdfIterations: invite.kdfIterations,
        invitedBy: invite.invitedBy,
        creator: invite.workspace.creator,
        memberCount: invite.workspace._count.members,
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
