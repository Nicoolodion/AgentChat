import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
  requireWorkspaceOwner,
} from "@/lib/filespace/access";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import {
  removeWorkspaceData,
  workspaceCiphertextBytes,
  workspaceEntryCount,
} from "@/lib/filespace/storage";
import { assertCipherEnvelope } from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");
    const { workspaceId } = await context.params;
    const membership = await requireWorkspaceMember(workspaceId, auth.userId);

    const [members, bytes, entryCount, invites] = await Promise.all([
      prisma.filespaceMember.findMany({
        where: { workspaceId },
        orderBy: { joinedAt: "asc" },
        include: { user: { select: { id: true, username: true } } },
      }),
      workspaceCiphertextBytes(workspaceId),
      workspaceEntryCount(workspaceId),
      membership.role === "owner" || membership.workspace.creatorId === auth.userId
        ? prisma.filespaceInvite.findMany({
            where: { workspaceId, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: "desc" },
            include: { invitedUser: { select: { id: true, username: true } } },
          })
        : Promise.resolve([]),
    ]);

    return NextResponse.json({
      workspace: {
        id: workspaceId,
        creatorId: membership.workspace.creatorId,
        encryptedMetadata: membership.workspace.encryptedMetadata,
        createdAt: membership.workspace.createdAt.toISOString(),
        updatedAt: membership.workspace.updatedAt.toISOString(),
        role: membership.role,
        bytes,
        entryCount,
      },
      keyEnvelope: {
        wrappedWorkspaceKey: membership.wrappedWorkspaceKey,
        ephemeralPublicKey: membership.ephemeralPublicKey,
        keyIv: membership.keyIv,
      },
      members: members.map((member) => ({
        userId: member.userId,
        username: member.user.username,
        role: member.role,
        joinedAt: member.joinedAt.toISOString(),
      })),
      invites: invites.map((invite) => ({
        id: invite.id,
        userId: invite.invitedUserId,
        username: invite.invitedUser.username,
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);
    const body = await readFilespaceJson(request);

    const encryptedMetadata = assertCipherEnvelope(
      body.encryptedMetadata,
      "Workspace metadata",
    );

    await prisma.filespaceWorkspace.update({
      where: { id: workspaceId },
      data: { encryptedMetadata },
    });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "workspace.updated",
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId } = await context.params;
    await requireWorkspaceOwner(workspaceId, auth.userId);

    // DB first: a failed delete must not leave the workspace rows pointing at
    // ciphertext that was already unlinked.
    await prisma.filespaceWorkspace.delete({ where: { id: workspaceId } });
    await removeWorkspaceData(workspaceId);

    return NextResponse.json({ ok: true });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
