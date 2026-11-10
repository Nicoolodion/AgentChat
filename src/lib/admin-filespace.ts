import { env } from "@/lib/env";
import { removeWorkspaceData } from "@/lib/filespace/storage";
import { prisma } from "@/lib/prisma";

export type AdminFilespaceRow = {
  id: string;
  creatorId: string;
  creatorUsername: string;
  memberCount: number;
  entryCount: number;
  inviteCount: number;
  bytes: number;
  createdAt: string;
  updatedAt: string;
};

export type AdminFilespaceStats = {
  enabled: boolean;
  workspaces: number;
  members: number;
  vaults: number;
  invites: number;
  bytes: number;
  entries: number;
};

export type AdminFilespaceResponse = {
  workspaces: AdminFilespaceRow[];
  stats: AdminFilespaceStats;
};

/** Every workspace's stored ciphertext, grouped in one query. */
async function ciphertextByWorkspace(): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<
    Array<{ workspaceId: string; bytes: number | bigint | null }>
  >`
    SELECT e.workspaceId AS workspaceId, COALESCE(SUM(v.size), 0) AS bytes
    FROM FilespaceEntryVersion v
    JOIN FilespaceEntry e ON e.id = v.entryId
    GROUP BY e.workspaceId
  `;
  const map = new Map<string, number>();
  for (const row of rows) map.set(row.workspaceId, Number(row.bytes ?? 0));
  return map;
}

export async function listAdminFilespaces(): Promise<AdminFilespaceResponse> {
  const [
    workspaces,
    bytesByWorkspace,
    vaults,
    members,
    invites,
    entries,
    allBytes,
    workspaceCount,
  ] = await Promise.all([
      prisma.filespaceWorkspace.findMany({
        orderBy: { updatedAt: "desc" },
        take: 200,
        select: {
          id: true,
          creatorId: true,
          createdAt: true,
          updatedAt: true,
          creator: { select: { username: true } },
          _count: { select: { members: true, entries: true, invites: true } },
        },
      }),
      ciphertextByWorkspace(),
      prisma.filespaceVault.count(),
      prisma.filespaceMember.count(),
      prisma.filespaceInvite.count({ where: { expiresAt: { gt: new Date() } } }),
      prisma.filespaceEntry.count(),
      prisma.filespaceEntryVersion.aggregate({ _sum: { size: true } }),
      prisma.filespaceWorkspace.count(),
    ]);

  return {
    workspaces: workspaces.map((workspace) => ({
      id: workspace.id,
      creatorId: workspace.creatorId,
      creatorUsername: workspace.creator.username,
      memberCount: workspace._count.members,
      entryCount: workspace._count.entries,
      inviteCount: workspace._count.invites,
      bytes: bytesByWorkspace.get(workspace.id) ?? 0,
      createdAt: workspace.createdAt.toISOString(),
      updatedAt: workspace.updatedAt.toISOString(),
    })),
    stats: {
      enabled: env.FILESPACE_ENABLED,
      workspaces: workspaceCount,
      members,
      vaults,
      invites,
      entries,
      bytes: allBytes._sum.size ?? 0,
    },
  };
}

export async function deleteAdminFilespace(
  workspaceId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const workspace = await prisma.filespaceWorkspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, creator: { select: { username: true } } },
  });
  if (!workspace) return { ok: false, status: 404, error: "Workspace not found." };

  await removeWorkspaceData(workspaceId);
  await prisma.filespaceWorkspace.delete({ where: { id: workspaceId } });
  return { ok: true };
}
