import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceOwner,
} from "@/lib/filespace/access";
import { FilespaceError, isUniqueConstraintError } from "@/lib/filespace/errors";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import {
  assertSafeId,
  parseKeyEnvelope,
} from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/filespace/workspaces/:id/members
 * Add a user whose vault already exists. The caller's browser has wrapped the
 * workspace key for that user's public key; the server stores the envelope.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "invite");
    const { workspaceId } = await context.params;
    await requireWorkspaceOwner(workspaceId, auth.userId);
    const body = await readFilespaceJson(request);

    const userId = assertSafeId(String(body.userId ?? ""), "Member id");
    const envelope = parseKeyEnvelope(body.wrappedWorkspaceKey, "Workspace key envelope");

    const memberCount = await prisma.filespaceMember.count({ where: { workspaceId } });
    if (memberCount >= 8) {
      throw new FilespaceError("This workspace already has the maximum of 8 members.", 409);
    }

    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        isSystem: true,
        filespaceVault: { select: { publicKey: true } },
      },
    });
    if (!target || target.isSystem) {
      throw new FilespaceError("User not found.", 404);
    }
    if (!target.filespaceVault) {
      throw new FilespaceError("That user has not set up a filespace vault yet.", 409);
    }

    try {
      await prisma.filespaceMember.create({
        data: {
          workspaceId,
          userId,
          role: "member",
          wrappedWorkspaceKey: envelope.text,
          ephemeralPublicKey: envelope.ephemeralPublicKey,
          keyIv: envelope.iv,
        },
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new FilespaceError("That user is already a member.", 409);
      }
      throw error;
    }

    await prisma.filespaceInvite.deleteMany({
      where: { workspaceId, invitedUserId: userId },
    });
    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "member.added",
    });

    return NextResponse.json(
      {
        member: {
          userId: target.id,
          username: target.username,
          role: "member",
          joinedAt: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
