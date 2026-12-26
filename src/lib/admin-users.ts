/**
 * Admin user management: paged listing and full account deletion.
 *
 * Account deletion is intentionally thorough — the DB rows cascade via the
 * schema (sessions, chats, messages, agent sessions, mobile tokens, emails,
 * saved profile, custom agents) and the on-disk artifacts (agent workspaces
 * keyed by session/chat id, encrypted uploads keyed by userId) are removed
 * best-effort so nothing is left orphaned under data/.
 */
import { deleteHostWorkspace } from "@/lib/agent/workspace";
import { adminUsername } from "@/lib/admin";
import { deleteUserAttachmentData } from "@/lib/attachments";
import { removeWorkspaceData } from "@/lib/filespace/storage";
import { removeNativeHandoffDir } from "@/lib/native/storage";
import { prisma } from "@/lib/prisma";

export const ADMIN_USERS_PAGE_SIZE = 10;

export type AdminUserRow = {
  id: string;
  username: string;
  isSystem: boolean;
  isAdmin: boolean;
  createdAt: string;
  email: { address: string; verified: boolean } | null;
  counts: {
    chats: number;
    agentSessions: number;
    mobileTasks: number;
    sessions: number;
  };
};

export type AdminUserList = {
  users: AdminUserRow[];
  nextCursor: string | null;
  total: number;
  stats: {
    users: number;
    chats: number;
    messages: number;
    agentSessions: number;
  };
};

/** One page of users, newest first, cursor = id of the last row served. */
export async function listAdminUsers(
  cursor: string | null,
  limit: number = ADMIN_USERS_PAGE_SIZE,
): Promise<AdminUserList> {
  const take = Math.min(Math.max(limit, 1), 50);
  const admin = adminUsername();

  const [rows, total, chats, messages, agentSessions] = await Promise.all([
    prisma.user.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        username: true,
        isSystem: true,
        createdAt: true,
        emails: { take: 1, select: { address: true, verifiedAt: true } },
        _count: {
          select: { chats: true, agentSessions: true, mobileTasks: true, sessions: true },
        },
      },
    }),
    prisma.user.count(),
    prisma.chat.count(),
    prisma.message.count(),
    prisma.agentSession.count(),
  ]);

  const page = rows.slice(0, take);
  return {
    users: page.map((row) => ({
      id: row.id,
      username: row.username,
      isSystem: row.isSystem,
      isAdmin: admin !== null && row.username.toLowerCase() === admin,
      createdAt: row.createdAt.toISOString(),
      email: row.emails[0]
        ? { address: row.emails[0].address, verified: row.emails[0].verifiedAt !== null }
        : null,
      counts: {
        chats: row._count.chats,
        agentSessions: row._count.agentSessions,
        mobileTasks: row._count.mobileTasks,
        sessions: row._count.sessions,
      },
    })),
    nextCursor: rows.length > take ? page[page.length - 1].id : null,
    total,
    stats: { users: total, chats, messages, agentSessions },
  };
}

export type DeleteUserResult =
  | { ok: true; deletedChats: number; deletedWorkspaces: number }
  | { ok: false; status: number; error: string };

/**
 * Delete a user account and every trace of their data. Refuses to delete the
 * configured admin account or system (guest/local) accounts.
 */
export async function deleteUserAccount(targetId: string): Promise<DeleteUserResult> {
  const user = await prisma.user.findUnique({
    where: { id: targetId },
    select: { id: true, username: true, isSystem: true },
  });
  if (!user) return { ok: false, status: 404, error: "User not found." };

  if (user.isSystem) {
    return { ok: false, status: 400, error: "System accounts cannot be deleted." };
  }
  const admin = adminUsername();
  if (admin !== null && user.username.toLowerCase() === admin) {
    return { ok: false, status: 400, error: "The admin account cannot be deleted." };
  }

  const [sessions, chats, nativeHandoffs] = await Promise.all([
    prisma.agentSession.findMany({ where: { userId: targetId }, select: { id: true } }),
    prisma.chat.findMany({ where: { userId: targetId }, select: { id: true } }),
    prisma.nativeHandoff.findMany({ where: { userId: targetId }, select: { id: true } }),
  ]);

  // Workspaces are keyed by agent-session id OR chat id depending on which
  // route created them (mirrors deleteChatForUser) — remove both candidates.
  let deletedWorkspaces = 0;
  for (const session of sessions) {
    try {
      await deleteHostWorkspace(session.id);
      deletedWorkspaces += 1;
    } catch {
      // best-effort
    }
  }
  for (const chat of chats) {
    try {
      await deleteHostWorkspace(chat.id);
    } catch {
      // best-effort
    }
  }

  try {
    await deleteUserAttachmentData(targetId);
  } catch {
    // best-effort
  }

  // Native handoff transfer temp dirs (data/native-handoffs/<id>).
  for (const handoff of nativeHandoffs) {
    await removeNativeHandoffDir(handoff.id);
  }

  // Encrypted filespace ciphertext lives under data/filespace/<workspaceId>.
  // Only workspaces this user owns need their directory removed; memberships
  // of workspaces owned by someone else are simply cascaded from the DB and
  // must not delete the other member's data.
  try {
    const ownedWorkspaces = await prisma.filespaceWorkspace.findMany({
      where: { creatorId: targetId },
      select: { id: true },
    });
    for (const workspace of ownedWorkspaces) {
      await removeWorkspaceData(workspace.id);
    }
  } catch {
    // best-effort
  }

  // DB delete cascades sessions/chats/messages/agent sessions/tokens/emails/
  // profile/custom agents.
  await prisma.user.delete({ where: { id: targetId } });

  return { ok: true, deletedChats: chats.length, deletedWorkspaces };
}

export type SetUserEmailResult =
  | { ok: true; address: string }
  | { ok: false; status: number; error: string };

/**
 * Admin-only: assign (or replace) a user's email address and mark it verified
 * immediately. The admin is authoritative, so no verification round-trip is
 * sent — the row is trusted as soon as it is saved. `UserEmail.address` is
 * globally unique, so an address already linked to a different account is
 * refused rather than silently moved.
 */
export async function setUserEmail(targetId: string, address: string): Promise<SetUserEmailResult> {
  const normalized = address.trim().toLowerCase();

  const user = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true } });
  if (!user) return { ok: false, status: 404, error: "User not found." };

  const owner = await prisma.userEmail.findUnique({
    where: { address: normalized },
    select: { userId: true },
  });
  if (owner && owner.userId !== targetId) {
    return { ok: false, status: 409, error: "That email address is already linked to another account." };
  }

  try {
    await prisma.userEmail.upsert({
      where: { userId: targetId },
      create: { userId: targetId, address: normalized, verifiedAt: new Date() },
      update: { address: normalized, verifiedAt: new Date(), verifyToken: null },
    });
  } catch {
    // Unique-constraint race: another row claimed the address between the
    // check above and the write.
    return { ok: false, status: 409, error: "That email address is already linked to another account." };
  }

  return { ok: true, address: normalized };
}

/** Admin-only: unlink a user's email address, if any. */
export async function clearUserEmail(
  targetId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const user = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true } });
  if (!user) return { ok: false, status: 404, error: "User not found." };

  await prisma.userEmail.deleteMany({ where: { userId: targetId } });
  return { ok: true };
}
