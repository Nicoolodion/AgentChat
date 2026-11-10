import { NextResponse } from "next/server";

import { env } from "@/lib/env";
import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import { workspaceCiphertextBytes } from "@/lib/filespace/storage";
import {
  assertCipherEnvelope,
  assertIterations,
  assertSafeId,
  assertSalt,
  parseKeyEnvelope,
} from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_MEMBERS = 8;

type MemberInput = {
  userId: string;
  wrappedWorkspaceKey: string;
  ephemeralPublicKey: string;
  keyIv: string;
};

function parseMemberInputs(value: unknown): MemberInput[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEMBERS) {
    throw new FilespaceError(`A workspace needs 1-${MAX_MEMBERS} member key envelopes.`, 400);
  }

  const seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new FilespaceError("Member envelope is invalid.", 400);
    }
    const record = raw as Record<string, unknown>;
    const userId = assertSafeId(String(record.userId ?? ""), "Member id");
    if (seen.has(userId)) {
      throw new FilespaceError("Duplicate workspace member.", 400);
    }
    seen.add(userId);
    const envelope = parseKeyEnvelope(record.wrappedWorkspaceKey, "Workspace key envelope");
    return {
      userId,
      wrappedWorkspaceKey: envelope.text,
      ephemeralPublicKey: envelope.ephemeralPublicKey,
      keyIv: envelope.iv,
    };
  });
}

function parseOptionalInvite(value: unknown): {
  userId: string;
  encryptedWorkspaceKey: string;
  kdfSalt: string;
  kdfIterations: number;
} | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new FilespaceError("Invite payload is invalid.", 400);
  }
  const record = value as Record<string, unknown>;
  return {
    userId: assertSafeId(String(record.userId ?? ""), "Invite target"),
    encryptedWorkspaceKey: assertCipherEnvelope(
      record.encryptedWorkspaceKey,
      "Invite key",
      24 * 1024,
    ),
    kdfSalt: assertSalt(record.kdfSalt, "Invite KDF salt"),
    kdfIterations: assertIterations(record.kdfIterations),
  };
}

export async function GET(request: Request) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");

    const memberships = await prisma.filespaceMember.findMany({
      where: { userId: auth.userId },
      orderBy: { joinedAt: "asc" },
      include: {
        workspace: {
          select: {
            id: true,
            creatorId: true,
            encryptedMetadata: true,
            createdAt: true,
            updatedAt: true,
            creator: { select: { id: true, username: true } },
            _count: { select: { members: true } },
          },
        },
      },
    });

    const workspaces = await Promise.all(
      memberships.map(async (membership) => ({
        id: membership.workspaceId,
        encryptedMetadata: membership.workspace.encryptedMetadata,
        role: membership.role,
        joinedAt: membership.joinedAt.toISOString(),
        createdAt: membership.workspace.createdAt.toISOString(),
        updatedAt: membership.workspace.updatedAt.toISOString(),
        creator: membership.workspace.creator,
        memberCount: membership.workspace._count.members,
        bytes: await workspaceCiphertextBytes(membership.workspaceId),
        keyEnvelope: {
          wrappedWorkspaceKey: membership.wrappedWorkspaceKey,
          ephemeralPublicKey: membership.ephemeralPublicKey,
          keyIv: membership.keyIv,
        },
      })),
    );

    return NextResponse.json({ workspaces });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "invite");
    const body = await readFilespaceJson(request);

    const workspaceId = assertSafeId(String(body.id ?? ""), "Workspace id");
    const encryptedMetadata = assertCipherEnvelope(
      body.encryptedMetadata,
      "Workspace metadata",
    );
    const members = parseMemberInputs(body.members);
    const selfEnvelope = members.find((member) => member.userId === auth.userId);
    if (!selfEnvelope) {
      throw new FilespaceError("The creator must have a workspace key envelope.", 400);
    }
    const invite = parseOptionalInvite(body.invite);
    if (invite && members.some((member) => member.userId === invite.userId)) {
      throw new FilespaceError("A member cannot also be invited.", 400);
    }

    const memberIds = members.map((member) => member.userId);
    const allUserIds = invite ? [...memberIds, invite.userId] : memberIds;

    const users = await prisma.user.findMany({
      where: { id: { in: allUserIds } },
      select: {
        id: true,
        username: true,
        isSystem: true,
        filespaceVault: { select: { publicKey: true } },
      },
    });
    if (users.length !== new Set(allUserIds).size) {
      throw new FilespaceError("One of the selected accounts does not exist.", 404);
    }

    const byId = new Map(users.map((user) => [user.id, user]));
    for (const id of memberIds) {
      const user = byId.get(id);
      if (!user || user.isSystem) {
        throw new FilespaceError("Invalid workspace member.", 400);
      }
      if (!user.filespaceVault) {
        throw new FilespaceError(
          `${user.username} has not set up their filespace vault yet. Send them an invite instead.`,
          409,
        );
      }
    }

    if (invite) {
      const target = byId.get(invite.userId);
      if (!target || target.isSystem) {
        throw new FilespaceError("Invalid invite target.", 400);
      }
      if (target.filespaceVault) {
        throw new FilespaceError(
          `${target.username} already has a vault; wrap the key for them directly.`,
          409,
        );
      }
    }

    const existing = await prisma.filespaceWorkspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (existing) {
      throw new FilespaceError("Workspace id collision. Please retry.", 409);
    }

    const expiresAt = new Date(Date.now() + env.FILESPACE_INVITE_TTL_HOURS * 60 * 60 * 1000);
    let createdInviteId: string | null = null;

    await prisma.$transaction(async (tx) => {
      await tx.filespaceWorkspace.create({
        data: {
          id: workspaceId,
          creatorId: auth.userId,
          encryptedMetadata,
        },
      });

      await tx.filespaceMember.createMany({
        data: members.map((member) => ({
          workspaceId,
          userId: member.userId,
          role: member.userId === auth.userId ? "owner" : "member",
          wrappedWorkspaceKey: member.wrappedWorkspaceKey,
          ephemeralPublicKey: member.ephemeralPublicKey,
          keyIv: member.keyIv,
        })),
      });

      if (invite) {
        const created = await tx.filespaceInvite.create({
          data: {
            workspaceId,
            invitedById: auth.userId,
            invitedUserId: invite.userId,
            encryptedWorkspaceKey: invite.encryptedWorkspaceKey,
            kdfSalt: invite.kdfSalt,
            kdfIterations: invite.kdfIterations,
            expiresAt,
          },
        });
        createdInviteId = created.id;
      }
    });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "workspace.created",
    });

    return NextResponse.json(
      {
        workspace: {
          id: workspaceId,
          encryptedMetadata,
          role: "owner",
          createdAt: new Date().toISOString(),
        },
        invite: invite
          ? {
              id: createdInviteId,
              userId: invite.userId,
              expiresAt: expiresAt.toISOString(),
            }
          : null,
      },
      { status: 201 },
    );
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
