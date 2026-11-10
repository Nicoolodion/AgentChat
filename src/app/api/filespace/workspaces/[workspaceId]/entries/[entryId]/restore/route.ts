import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { collectSubtree } from "@/lib/filespace/tree";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId, entryId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const entry = await prisma.filespaceEntry.findFirst({
      where: { id: entryId, workspaceId },
      select: {
        id: true,
        parentId: true,
        deletedAt: true,
        kind: true,
      },
    });
    if (!entry) throw new FilespaceError("Entry not found.", 404);
    if (!entry.deletedAt) {
      return NextResponse.json({ ok: true, restored: 0 });
    }

    if (entry.parentId) {
      const parent = await prisma.filespaceEntry.findFirst({
        where: { id: entry.parentId, workspaceId },
        select: { deletedAt: true },
      });
      if (parent?.deletedAt) {
        throw new FilespaceError(
          "Restore the parent folder before restoring this entry.",
          409,
        );
      }
    }

    // A folder's trash operation stamps the whole subtree with one timestamp;
    // restoring the folder restores exactly that batch, leaving items that were
    // already in the trash untouched.
    const subtree = await collectSubtree(workspaceId, entry.id);
    const ids = subtree
      .filter(
        (node) =>
          node.deletedAt !== null &&
          (node.id === entry.id ||
            node.deletedAt.getTime() === entry.deletedAt!.getTime()),
      )
      .map((node) => node.id);

    if (ids.length > 0) {
      await prisma.filespaceEntry.updateMany({
        where: { id: { in: ids } },
        data: { deletedAt: null, deletedById: null },
      });
    }

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "entry.restored",
      entryId: entry.id,
    });

    return NextResponse.json({ ok: true, restored: ids.length });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
