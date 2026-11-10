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
import {
  assertCipherEnvelope,
  assertKind,
  assertSafeId,
} from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ENTRIES_PER_LIST = 5000;
const MAX_TREE_DEPTH = 64;

async function assertParentFolder(workspaceId: string, parentId: string | null) {
  if (!parentId) return null;
  const parent = await prisma.filespaceEntry.findFirst({
    where: { id: parentId, workspaceId, deletedAt: null },
    select: { id: true, kind: true, parentId: true },
  });
  if (!parent) throw new FilespaceError("Parent folder not found.", 404);
  if (parent.kind !== "folder") {
    throw new FilespaceError("Entries can only be placed inside a folder.", 400);
  }
  return parent;
}

async function assertDepth(workspaceId: string, startParentId: string | null) {
  let cursor = startParentId;
  let depth = 0;
  while (cursor) {
    depth += 1;
    if (depth > MAX_TREE_DEPTH) {
      throw new FilespaceError("Folder nesting is too deep.", 400);
    }
    const parent = await prisma.filespaceEntry.findFirst({
      where: { id: cursor, workspaceId },
      select: { parentId: true },
    });
    if (!parent) break;
    cursor = parent.parentId;
  }
}

async function loadAncestors(workspaceId: string, parentId: string | null) {
  const ancestors: Array<{ id: string; encryptedMetadata: string }> = [];
  let cursor = parentId;
  let guard = 0;
  while (cursor && guard < MAX_TREE_DEPTH) {
    guard += 1;
    const entry = await prisma.filespaceEntry.findFirst({
      where: { id: cursor, workspaceId },
      select: { id: true, parentId: true, encryptedMetadata: true },
    });
    if (!entry) break;
    ancestors.unshift({ id: entry.id, encryptedMetadata: entry.encryptedMetadata });
    cursor = entry.parentId;
  }
  return ancestors;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");
    const { workspaceId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const { searchParams } = new URL(request.url);
    const trash = searchParams.get("trash") === "1";
    const all = searchParams.get("all") === "1";
    const parentParam = searchParams.get("parentId");
    const parentId = parentParam ? assertSafeId(parentParam, "Parent id") : null;

    if (parentId && !all) {
      await assertParentFolder(workspaceId, parentId);
    }

    const entries = await prisma.filespaceEntry.findMany({
      where: all
        ? { workspaceId, deletedAt: null }
        : trash
          ? { workspaceId, deletedAt: { not: null } }
          : { workspaceId, parentId, deletedAt: null },
      orderBy: [{ kind: "asc" }, { updatedAt: "desc" }],
      take: MAX_ENTRIES_PER_LIST,
      include: { _count: { select: { versions: true } } },
    });

    const ancestors = trash || all ? [] : await loadAncestors(workspaceId, parentId);

    return NextResponse.json({
      entries: entries.map(serializeEntry),
      ancestors,
      parentId,
      trash,
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const { workspaceId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);
    const body = await readFilespaceJson(request);

    const kind = assertKind(body.kind);
    const parentId = body.parentId
      ? assertSafeId(String(body.parentId), "Parent id")
      : null;
    const encryptedMetadata = assertCipherEnvelope(
      body.encryptedMetadata,
      "Entry metadata",
    );
    const encryptedFileKey =
      kind === "file"
        ? assertCipherEnvelope(body.encryptedFileKey, "File key", 24 * 1024)
        : null;

    if (kind === "folder" && body.encryptedFileKey !== undefined && body.encryptedFileKey !== null) {
      throw new FilespaceError("Folders cannot carry a file key.", 400);
    }

    await assertParentFolder(workspaceId, parentId);
    await assertDepth(workspaceId, parentId);

    const entry = await prisma.filespaceEntry.create({
      data: {
        workspaceId,
        parentId,
        kind,
        encryptedMetadata,
        encryptedFileKey,
        createdById: auth.userId,
        updatedById: auth.userId,
      },
      include: { _count: { select: { versions: true } } },
    });

    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: kind === "folder" ? "folder.created" : "file.created",
      entryId: entry.id,
      encryptedMessage:
        typeof body.encryptedEvent === "string" ? body.encryptedEvent : null,
    });

    return NextResponse.json({ entry: serializeEntry(entry) }, { status: 201 });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
