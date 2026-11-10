import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { removeCiphertextFile } from "@/lib/filespace/storage";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Roll the current file back to a previous version. */
export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string; versionId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId, entryId, versionId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const entry = await prisma.filespaceEntry.findFirst({
      where: { id: entryId, workspaceId },
      select: { id: true, kind: true, deletedAt: true },
    });
    if (!entry) throw new FilespaceError("Entry not found.", 404);
    if (entry.kind !== "file") throw new FilespaceError("Not a file.", 400);
    if (entry.deletedAt) throw new FilespaceError("Restore the file first.", 409);

    const version = await prisma.filespaceEntryVersion.findFirst({
      where: { id: versionId, entryId },
    });
    if (!version) throw new FilespaceError("Version not found.", 404);

    await prisma.filespaceEntry.update({
      where: { id: entryId },
      data: {
        currentVersion: version.version,
        encryptedFileKey: version.encryptedFileKey,
        size: version.size,
        updatedById: auth.userId,
      },
    });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "file.version_restored",
      entryId,
    });

    return NextResponse.json({ ok: true, version: version.version });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

/** Delete a non-current version and its ciphertext. */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string; versionId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId, entryId, versionId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const entry = await prisma.filespaceEntry.findFirst({
      where: { id: entryId, workspaceId },
      select: { id: true, currentVersion: true },
    });
    if (!entry) throw new FilespaceError("Entry not found.", 404);

    const version = await prisma.filespaceEntryVersion.findFirst({
      where: { id: versionId, entryId },
    });
    if (!version) throw new FilespaceError("Version not found.", 404);
    if (version.version === entry.currentVersion) {
      throw new FilespaceError("The current version cannot be deleted.", 409);
    }

    await removeCiphertextFile(version.storagePath);
    await prisma.filespaceEntryVersion.delete({ where: { id: version.id } });

    return NextResponse.json({ ok: true });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
