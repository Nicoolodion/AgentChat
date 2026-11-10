import type { AuthContext } from "@/lib/auth";
import { resolveAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { FilespaceError } from "@/lib/filespace/errors";
import { assertCipherEnvelope } from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { enforceRateLimit } from "@/lib/rate-limit";

export type FilespaceMemberContext = {
  workspaceId: string;
  userId: string;
  role: "owner" | "member";
  wrappedWorkspaceKey: string;
  ephemeralPublicKey: string;
  keyIv: string;
  workspace: {
    id: string;
    creatorId: string;
    encryptedMetadata: string;
    createdAt: Date;
    updatedAt: Date;
  };
};

export function assertFilespaceEnabled(): void {
  if (!env.FILESPACE_ENABLED) {
    throw new FilespaceError("Filespace is disabled.", 404);
  }
}

export async function requireFilespaceAuth(request: Request): Promise<AuthContext> {
  assertFilespaceEnabled();
  const auth = await resolveAuthContext(request);
  if (!auth) {
    throw new FilespaceError("Unauthorized.", 401);
  }
  return auth;
}

export async function enforceFilespaceRateLimit(
  userId: string,
  bucket: "read" | "write" | "upload" | "invite",
): Promise<void> {
  const limits = {
    read: { max: 600, window: 60 },
    write: { max: 240, window: 60 },
    upload: { max: 60, window: 60 },
    invite: { max: 30, window: 60 },
  } as const;
  const config = limits[bucket];
  const result = await enforceRateLimit(
    `filespace:${bucket}:${userId}`,
    config.max,
    config.window,
  );
  if (!result.ok) {
    throw new FilespaceError(
      `Too many requests. Retry in ${result.retryAfterSeconds}s.`,
      429,
    );
  }
}

export async function requireWorkspaceMember(
  workspaceId: string,
  userId: string,
): Promise<FilespaceMemberContext> {
  const membership = await prisma.filespaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    include: {
      workspace: {
        select: {
          id: true,
          creatorId: true,
          encryptedMetadata: true,
          createdAt: true,
          updatedAt: true,
        },
      },
    },
  });

  if (!membership) {
    // 404 instead of 403: a non-member must not learn that a workspace exists.
    throw new FilespaceError("Workspace not found.", 404);
  }

  return {
    workspaceId: membership.workspaceId,
    userId: membership.userId,
    role: membership.role === "owner" ? "owner" : "member",
    wrappedWorkspaceKey: membership.wrappedWorkspaceKey,
    ephemeralPublicKey: membership.ephemeralPublicKey,
    keyIv: membership.keyIv,
    workspace: membership.workspace,
  };
}

export async function requireWorkspaceOwner(
  workspaceId: string,
  userId: string,
): Promise<FilespaceMemberContext> {
  const membership = await requireWorkspaceMember(workspaceId, userId);
  if (membership.role !== "owner" && membership.workspace.creatorId !== userId) {
    throw new FilespaceError("Only the workspace owner can do that.", 403);
  }
  return membership;
}

export async function recordFilespaceEvent(input: {
  workspaceId: string;
  actorId: string;
  type: string;
  entryId?: string | null;
  encryptedMessage?: string | null;
}): Promise<void> {
  let encryptedMessage: string | null = null;
  if (input.encryptedMessage) {
    encryptedMessage = assertCipherEnvelope(
      input.encryptedMessage,
      "Event message",
      24 * 1024,
    );
  }

  await prisma.filespaceEvent
    .create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        type: input.type,
        entryId: input.entryId ?? null,
        encryptedMessage,
      },
    })
    .catch(() => undefined);
  await trimFilespaceEvents(input.workspaceId).catch(() => undefined);
}

export async function trimFilespaceEvents(workspaceId: string, keep = 400): Promise<void> {
  const stale = await prisma.filespaceEvent.findMany({
    where: { workspaceId },
    orderBy: { createdAt: "desc" },
    skip: keep,
    select: { id: true },
    take: 200,
  });
  if (stale.length === 0) return;
  await prisma.filespaceEvent.deleteMany({
    where: { id: { in: stale.map((event) => event.id) } },
  });
}
