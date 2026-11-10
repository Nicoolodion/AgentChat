import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string }> },
) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");
    const { workspaceId, entryId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const entry = await prisma.filespaceEntry.findFirst({
      where: { id: entryId, workspaceId },
      select: { id: true, kind: true, currentVersion: true },
    });
    if (!entry) throw new FilespaceError("Entry not found.", 404);
    if (entry.kind !== "file") {
      throw new FilespaceError("Folders do not have versions.", 400);
    }

    const versions = await prisma.filespaceEntryVersion.findMany({
      where: { entryId },
      orderBy: { version: "desc" },
      select: {
        id: true,
        version: true,
        size: true,
        encryptedFileKey: true,
        createdById: true,
        createdAt: true,
      },
    });

    return NextResponse.json({
      currentVersion: entry.currentVersion,
      versions: versions.map((version) => ({
        id: version.id,
        version: version.version,
        size: version.size,
        encryptedFileKey: version.encryptedFileKey,
        createdById: version.createdById,
        createdAt: version.createdAt.toISOString(),
        current: version.version === entry.currentVersion,
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
