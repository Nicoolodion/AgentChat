import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { FilespaceError } from "@/lib/filespace/errors";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import { serializeEntry } from "@/lib/filespace/serialize";
import { removeEntryData } from "@/lib/filespace/storage";
import { collectSubtree, isDescendantOf } from "@/lib/filespace/tree";
import {
  assertCipherEnvelope,
  assertSafeId,
} from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadEntry(workspaceId: string, entryId: string) {
  const entry = await prisma.filespaceEntry.findFirst({
    where: { id: entryId, workspaceId },
    include: { _count: { select: { versions: true } } },
  });
  if (!entry) throw new FilespaceError("Entry not found.", 404);
  return entry;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string }> },
) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");
    const { workspaceId, entryId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);
    const entry = await loadEntry(workspaceId, entryId);
    return NextResponse.json({ entry: serializeEntry(entry) });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function PATCH(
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
    const entry = await loadEntry(workspaceId, entryId);
    if (entry.deletedAt) {
      throw new FilespaceError("Restore the entry before editing it.", 409);
    }
    const body = await readFilespaceJson(request);

    const data: {
      encryptedMetadata?: string;
      parentId?: string | null;
      updatedById: string;
    } = { updatedById: auth.userId };

    if (body.encryptedMetadata !== undefined) {
      data.encryptedMetadata = assertCipherEnvelope(
        body.encryptedMetadata,
        "Entry metadata",
      );
    }

    let moved = false;
    if (body.parentId !== undefined) {
      const parentId = body.parentId === null
        ? null
        : assertSafeId(String(body.parentId), "Parent id");
      if (parentId === entry.id) {
        throw new FilespaceError("An entry cannot be its own parent.", 400);
      }
      if (parentId) {
        const parent = await prisma.filespaceEntry.findFirst({
          where: { id: parentId, workspaceId, deletedAt: null },
          select: { id: true, kind: true },
        });
        if (!parent) throw new FilespaceError("Target folder not found.", 404);
        if (parent.kind !== "folder") {
          throw new FilespaceError("Entries can only be moved into a folder.", 400);
        }
        if (await isDescendantOf(workspaceId, parentId, entry.id)) {
          throw new FilespaceError("A folder cannot be moved inside itself.", 400);
        }
      }
      if (parentId !== entry.parentId) {
        data.parentId = parentId;
        moved = true;
      }
    }

    const updated = await prisma.filespaceEntry.update({
      where: { id: entry.id },
      data,
      include: { _count: { select: { versions: true } } },
    });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: moved ? "entry.moved" : "entry.updated",
      entryId: entry.id,
      encryptedMessage:
        typeof body.encryptedEvent === "string" ? body.encryptedEvent : null,
    });

    return NextResponse.json({ entry: serializeEntry(updated) });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function DELETE(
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
    const entry = await loadEntry(workspaceId, entryId);

    const { searchParams } = new URL(request.url);
    const permanent = searchParams.get("permanent") === "1";

    if (permanent) {
      const subtree = await collectSubtree(workspaceId, entry.id);
      // Delete the DB rows FIRST (the self-FK cascades to the subtree). If this
      // fails, no ciphertext is touched; the opposite order could destroy file
      // bytes while the rows survive (visible, unreadable data loss).
      await prisma.filespaceEntry.delete({ where: { id: entry.id } });
      for (const node of subtree) {
        await removeEntryData(workspaceId, node.id);
      }
      await recordFilespaceEvent({
        workspaceId,
        actorId: auth.userId,
        type: "entry.purged",
        entryId: null,
      });
      return NextResponse.json({ ok: true, purged: subtree.length });
    }

    const subtree = await collectSubtree(workspaceId, entry.id);
    const deletedAt = new Date();
    const ids = subtree.filter((node) => node.deletedAt === null).map((node) => node.id);

    if (ids.length > 0) {
      await prisma.filespaceEntry.updateMany({
        where: { id: { in: ids } },
        data: { deletedAt, deletedById: auth.userId },
      });
    }

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "entry.trashed",
      entryId: entry.id,
      encryptedMessage:
        typeof request.headers.get("x-filespace-event") === "string"
          ? request.headers.get("x-filespace-event")
          : null,
    });

    return NextResponse.json({ ok: true, trashed: ids.length });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
