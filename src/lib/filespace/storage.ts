import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { env } from "@/lib/env";
import { FilespaceError } from "@/lib/filespace/errors";
import { assertSafeId } from "@/lib/filespace/validate";
import { prisma } from "@/lib/prisma";

const CIPHERTEXT_EXTENSION = ".enc";

export function filespaceRoot(): string {
  return path.resolve(process.cwd(), env.DATA_DIR, "filespace");
}

function safeRelativePath(workspaceId: string, entryId: string, versionId: string): string {
  assertSafeId(workspaceId, "Workspace id");
  assertSafeId(entryId, "Entry id");
  assertSafeId(versionId, "Version id");
  return path.posix.join(workspaceId, entryId, `${versionId}${CIPHERTEXT_EXTENSION}`);
}

export function resolveCiphertextPath(relativePath: string): string {
  const root = filespaceRoot();
  const resolved = path.resolve(root, relativePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new FilespaceError("Invalid storage path.", 400);
  }
  return resolved;
}

export function ciphertextRelativePath(
  workspaceId: string,
  entryId: string,
  versionId: string,
): string {
  return safeRelativePath(workspaceId, entryId, versionId);
}

export async function saveCiphertextStream(input: {
  workspaceId: string;
  entryId: string;
  versionId: string;
  body: ReadableStream<Uint8Array> | null;
  maxBytes: number;
}): Promise<{ size: number; storagePath: string }> {
  if (!input.body) {
    throw new FilespaceError("An encrypted file body is required.", 400);
  }

  const storagePath = safeRelativePath(input.workspaceId, input.entryId, input.versionId);
  const destination = resolveCiphertextPath(storagePath);
  const tempPath = `${destination}.part-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await mkdir(path.dirname(destination), { recursive: true });

  let received = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > input.maxBytes) {
        callback(new FilespaceError("File exceeds the configured size limit.", 413));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(input.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      limit,
      createWriteStream(tempPath, { flags: "wx" }),
    );
    await rename(tempPath, destination);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (error instanceof FilespaceError) throw error;
    throw new FilespaceError("Failed to store the encrypted file.", 500);
  }

  return { size: received, storagePath };
}

export async function openCiphertextStream(storagePath: string): Promise<{
  stream: ReadableStream<Uint8Array>;
  size: number;
}> {
  const absolute = resolveCiphertextPath(storagePath);
  let size: number;
  try {
    const info = await stat(absolute);
    if (!info.isFile()) throw new FilespaceError("File not found.", 404);
    size = info.size;
  } catch (error) {
    if (error instanceof FilespaceError) throw error;
    throw new FilespaceError("File not found.", 404);
  }

  const nodeStream = createReadStream(absolute);
  return {
    stream: Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>,
    size,
  };
}

export async function removeCiphertextFile(storagePath: string): Promise<void> {
  const absolute = resolveCiphertextPath(storagePath);
  await rm(absolute, { force: true }).catch(() => undefined);
}

export async function removeEntryData(workspaceId: string, entryId: string): Promise<void> {
  assertSafeId(workspaceId, "Workspace id");
  assertSafeId(entryId, "Entry id");
  await rm(path.join(filespaceRoot(), workspaceId, entryId), {
    recursive: true,
    force: true,
  }).catch(() => undefined);
}

export async function removeWorkspaceData(workspaceId: string): Promise<void> {
  assertSafeId(workspaceId, "Workspace id");
  await rm(path.join(filespaceRoot(), workspaceId), {
    recursive: true,
    force: true,
  }).catch(() => undefined);
}

export async function workspaceCiphertextBytes(workspaceId: string): Promise<number> {
  const aggregate = await prisma.filespaceEntryVersion.aggregate({
    where: { entry: { workspaceId } },
    _sum: { size: true },
  });
  return aggregate._sum.size ?? 0;
}

export async function workspaceEntryCount(workspaceId: string): Promise<number> {
  return prisma.filespaceEntry.count({
    where: { workspaceId, deletedAt: null },
  });
}
