/** Bidirectional handoff state machine DTOs. */

import type { Transcript, TranscriptFileRef } from "./transcript";

export const HANDOFF_DIRECTIONS = ["to_cloud", "to_desktop"] as const;
export type HandoffDirection = (typeof HANDOFF_DIRECTIONS)[number];

export const HANDOFF_STATUSES = [
  "preparing",
  "uploading",
  "ready",
  "committing",
  "completed",
  "aborted",
  "expired",
] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export type HandoffManifestFile = {
  /** Relative POSIX path inside the chat workspace (upload/output/temp preserved). */
  path: string;
  size: number;
  sha256?: string;
  mimeType?: string;
};

export type HandoffManifest = {
  files: HandoffManifestFile[];
  totalBytes: number;
  /** True when the sender only shipped a subset of the workspace (manifest reflects selection). */
  partial?: boolean;
};

export type CreateHandoffRequest = {
  direction: HandoffDirection;
  /** Desktop-local chat id: stable key for the chat on the device. */
  localChatId: string;
  /** Existing server chat to pull back to the desktop (to_desktop only). */
  existingChatId?: string;
  /** Client-generated unique key: re-submitting returns the same handoff. */
  idempotencyKey: string;
  manifest: HandoffManifest;
  /** Canonical transcript being moved. Encrypted at rest server-side. */
  transcript: Transcript;
  autoContinue: boolean;
  resumeInstruction?: string;
  title?: string;
  model?: string;
  /** Desktop device id is derived from the bearer token, never the body. */
};

export type HandoffSummary = {
  id: string;
  direction: HandoffDirection;
  localChatId: string;
  chatId: string | null;
  status: HandoffStatus;
  autoContinue: boolean;
  manifest: HandoffManifest;
  totalBytes: number;
  fileCount: number;
  leaseExpiresAt: string;
  expiresAt: string;
  createdAt: string;
  completedAt?: string | null;
  error?: string | null;
};

export type CreateHandoffResponse = {
  handoff: HandoffSummary;
  /** Base URLs relative to the native API root (client attaches bearer token). */
  files: {
    uploadUrl?: string;
    downloadUrl?: string;
    commitUrl: string;
    abortUrl: string;
    statusUrl: string;
  };
  /** Existing chat snapshot when returning a detached chat to cloud. */
  existingChat?: {
    id: string;
    title: string;
    model: string;
    transcript: Transcript;
  };
};

export type HandoffCommitRequest = {
  /** Optional override when the client had to re-request transfer slots. */
  autoContinue?: boolean;
  resumeInstruction?: string;
};

export type HandoffCommitResponse = {
  handoff: HandoffSummary;
  chatId: string | null;
  /** True when the server started a continuation run after commit. */
  continuationStarted?: boolean;
  agentSessionId?: string | null;
};

export type HandoffAbortResponse = {
  handoff: HandoffSummary;
};

export type HandoffFileListResponse = {
  files: HandoffManifestFile[];
};

/** Local desktop handoff state persisted in SQLite for crash recovery. */
export type LocalHandoffRecord = {
  id: string;
  direction: HandoffDirection;
  localChatId: string;
  chatId?: string | null;
  status: HandoffStatus;
  idempotencyKey: string;
  manifest: HandoffManifest;
  autoContinue: boolean;
  resumeInstruction?: string;
  tempDir?: string;
  createdAt: string;
  updatedAt: string;
  error?: string | null;
};

export type HandoffTranscriptFileRef = TranscriptFileRef;
