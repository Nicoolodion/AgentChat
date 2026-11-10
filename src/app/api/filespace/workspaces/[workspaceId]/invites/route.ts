import { NextResponse } from "next/server";

import { env } from "@/lib/env";
import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceOwner,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import {
  assertCipherEnvelope,
  assertIterations,
  assertSafeId,
  assertSalt,
} from "@/lib/filespace/validate";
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
    await requireWorkspaceOwner(workspaceId, auth.userId);

    const invites = await prisma.filespaceInvite.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      include: { invitedUser: { select: { id: true, username: true } } },
    });

    return NextResponse.json({
      invites: invites.map((invite) => ({
        id: invite.id,
        userId: invite.invitedUserId,
        username: invite.invitedUser.username,
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
        expired: invite.expiresAt.getTime() <= Date.now(),
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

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

    const userId = assertSafeId(String(body.userId ?? ""), "Invite target");
    const encryptedWorkspaceKey = assertCipherEnvelope(
      body.encryptedWorkspaceKey,
      "Invite key",
      24 * 1024,
    );
    const kdfSalt = assertSalt(body.kdfSalt, "Invite KDF salt");
    const kdfIterations = assertIterations(body.kdfIterations);

    const [target, existingMember, existingInvite] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, username: true, isSystem: true, filespaceVault: { select: { userId: true } } },
      }),
      prisma.filespaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
        select: { id: true },
      }),
      prisma.filespaceInvite.findUnique({
        where: { workspaceId_invitedUserId: { workspaceId, invitedUserId: userId } },
        select: { id: true },
      }),
    ]);

    if (!target || target.isSystem) {
      throw new FilespaceError("Invite target not found.", 404);
    }
    if (target.filespaceVault) {
      throw new FilespaceError(
        `${target.username} already has a vault; add them directly instead.`,
        409,
      );
    }
    if (existingMember) {
      throw new FilespaceError("That user is already a member.", 409);
    }

    const expiresAt = new Date(Date.now() + env.FILESPACE_INVITE_TTL_HOURS * 60 * 60 * 1000);

    const invite = existingInvite
      ? await prisma.filespaceInvite.update({
          where: { id: existingInvite.id },
          data: {
            invitedById: auth.userId,
            encryptedWorkspaceKey,
            kdfSalt,
            kdfIterations,
            createdAt: new Date(),
            expiresAt,
          },
        })
      : await prisma.filespaceInvite.create({
          data: {
            workspaceId,
            invitedById: auth.userId,
            invitedUserId: userId,
            encryptedWorkspaceKey,
            kdfSalt,
            kdfIterations,
            expiresAt,
          },
        });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "invite.created",
    });

    return NextResponse.json(
      {
        invite: {
          id: invite.id,
          userId,
          username: target.username,
          expiresAt: expiresAt.toISOString(),
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
