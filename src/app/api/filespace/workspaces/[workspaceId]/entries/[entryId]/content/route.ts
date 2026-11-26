import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import { env } from "@/lib/env";
import {
  enforceFilespaceRateLimit,
  recordFilespaceEvent,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { FilespaceError, isUniqueConstraintError } from "@/lib/filespace/errors";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import {
  openCiphertextStream,
  removeCiphertextFile,
  saveCiphertextStream,
  workspaceCiphertextBytes,
} from "@/lib/filespace/storage";
import { assertCipherEnvelope } from "@/lib/filespace/validate";
import { FILE_CHUNK_SIZE, FILE_HEADER_BYTES } from "@/lib/filespace/crypto";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADER_KEY = "x-filespace-key";
const HEADER_EVENT = "x-filespace-event";

async function loadFileEntry(workspaceId: string, entryId: string) {
  const entry = await prisma.filespaceEntry.findFirst({
    where: { id: entryId, workspaceId },
    select: {
      id: true,
      kind: true,
      deletedAt: true,
      currentVersion: true,
      encryptedFileKey: true,
    },
  });
  if (!entry) throw new FilespaceError("Entry not found.", 404);
  if (entry.kind !== "file") {
    throw new FilespaceError("Folders do not have file content.", 400);
  }
  return entry;
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ workspaceId: string; entryId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "upload");
    const { workspaceId, entryId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);
    const entry = await loadFileEntry(workspaceId, entryId);
    if (entry.deletedAt) {
      throw new FilespaceError("Restore the file before uploading content.", 409);
    }

    const headerKey = request.headers.get(HEADER_KEY);
    const encryptedFileKey = headerKey
      ? assertCipherEnvelope(headerKey, "File key", 24 * 1024)
      : entry.encryptedFileKey;
    if (!encryptedFileKey) {
      throw new FilespaceError("A wrapped file key is required.", 400);
    }

    const total = await workspaceCiphertextBytes(workspaceId);
    const declared = Number.parseInt(request.headers.get("content-length") ?? "", 10);
    if (
      Number.isFinite(declared) &&
      declared > 0 &&
      total + declared > env.FILESPACE_MAX_WORKSPACE_BYTES
    ) {
      throw new FilespaceError("Workspace storage quota exceeded.", 413);
    }

    const versionId = randomUUID().replace(/-/g, "");

    const saved = await saveCiphertextStream({
      workspaceId,
      entryId,
      versionId,
      body: request.body,
      // The client limit is on the plaintext; ciphertext adds the fixed header
      // plus a 4-byte length and 16-byte GCM tag per chunk. Allow that framing
      // so a file exactly at the advertised limit is not rejected.
      maxBytes:
        env.FILESPACE_MAX_FILE_BYTES +
        FILE_HEADER_BYTES +
        20 * Math.ceil(env.FILESPACE_MAX_FILE_BYTES / FILE_CHUNK_SIZE),
    });

    if (total + saved.size > env.FILESPACE_MAX_WORKSPACE_BYTES) {
      await removeCiphertextFile(saved.storagePath);
      throw new FilespaceError("Workspace storage quota exceeded.", 413);
    }

    let version = entry.currentVersion + 1;
    try {
      await prisma.$transaction(async (tx) => {
        // Version numbers are monotonic even after restoring an old version:
        // currentVersion may point backwards, so derive the next number from
        // the highest stored version instead.
        const latest = await tx.filespaceEntryVersion.aggregate({
          where: { entryId },
          _max: { version: true },
        });
        version = (latest._max.version ?? 0) + 1;

        await tx.filespaceEntryVersion.create({
          data: {
            entryId,
            version,
            encryptedFileKey,
            storagePath: saved.storagePath,
            size: saved.size,
            createdById: auth.userId,
          },
        });
        await tx.filespaceEntry.update({
          where: { id: entryId },
          data: {
            encryptedFileKey,
            size: saved.size,
            currentVersion: version,
            updatedById: auth.userId,
          },
        });
      });
    } catch (error) {
      await removeCiphertextFile(saved.storagePath);
      if (isUniqueConstraintError(error)) {
        throw new FilespaceError("Another upload already created this version. Retry.", 409);
      }
      throw error;
    }

    const rawEvent = request.headers.get(HEADER_EVENT);
    await recordFilespaceEvent({
      workspaceId,
      actorId: auth.userId,
      type: "file.uploaded",
      entryId,
      encryptedMessage: rawEvent,
    });

    return NextResponse.json({
      ok: true,
      version,
      size: saved.size,
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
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
    const entry = await loadFileEntry(workspaceId, entryId);
    if (entry.deletedAt) {
      throw new FilespaceError("The file is in the trash.", 410);
    }

    const { searchParams } = new URL(request.url);
    const requestedVersion = searchParams.get("version");
    let storagePath: string;

    if (requestedVersion) {
      const versionNumber = Number.parseInt(requestedVersion, 10);
      if (!Number.isInteger(versionNumber) || versionNumber < 1) {
        throw new FilespaceError("Invalid version.", 400);
      }
      const version = await prisma.filespaceEntryVersion.findFirst({
        where: { entryId, version: versionNumber },
        select: { storagePath: true },
      });
      if (!version) throw new FilespaceError("Version not found.", 404);
      storagePath = version.storagePath;
    } else {
      const current = await prisma.filespaceEntryVersion.findFirst({
        where: { entryId, version: entry.currentVersion },
        select: { storagePath: true },
      });
      if (!current) throw new FilespaceError("File content not found.", 404);
      storagePath = current.storagePath;
    }

    const { stream, size } = await openCiphertextStream(storagePath);

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
        "Cache-Control": "no-store, max-age=0",
        "Content-Disposition": "attachment; filename=\"filespace-encrypted.bin\"",
        "X-Filespace-Ciphertext": "1",
      },
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
