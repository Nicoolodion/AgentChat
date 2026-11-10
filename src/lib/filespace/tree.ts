import type { FilespaceEntry } from "@prisma/client";

import { prisma } from "@/lib/prisma";

const MAX_TREE_NODES = 50_000;

/**
 * Breadth-first walk of an entry's subtree. Returns the root first, then every
 * descendant. Used by permanent deletion (disk cleanup needs every directory)
 * and by folder restore. Bounded so a corrupt cycle cannot hang the request.
 */
export async function collectSubtree(
  workspaceId: string,
  rootId: string,
): Promise<FilespaceEntry[]> {
  const root = await prisma.filespaceEntry.findFirst({
    where: { id: rootId, workspaceId },
  });
  if (!root) return [];

  const all: FilespaceEntry[] = [root];
  let frontier = [root.id];

  while (frontier.length > 0 && all.length < MAX_TREE_NODES) {
    const children = await prisma.filespaceEntry.findMany({
      where: { workspaceId, parentId: { in: frontier } },
      take: MAX_TREE_NODES,
    });
    if (children.length === 0) break;
    all.push(...children);
    frontier = children.map((child) => child.id);
  }

  return all;
}

export async function isDescendantOf(
  workspaceId: string,
  candidateId: string,
  ancestorId: string,
): Promise<boolean> {
  let cursor: string | null = candidateId;
  let guard = 0;
  while (cursor && guard < 128) {
    guard += 1;
    if (cursor === ancestorId) return true;
    const entry: { parentId: string | null } | null =
      await prisma.filespaceEntry.findFirst({
        where: { id: cursor, workspaceId },
        select: { parentId: true },
      });
    if (!entry) return false;
    cursor = entry.parentId;
  }
  return false;
}
