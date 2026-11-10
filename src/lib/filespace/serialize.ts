import type { FilespaceEntry } from "@prisma/client";

export type FilespaceEntryDto = {
  id: string;
  workspaceId: string;
  parentId: string | null;
  kind: "folder" | "file";
  encryptedMetadata: string;
  encryptedFileKey: string | null;
  size: number;
  currentVersion: number;
  createdById: string;
  updatedById: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedById: string | null;
  versionCount?: number;
};

export function serializeEntry(
  entry: FilespaceEntry & { _count?: { versions: number } },
): FilespaceEntryDto {
  return {
    id: entry.id,
    workspaceId: entry.workspaceId,
    parentId: entry.parentId,
    kind: entry.kind === "folder" ? "folder" : "file",
    encryptedMetadata: entry.encryptedMetadata,
    encryptedFileKey: entry.encryptedFileKey,
    size: entry.size,
    currentVersion: entry.currentVersion,
    createdById: entry.createdById,
    updatedById: entry.updatedById,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    deletedAt: entry.deletedAt ? entry.deletedAt.toISOString() : null,
    deletedById: entry.deletedById,
    versionCount: entry._count?.versions,
  };
}
