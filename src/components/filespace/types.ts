import type { EntryMetadata, WorkspaceMetadata } from "@/lib/filespace/crypto";

export type KeyEnvelope = {
  wrappedWorkspaceKey: string;
  ephemeralPublicKey: string;
  keyIv: string;
};

export type WorkspaceSummary = {
  id: string;
  encryptedMetadata: string;
  role: string;
  joinedAt: string;
  createdAt: string;
  updatedAt: string;
  creator: { id: string; username: string };
  memberCount: number;
  bytes: number;
  keyEnvelope: KeyEnvelope;
};

export type WorkspaceView = WorkspaceSummary & {
  metadata: WorkspaceMetadata;
  accent: string;
  key: Uint8Array;
};

export type WorkspaceMember = {
  userId: string;
  username: string;
  role: string;
  joinedAt: string;
};

export type WorkspaceDetail = {
  workspace: {
    id: string;
    creatorId: string;
    encryptedMetadata: string;
    createdAt: string;
    updatedAt: string;
    role: string;
    bytes: number;
    entryCount: number;
  };
  keyEnvelope: KeyEnvelope;
  members: WorkspaceMember[];
  invites: Array<{
    id: string;
    userId: string;
    username: string;
    createdAt: string;
    expiresAt: string;
  }>;
};

export type EntryDto = {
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

export type EntryView = EntryDto & {
  meta: EntryMetadata;
};

export type InviteDto = {
  id: string;
  workspaceId: string;
  encryptedMetadata: string;
  encryptedWorkspaceKey: string;
  kdfSalt: string;
  kdfIterations: number;
  invitedBy: { id: string; username: string };
  creator: { id: string; username: string };
  memberCount: number;
  createdAt: string;
  expiresAt: string;
};

export type EventDto = {
  id: string;
  type: string;
  actorId: string;
  actorName: string;
  entryId: string | null;
  encryptedMessage: string | null;
  createdAt: string;
};

export type VersionDto = {
  id: string;
  version: number;
  size: number;
  encryptedFileKey: string;
  createdById: string;
  createdAt: string;
  current: boolean;
};

export type UserDirectoryRow = {
  id: string;
  username: string;
  hasVault: boolean;
  publicKey: string | null;
};

export type VaultPayload = {
  enabled: boolean;
  user: { id: string; username: string; isGuest: boolean };
  hasVault: boolean;
  pendingInvites: number;
  limits?: {
    maxFileBytes: number;
    maxWorkspaceBytes: number;
  };
  vault: {
    publicKey: string;
    encryptedPrivateKey: string;
    kdfSalt: string;
    kdfIterations: number;
    createdAt: string;
  } | null;
};

export type UploadProgress = {
  entryId: string;
  name: string;
  phase: "encrypting" | "uploading" | "done" | "error";
  processed: number;
  total: number;
  error?: string;
};

export type ViewMode = "grid" | "list";
