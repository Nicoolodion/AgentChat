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
import { prisma } from "@/lib/prisma";

export const ADMIN_USERS_PAGE_SIZE = 10;

export type AdminUserRow = {
  id: string;
  username: string;
  isSystem: boolean;
  isAdmin: boolean;
  createdAt: string;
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

  const [sessions, chats] = await Promise.all([
    prisma.agentSession.findMany({ where: { userId: targetId }, select: { id: true } }),
    prisma.chat.findMany({ where: { userId: targetId }, select: { id: true } }),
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

  // DB delete cascades sessions/chats/messages/agent sessions/tokens/emails/
  // profile/custom agents.
  await prisma.user.delete({ where: { id: targetId } });

  return { ok: true, deletedChats: chats.length, deletedWorkspaces };
}
