/**
 * Bidirectional desktop<->cloud handoff state machine.
 *
 * One NativeHandoff row tracks both directions:
 *   preparing -> uploading -> ready -> committing -> completed
 *                                        \-> aborted / expired
 *
 * Ownership changes only in the final commit transaction/step. Transfer temp
 * files live under data/native-handoffs/<id>/ (never exposed by path to
 * clients) and are removed on abort/expiry/commit.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { NativeHandoff, Prisma } from "@prisma/client";

import {
  NativeApiError,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type HandoffCommitRequest,
  type HandoffCommitResponse,
  type HandoffManifest,
  type HandoffManifestFile,
  type HandoffSummary,
  type Transcript,
  type TranscriptFileRef,
  type TranscriptMessage,
  type TranscriptToolCall,
} from "@native-protocol";
import { isAdminUsername } from "@/lib/admin";
import { getAppSettings, getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  appendMessageToChat,
  getConversationForModel,
  getConversationForModelFromLeaf,
} from "@/lib/chat-store";
import { buildActivePath } from "@/lib/chat-tree";
import { decodeUserAttachmentsPayload, type ChatToolCall, type MessageSegment } from "@/lib/chat-types";
import {
  decodeKeyFromBase64,
  decryptString,
  encryptString,
} from "@/lib/crypto";
import { env } from "@/lib/env";
import { getSessionKey } from "@/lib/keys";
import { prisma } from "@/lib/prisma";
import {
  isModelAllowedForViewer,
  normalizeDefaultModel,
  resolveDefaultModelForViewer,
} from "@/lib/providers";
import {
  createHostWorkspace,
  deleteHostWorkspace,
} from "@/lib/agent/workspace";
import {
  SandboxError,
  sandboxCreateWorkspace,
  sandboxFileDelete,
  sandboxFileManifest,
  sandboxFileStreamDownload,
  sandboxFileStreamUpload,
  sandboxHealthCheck,
} from "@/lib/agent/sandbox";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import {
  createAgentTurnEventCollector,
  maybeAutoGenerateChatTitle,
} from "@/lib/agent/agent-turn-service";
import {
  agentSignals,
  claimAgentSessionForRun,
  clearGracefulStop,
} from "@/lib/agent/runner-store";
import { endLiveRun } from "@/lib/agent/live-state";

import type { NativeAuthContext } from "./device-auth";
import { createNativeEvent } from "./events";
import { ACTIVE_HANDOFF_STATUSES, getActiveHandoffForChat } from "./ownership";
import { normalizeWorkspacePath } from "./paths";
import { ensureNativeHandoffDir, nativeHandoffDir, removeNativeHandoffDir } from "./storage";

const MAX_TRANSCRIPT_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_MESSAGES = 5000;

type ContinuationState = {
  state: "pending" | "started" | "done" | "failed" | "cancelled";
  attempts: number;
  baseline?: string;
  startedAt?: string;
  finishedAt?: string;
  cancelledAt?: string;
  /** Per-attempt lease id; lets a stale worker avoid overwriting a newer state. */
  attemptId?: string;
  error?: string;
};

const MAX_CONTINUATION_ATTEMPTS = 3;
const CONTINUATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CONTINUATION_STARTED_LEASE_MS = 2 * 60 * 1000;

type TransferState = {
  files: Record<string, { size: number; sha256: string; uploadedAt: string }>;
  meta?: { fingerprint?: string };
  continuation?: ContinuationState;
};

function parseTransferState(raw: string | null | undefined): TransferState {
  if (!raw) return { files: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<TransferState>;
    return {
      files: parsed && typeof parsed.files === "object" && parsed.files ? parsed.files : {},
      ...(parsed?.meta ? { meta: parsed.meta } : {}),
      ...(parsed?.continuation ? { continuation: parsed.continuation } : {}),
    };
  } catch {
    return { files: {} };
  }
}

function parseManifestRaw(raw: string): HandoffManifest {
  try {
    const parsed = JSON.parse(raw) as Partial<HandoffManifest>;
    return {
      files: Array.isArray(parsed.files) ? parsed.files : [],
      totalBytes: typeof parsed.totalBytes === "number" ? parsed.totalBytes : 0,
      ...(parsed.partial !== undefined ? { partial: parsed.partial } : {}),
    };
  } catch {
    return { files: [], totalBytes: 0 };
  }
}

function parseTranscriptJson(raw: string): Transcript | null {
  try {
    return JSON.parse(raw) as Transcript;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateManifestForCreate(raw: unknown, limits: { maxFiles: number; maxTotalBytes: number }): HandoffManifest {
  if (!isObject(raw)) {
    throw new NativeApiError("invalid_request", "manifest must be an object.", 400);
  }
  const rawFiles = raw.files;
  if (!Array.isArray(rawFiles)) {
    throw new NativeApiError("invalid_request", "manifest.files must be an array.", 400);
  }
  if (rawFiles.length > limits.maxFiles) {
    throw new NativeApiError(
      "payload_too_large",
      `Manifest exceeds the ${limits.maxFiles}-file handoff cap.`,
      413,
      { details: { maxFiles: limits.maxFiles, files: rawFiles.length } },
    );
  }
  const seen = new Set<string>();
  const files: HandoffManifestFile[] = [];
  let total = 0;
  for (const item of rawFiles) {
    if (!isObject(item)) {
      throw new NativeApiError("invalid_request", "Each manifest file must be an object.", 400);
    }
    const filePath = normalizeWorkspacePath(item.path, "manifest.files[].path");
    if (seen.has(filePath)) {
      throw new NativeApiError("invalid_request", `Duplicate manifest path: ${filePath}`, 400);
    }
    seen.add(filePath);
    const size = item.size;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0 || !Number.isInteger(size)) {
      throw new NativeApiError("invalid_request", `Invalid size for ${filePath}.`, 400);
    }
    if (total + size > limits.maxTotalBytes) {
      throw new NativeApiError(
        "payload_too_large",
        `Manifest exceeds the ${limits.maxTotalBytes}-byte handoff cap.`,
        413,
        { details: { maxTotalBytes: limits.maxTotalBytes } },
      );
    }
    total += size;
    let sha256: string | undefined;
    if (typeof item.sha256 === "string" && item.sha256.trim()) {
      const normalized = item.sha256.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(normalized)) {
        throw new NativeApiError("invalid_request", `Invalid sha256 for ${filePath}.`, 400);
      }
      sha256 = normalized;
    }
    files.push({
      path: filePath,
      size,
      ...(sha256 ? { sha256 } : {}),
      ...(typeof item.mimeType === "string" && item.mimeType.trim()
        ? { mimeType: item.mimeType.trim().slice(0, 200) }
        : {}),
    });
  }
  const declaredTotal = typeof raw.totalBytes === "number" ? raw.totalBytes : total;
  if (declaredTotal !== total) {
    throw new NativeApiError("invalid_request", "Manifest totalBytes does not match the file sizes.", 400);
  }
  return { files, totalBytes: total, ...(raw.partial === true ? { partial: true } : {}) };
}

function validateTranscriptForCreate(raw: unknown): Transcript {
  if (!isObject(raw)) {
    throw new NativeApiError("invalid_request", "transcript must be an object.", 400);
  }
  if (raw.version !== 1) {
    throw new NativeApiError("invalid_request", "Unsupported transcript version.", 400);
  }
  if (!Array.isArray(raw.messages)) {
    throw new NativeApiError("invalid_request", "transcript.messages must be an array.", 400);
  }
  if (raw.messages.length > MAX_TRANSCRIPT_MESSAGES) {
    throw new NativeApiError("payload_too_large", "Transcript has too many messages.", 413);
  }
  const roles = new Set(["system", "user", "assistant", "tool"]);
  for (const message of raw.messages) {
    if (!isObject(message)) {
      throw new NativeApiError("invalid_request", "Invalid transcript message.", 400);
    }
    if (!roles.has(String(message.role))) {
      throw new NativeApiError("invalid_request", "Invalid transcript message role.", 400);
    }
    if (typeof message.content !== "string") {
      throw new NativeApiError("invalid_request", "Transcript message content must be a string.", 400);
    }
    if (typeof message.createdAt !== "string") {
      throw new NativeApiError("invalid_request", "Transcript message createdAt must be a string.", 400);
    }
  }
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, "utf8") > MAX_TRANSCRIPT_BYTES) {
    throw new NativeApiError(
      "payload_too_large",
      `Transcript exceeds the ${MAX_TRANSCRIPT_BYTES}-byte handoff cap.`,
      413,
    );
  }
  return raw as unknown as Transcript;
}

function requestFingerprint(input: {
  direction: string;
  localChatId: string;
  existingChatId?: string;
  manifest: HandoffManifest;
  transcript?: unknown;
}): string {
  const hash = createHash("sha256");
  hash.update(input.direction);
  hash.update("|");
  hash.update(input.localChatId);
  hash.update("|");
  hash.update(input.existingChatId ?? "");
  hash.update("|");
  hash.update(JSON.stringify(input.manifest));
  hash.update("|");
  if (input.transcript !== undefined) hash.update(JSON.stringify(input.transcript));
  return hash.digest("hex");
}

export function toHandoffSummary(row: NativeHandoff): HandoffSummary {
  const manifest = parseManifestRaw(row.manifestJson);
  return {
    id: row.id,
    direction: row.direction as HandoffSummary["direction"],
    localChatId: row.localChatId,
    chatId: row.chatId,
    status: row.status as HandoffSummary["status"],
    autoContinue: row.autoContinue,
    manifest,
    totalBytes: row.totalBytes,
    fileCount: row.fileCount,
    leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    error: row.error,
  };
}

async function emitHandoffUpdated(row: NativeHandoff, userKey: Buffer): Promise<void> {
  await createNativeEvent({
    userId: row.userId,
    deviceId: row.deviceId,
    type: "handoff.updated",
    payload: { handoff: toHandoffSummary(row) },
    userKey,
  }).catch(() => undefined);
}

async function expireRowIfNeeded(row: NativeHandoff): Promise<NativeHandoff> {
  if (
    (ACTIVE_HANDOFF_STATUSES as readonly string[]).includes(row.status) &&
    row.expiresAt.getTime() <= Date.now()
  ) {
    await prisma.nativeHandoff.updateMany({
      where: { id: row.id, status: { in: [...ACTIVE_HANDOFF_STATUSES] } },
      data: { status: "expired", error: "Transfer expired" },
    });
    await removeNativeHandoffDir(row.id);
    const fresh = await prisma.nativeHandoff.findUnique({ where: { id: row.id } });
    return fresh ?? { ...row, status: "expired", error: "Transfer expired" };
  }
  return row;
}

async function loadOwnedHandoff(
  ctx: NativeAuthContext,
  handoffId: string,
): Promise<NativeHandoff> {
  const row = await prisma.nativeHandoff.findFirst({
    where: { id: handoffId, userId: ctx.auth.userId, deviceId: ctx.device.id },
  });
  if (!row) throw new NativeApiError("handoff_not_found", "Handoff not found.", 404);
  return expireRowIfNeeded(row);
}

function filePathContained(baseDir: string, relPath: string): { full: string; base: string } {
  const base = resolve(baseDir);
  const full = resolve(base, relPath);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new NativeApiError("workspace_path_invalid", "Path escapes the handoff directory.", 400);
  }
  return { full, base };
}

// ── Create ───────────────────────────────────────────────────────────────────

export async function createNativeHandoff(
  ctx: NativeAuthContext,
  request: CreateHandoffRequest,
): Promise<CreateHandoffResponse> {
  await reloadAppSettings();
  const settings = getNativeSettings();
  if (!settings.handoff.enabled) {
    throw new NativeApiError("handoff_state_conflict", "Handoffs are disabled.", 403);
  }
  if (request.direction === "to_desktop" && !settings.handoff.bidirectional) {
    throw new NativeApiError("handoff_state_conflict", "Cloud-to-desktop handoff is disabled.", 403);
  }
  if (!["to_cloud", "to_desktop"].includes(request.direction)) {
    throw new NativeApiError("invalid_request", "Invalid handoff direction.", 400);
  }
  ownCheck(request.localChatId, 400, "localChatId is required.");
  ownCheck(request.idempotencyKey, 400, "idempotencyKey is required.");
  if (request.localChatId.length > 200 || request.idempotencyKey.length < 8 || request.idempotencyKey.length > 200) {
    throw new NativeApiError("invalid_request", "Invalid localChatId or idempotencyKey.", 400);
  }

  const limits = {
    maxFiles: settings.handoff.maxFiles,
    maxTotalBytes: settings.handoff.maxTotalBytes,
  };

  // Validate the client manifest/transcript shape up-front for both directions
  // so malformed payloads are rejected consistently.
  const clientManifest = validateManifestForCreate(request.manifest, limits);
  const clientTranscript =
    request.transcript && typeof request.transcript === "object"
      ? validateTranscriptForCreate(request.transcript)
      : undefined;

  const fingerprint = requestFingerprint({
    direction: request.direction,
    localChatId: request.localChatId,
    existingChatId: request.existingChatId,
    manifest: clientManifest,
    transcript: clientTranscript,
  });

  // Idempotent replay by (device, idempotencyKey).
  const existing = await prisma.nativeHandoff.findUnique({
    where: {
      deviceId_idempotencyKey: {
        deviceId: ctx.device.id,
        idempotencyKey: request.idempotencyKey,
      },
    },
  });
  if (existing) {
    const fresh = await expireRowIfNeeded(existing);
    const state = parseTransferState(fresh.transferStateJson);
    if (state.meta?.fingerprint && state.meta.fingerprint !== fingerprint) {
      throw new NativeApiError(
        "handoff_idempotency_conflict",
        "This idempotencyKey was already used for a different handoff request.",
        409,
      );
    }
    if (fresh.status === "expired") {
      throw new NativeApiError("handoff_expired", "Handoff transfer expired.", 410);
    }
    if (fresh.status === "aborted") {
      throw new NativeApiError("handoff_state_conflict", "Handoff was aborted.", 409);
    }
    return buildCreateResponse(fresh, ctx);
  }

  let chatId: string | null = null;
  let manifest: HandoffManifest;
  let transcript: Transcript;
  let existingChatSnapshot: CreateHandoffResponse["existingChat"];

  const resumeEnabled =
    request.autoContinue === true && settings.handoff.allowAutomaticContinuation;
  let model: string;
  if (request.model?.trim()) {
    const normalized = normalizeDefaultModel(request.model.trim());
    if (!isModelAllowedForViewer(normalized, ctx.isAdmin)) {
      throw new NativeApiError(
        "model_not_allowed",
        `Model "${normalized}" is not available to your account.`,
        403,
      );
    }
    model = normalized;
  } else {
    const fallback = await resolveDefaultModelForViewer(ctx.isAdmin).catch(() => "");
    model = fallback || normalizeDefaultModel(getAppSettings().models.default);
  }

  if (request.direction === "to_desktop") {
    if (!request.existingChatId) {
      throw new NativeApiError(
        "invalid_request",
        "existingChatId is required for a to_desktop handoff.",
        400,
      );
    }
    const chat = await prisma.chat.findFirst({
      where: { id: request.existingChatId, userId: ctx.auth.userId, nativeStaging: false },
      include: { agentSession: true, ownerDevice: { select: { name: true } } },
    });
    if (!chat) throw new NativeApiError("chat_not_found", "Chat not found.", 404);
    if (chat.ownerKind === "desktop" && chat.ownerDeviceId !== ctx.device.id) {
      throw new NativeApiError(
        "chat_owned_by_desktop",
        "This chat is owned by another desktop device.",
        409,
        { details: { ownerDeviceId: chat.ownerDeviceId } },
      );
    }
    if (chat.agentSession) {
      const session = chat.agentSession;
      if (
        agentSignals.has(session.id) ||
        session.status === "thinking" ||
        session.status === "executing"
      ) {
        throw new NativeApiError(
          "run_active",
          "A cloud run is active for this chat. Stop it before pulling the chat to desktop.",
          409,
          { details: { sessionId: session.id, status: session.status } },
        );
      }
    }
    const locked = await getActiveHandoffForChat(chat.id);
    if (locked) {
      throw new NativeApiError(
        "handoff_state_conflict",
        "A handoff is already in progress for this chat.",
        409,
        { details: { handoffId: locked.id } },
      );
    }

    chatId = chat.id;
    if (chat.ownerKind === "desktop") {
      // Already detached: the workspace files were removed at detachment; only
      // the frozen transcript is available.
      const latest = await prisma.nativeHandoff.findFirst({
        where: { chatId: chat.id, direction: "to_desktop", status: "completed" },
        orderBy: { createdAt: "desc" },
      });
      const snapshot =
        latest?.snapshotCipher && ctx.auth.userKey
          ? snapshotFromCipher(latest.snapshotCipher, ctx.auth.userKey)
          : null;
      manifest = { files: [], totalBytes: 0 };
      transcript = snapshot?.transcript ?? (await buildServerTranscript(chat.id, ctx.auth.userKey, [], model, ctx.auth.userId));
    } else {
      let files: HandoffManifestFile[] = [];
      if (chat.agentSession) {
        const healthy = await sandboxHealthCheck().catch(() => false);
        if (healthy) {
          try {
            const found = await sandboxFileManifest(chat.agentSession.id, {
              maxFiles: limits.maxFiles + 1,
            });
            files = found.files.map((file) => ({
              path: file.path,
              size: file.size,
              ...(file.sha256 ? { sha256: file.sha256 } : {}),
              ...(file.mime_type ? { mimeType: file.mime_type } : {}),
            }));
          } catch {
            files = [];
          }
        }
      }
      if (files.length > limits.maxFiles) {
        throw new NativeApiError(
          "workspace_limit_exceeded",
          `Workspace has too many files for a handoff (max ${limits.maxFiles}).`,
          413,
        );
      }
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      if (totalBytes > limits.maxTotalBytes) {
        throw new NativeApiError(
          "workspace_limit_exceeded",
          `Workspace exceeds the ${limits.maxTotalBytes}-byte handoff cap.`,
          413,
        );
      }
      manifest = { files, totalBytes };
      transcript = await buildServerTranscript(chat.id, ctx.auth.userKey, files, model, ctx.auth.userId);
    }
    existingChatSnapshot = {
      id: chat.id,
      title: safeDecrypt(chat.encryptedTitle, ctx.auth.userKey) ?? transcript.title ?? "Chat",
      model: chat.model,
      transcript,
    };
  } else {
    // to_cloud
    if (!clientTranscript) {
      throw new NativeApiError("invalid_request", "transcript is required for a to_cloud handoff.", 400);
    }
    manifest = clientManifest;
    transcript = clientTranscript;

    // Prefer returning an already-detached chat (same localChatId + device),
    // otherwise promote an existing hidden staging chat.
    const detached = await prisma.nativeHandoff.findFirst({
      where: {
        deviceId: ctx.device.id,
        localChatId: request.localChatId,
        direction: "to_desktop",
        status: "completed",
        chatId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      include: { chat: { select: { id: true, ownerKind: true, ownerDeviceId: true } } },
    });
    const detachedChat = detached?.chat;
    if (
      detachedChat &&
      detachedChat.ownerKind === "desktop" &&
      detachedChat.ownerDeviceId === ctx.device.id
    ) {
      chatId = detachedChat.id;
    } else {
      const link = await prisma.nativeChatLink.findUnique({
        where: {
          deviceId_localChatId_kind: {
            deviceId: ctx.device.id,
            localChatId: request.localChatId,
            kind: "staging",
          },
        },
        select: { chatId: true, userId: true },
      });
      if (link && link.userId === ctx.auth.userId) chatId = link.chatId;
    }
    if (chatId) {
      const locked = await getActiveHandoffForChat(chatId);
      if (locked) {
        throw new NativeApiError(
          "handoff_state_conflict",
          "A handoff is already in progress for this chat.",
          409,
        );
      }
    }
  }

  const now = Date.now();
  const transferTtlMs = settings.handoff.transferTtlSeconds * 1000;
  const expiresAt = new Date(now + transferTtlMs);
  const initialStatus =
    request.direction === "to_cloud"
      ? manifest.files.length > 0
        ? "uploading"
        : "ready"
      : "ready";
  const state: TransferState = { files: {}, meta: { fingerprint } };

  const created = await prisma.nativeHandoff.create({
    data: {
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      direction: request.direction,
      localChatId: request.localChatId,
      chatId: chatId ?? null,
      status: initialStatus,
      idempotencyKey: request.idempotencyKey,
      manifestJson: JSON.stringify(manifest),
      transcriptCipher: encryptString(JSON.stringify(transcript), ctx.auth.userKey),
      resumeInstructionCipher: request.resumeInstruction
        ? encryptString(request.resumeInstruction.slice(0, 8000), ctx.auth.userKey)
        : null,
      autoContinue: resumeEnabled,
      totalBytes: manifest.totalBytes,
      fileCount: manifest.files.length,
      transferStateJson: JSON.stringify(state),
      snapshotCipher:
        request.direction === "to_desktop"
          ? encryptString(JSON.stringify({ transcript, manifest }), ctx.auth.userKey)
          : null,
      encryptedTitle: encryptString(
        (request.title?.trim() || transcript.title || "Imported from desktop").slice(0, 120),
        ctx.auth.userKey,
      ),
      model,
      leaseExpiresAt: expiresAt,
      expiresAt,
    },
  });

  await emitHandoffUpdated(created, ctx.auth.userKey);
  const response = await buildCreateResponse(created, ctx);
  if (existingChatSnapshot) response.existingChat = existingChatSnapshot;
  return response;
}

function ownCheck(value: unknown, _status: number, message: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new NativeApiError("invalid_request", message, _status);
  }
}

function safeDecrypt(cipher: string, userKey: Buffer): string | null {
  try {
    return decryptString(cipher, userKey);
  } catch {
    return null;
  }
}

function snapshotFromCipher(
  cipher: string,
  userKey: Buffer,
): { transcript: Transcript; manifest: HandoffManifest } | null {
  try {
    const parsed = JSON.parse(decryptString(cipher, userKey)) as {
      transcript?: Transcript;
      manifest?: HandoffManifest;
    };
    if (!parsed.transcript || !Array.isArray(parsed.transcript.messages)) return null;
    return {
      transcript: parsed.transcript,
      manifest: parsed.manifest ?? { files: [], totalBytes: 0 },
    };
  } catch {
    return null;
  }
}

async function buildCreateResponse(
  row: NativeHandoff,
  ctx: NativeAuthContext,
): Promise<CreateHandoffResponse> {
  const base = `/api/native/v1/handoffs/${row.id}`;
  const summary = toHandoffSummary(row);
  const response: CreateHandoffResponse = {
    handoff: summary,
    files:
      row.direction === "to_cloud"
        ? {
            uploadUrl: `${base}/files`,
            commitUrl: `${base}/commit`,
            abortUrl: `${base}/abort`,
            statusUrl: base,
          }
        : {
            downloadUrl: `${base}/files`,
            commitUrl: `${base}/commit`,
            abortUrl: `${base}/abort`,
            statusUrl: base,
          },
  };
  if (row.direction === "to_desktop" && row.snapshotCipher) {
    const snapshot = snapshotFromCipher(row.snapshotCipher, ctx.auth.userKey);
    if (snapshot) {
      const chat = row.chatId
        ? await prisma.chat.findFirst({ where: { id: row.chatId, userId: ctx.auth.userId } })
        : null;
      if (chat) {
        response.existingChat = {
          id: chat.id,
          title: safeDecrypt(chat.encryptedTitle, ctx.auth.userKey) ?? "Chat",
          model: chat.model,
          transcript: snapshot.transcript,
        };
      }
    }
  }
  return response;
}

// ── Server transcript export ────────────────────────────────────────────────

type TranscriptSourceMessage = {
  id: string;
  parentId: string | null;
  role: string;
  encryptedContent: string;
  encryptedReasoning: string | null;
  encryptedReasoningSegments: string | null;
  encryptedContentSegments: string | null;
  encryptedToolPayload: string | null;
  encryptedToolCalls: string | null;
  usagePromptTokens: number | null;
  usageCompletionTokens: number | null;
  usageTotalTokens: number | null;
  usageCachedTokens: number | null;
  energyJoules: number | null;
  energyKwh: number | null;
  energyDurationSeconds: number | null;
  providerModel: string | null;
  ttftMs: number | null;
  avgTokensPerSecond: number | null;
  createdAt: Date;
};

function mapSegments(raw: string | null, userKey: Buffer): MessageSegment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(decryptString(raw, userKey));
    if (!Array.isArray(parsed)) return undefined;
    const out: MessageSegment[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as MessageSegment).text === "string" &&
        typeof (item as MessageSegment).beforeToolIndex === "number"
      ) {
        out.push({
          text: (item as MessageSegment).text,
          beforeToolIndex: (item as MessageSegment).beforeToolIndex,
        });
      }
    }
    return out.length ? out : undefined;
  } catch {
    return undefined;
  }
}

function mapServerToolCalls(
  raw: string | null,
  userKey: Buffer,
  toolRows: Array<{
    toolName: string;
    arguments: string;
    result: string | null;
    error: string | null;
    durationMs: number | null;
    status: string;
    createdAt: Date;
    completedAt: Date | null;
  }>,
): TranscriptToolCall[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(decryptString(raw, userKey));
    if (!Array.isArray(parsed)) return undefined;
    const out: TranscriptToolCall[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const tc = item as ChatToolCall;
      if (typeof tc.toolCallId !== "string" || typeof tc.toolName !== "string") continue;
      const row = toolRows.find(
        (r) => r.toolName === tc.toolName && (r.status === "success" || r.status === "error"),
      );
      const status: TranscriptToolCall["status"] =
        tc.status === "success" || tc.status === "error" ? tc.status : "running";
      const call: TranscriptToolCall = {
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        status: row
          ? row.status === "success"
            ? "success"
            : "error"
          : status,
        execution: "cloud",
      };
      if (tc.arguments) call.arguments = tc.arguments;
      const output = tc.output ?? (row?.result ? row.result : undefined);
      if (output !== undefined) call.output = output;
      const error = tc.error ?? (row?.error ?? undefined);
      if (error !== undefined) call.error = error;
      if (typeof tc.durationMs === "number") call.durationMs = tc.durationMs;
      else if (typeof row?.durationMs === "number") call.durationMs = row.durationMs;
      if (row?.createdAt) call.createdAt = row.createdAt.toISOString();
      if (row?.completedAt) call.completedAt = row.completedAt.toISOString();
      out.push(call);
    }
    return out.length ? out : undefined;
  } catch {
    return undefined;
  }
}

async function buildServerTranscript(
  chatId: string,
  userKey: Buffer,
  files: HandoffManifestFile[],
  model: string,
  userId: string,
): Promise<Transcript> {
  const chat = await prisma.chat.findFirst({
    where: { id: chatId, userId },
    include: { agentSession: { select: { id: true } } },
  });
  if (!chat) throw new NativeApiError("chat_not_found", "Chat not found.", 404);

  const messages: TranscriptSourceMessage[] = await prisma.message.findMany({
    where: { chatId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  // Only the active branch is part of the conversation the user is looking at.
  // Hidden sibling variants (rerolls / edits) must never leak into a handoff.
  const activeMessages = buildActivePath(messages, chat.activeLeafId);
  const toolRows = chat.agentSession
    ? await prisma.agentToolCall.findMany({
        where: { sessionId: chat.agentSession.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    : [];

  const outMessages: TranscriptMessage[] = [];
  for (const row of activeMessages) {
    let content = "";
    try {
      content = decryptString(row.encryptedContent, userKey);
    } catch {
      continue;
    }
    let reasoning: string | undefined;
    if (row.encryptedReasoning) {
      reasoning = safeDecrypt(row.encryptedReasoning, userKey) ?? undefined;
    }
    const reasoningSegments = mapSegments(row.encryptedReasoningSegments, userKey);
    const contentSegments = mapSegments(row.encryptedContentSegments, userKey);
    let toolPayload: string | undefined;
    if (row.encryptedToolPayload) {
      toolPayload = safeDecrypt(row.encryptedToolPayload, userKey) ?? undefined;
    }
    const attachments = toolPayload ? decodeUserAttachmentsPayload(toolPayload) : [];
    const toolCalls = mapServerToolCalls(row.encryptedToolCalls, userKey, toolRows);
    const message: TranscriptMessage = {
      id: row.id,
      role: row.role as TranscriptMessage["role"],
      content,
      createdAt: row.createdAt.toISOString(),
    };
    if (reasoning !== undefined) message.reasoning = reasoning;
    if (reasoningSegments) message.reasoningSegments = reasoningSegments;
    if (contentSegments) message.contentSegments = contentSegments;
    if (toolPayload !== undefined) message.toolPayload = toolPayload;
    if (attachments.length) message.attachments = attachments;
    if (toolCalls) message.toolCalls = toolCalls;
    if (row.providerModel) message.providerModel = row.providerModel;
    if (row.ttftMs !== null) message.ttftMs = row.ttftMs;
    if (row.avgTokensPerSecond !== null) message.avgTokensPerSecond = row.avgTokensPerSecond;
    if (
      row.usagePromptTokens !== null ||
      row.usageCompletionTokens !== null ||
      row.usageTotalTokens !== null ||
      row.usageCachedTokens !== null ||
      row.energyJoules !== null ||
      row.energyKwh !== null ||
      row.energyDurationSeconds !== null
    ) {
      message.usage = {
        ...(row.usagePromptTokens !== null ? { promptTokens: row.usagePromptTokens } : {}),
        ...(row.usageCompletionTokens !== null ? { completionTokens: row.usageCompletionTokens } : {}),
        ...(row.usageTotalTokens !== null ? { totalTokens: row.usageTotalTokens } : {}),
        ...(row.usageCachedTokens !== null ? { cachedTokens: row.usageCachedTokens } : {}),
        ...(row.energyJoules !== null ? { energyJoules: row.energyJoules } : {}),
        ...(row.energyKwh !== null ? { energyKwh: row.energyKwh } : {}),
        ...(row.energyDurationSeconds !== null
          ? { energyDurationSeconds: row.energyDurationSeconds }
          : {}),
      };
    }
    outMessages.push(message);
  }

  const fileRefs: TranscriptFileRef[] = files.map((file) => ({
    path: file.path,
    kind: file.path.startsWith("output/") ? "output" : file.path.startsWith("temp/") ? "temp" : "upload",
    size: file.size,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
  }));

  const transcript: Transcript = {
    version: 1,
    chatId,
    title: safeDecrypt(chat.encryptedTitle, userKey) ?? undefined,
    model,
    mode: "cloud",
    files: fileRefs,
    messages: outMessages,
    exportedAt: new Date().toISOString(),
  };
  const serialized = JSON.stringify(transcript);
  if (Buffer.byteLength(serialized, "utf8") > MAX_TRANSCRIPT_BYTES) {
    throw new NativeApiError("payload_too_large", "Chat transcript exceeds the handoff size cap.", 413);
  }
  return transcript;
}

// ── Status / files ───────────────────────────────────────────────────────────

export async function getNativeHandoff(
  ctx: NativeAuthContext,
  handoffId: string,
): Promise<{ handoff: HandoffSummary; manifest: HandoffManifest }> {
  const row = await loadOwnedHandoff(ctx, handoffId);
  return { handoff: toHandoffSummary(row), manifest: parseManifestRaw(row.manifestJson) };
}

export async function getNativeHandoffFiles(
  ctx: NativeAuthContext,
  handoffId: string,
): Promise<{ handoff: HandoffSummary; files: HandoffManifestFile[] }> {
  const row = await loadOwnedHandoff(ctx, handoffId);
  const manifest = parseManifestRaw(row.manifestJson);
  return {
    handoff: toHandoffSummary(row),
    files: manifest.files.map((file) => {
      const state = parseTransferState(row.transferStateJson).files[file.path];
      return {
        ...file,
        ...(state ? { sha256: file.sha256 ?? state.sha256 } : {}),
      };
    }),
  };
}

// ── Streaming upload (to_cloud) ──────────────────────────────────────────────

class HandoffUploadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandoffUploadLimitError";
  }
}

export async function uploadNativeHandoffFile(input: {
  ctx: NativeAuthContext;
  handoffId: string;
  rawPath: string | null;
  request: Request;
}): Promise<{ handoff: HandoffSummary; file: { path: string; size: number; sha256: string } }> {
  const settings = getNativeSettings();
  const row = await loadOwnedHandoff(input.ctx, input.handoffId);
  if (row.direction !== "to_cloud") {
    throw new NativeApiError("handoff_state_conflict", "This handoff does not accept uploads.", 409);
  }
  if (!["uploading", "ready"].includes(row.status)) {
    throw new NativeApiError(
      "handoff_state_conflict",
      `Cannot upload while handoff is ${row.status}.`,
      409,
    );
  }
  const relPath = normalizeWorkspacePath(input.rawPath, "path");
  const manifest = parseManifestRaw(row.manifestJson);
  const entry = manifest.files.find((file) => file.path === relPath);
  if (!entry) {
    throw new NativeApiError("invalid_request", "Path is not listed in the handoff manifest.", 400);
  }
  const state = parseTransferState(row.transferStateJson);
  const alreadyBytes = Object.entries(state.files)
    .filter(([path]) => path !== relPath)
    .reduce((sum, [, value]) => sum + value.size, 0);
  const remainingTotal = settings.handoff.maxTotalBytes - alreadyBytes;
  const maxBytes = Math.min(entry.size, remainingTotal);
  if (remainingTotal <= 0) {
    throw new NativeApiError(
      "workspace_limit_exceeded",
      "Handoff total byte cap reached.",
      413,
    );
  }

  const contentLength = Number(input.request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new NativeApiError(
      "payload_too_large",
      `Upload exceeds the ${maxBytes}-byte allowance for this file.`,
      413,
    );
  }

  const dir = await ensureNativeHandoffDir(row.id);
  const filesDir = join(dir, "files");
  await mkdir(filesDir, { recursive: true, mode: 0o700 });
  const { full } = filePathContained(filesDir, relPath);
  await mkdir(dirname(full), { recursive: true, mode: 0o700 });
  const tmp = `${full}.part-${randomUUID()}`;

  const hasher = createHash("sha256");
  let written = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes) {
        callback(new HandoffUploadLimitError("Upload exceeds the allowed size."));
        return;
      }
      hasher.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    const source = input.request.body
      ? Readable.fromWeb(input.request.body as never)
      : Readable.from([]);
    await pipeline(source, counter, createWriteStream(tmp, { mode: 0o600 }));
    const digest = hasher.digest("hex");
    if (written !== entry.size) {
      await unlink(tmp).catch(() => undefined);
      throw new NativeApiError(
        "payload_invalid",
        `Uploaded size (${written}) does not match the manifest (${entry.size}).`,
        422,
      );
    }
    if (entry.sha256 && entry.sha256 !== digest) {
      await unlink(tmp).catch(() => undefined);
      throw new NativeApiError(
        "handoff_hash_mismatch",
        "Uploaded bytes do not match the manifest SHA-256.",
        422,
      );
    }
    await rename(tmp, full);

    state.files[relPath] = {
      size: written,
      sha256: digest,
      uploadedAt: new Date().toISOString(),
    };
    const nextManifest: HandoffManifest = {
      ...manifest,
      files: manifest.files.map((file) =>
        file.path === relPath ? { ...file, sha256: file.sha256 ?? digest } : file,
      ),
    };
    const allUploaded = nextManifest.files.every((file) => Boolean(state.files[file.path]));
    const updated = await prisma.nativeHandoff.update({
      where: { id: row.id },
      data: {
        status: allUploaded ? "ready" : "uploading",
        transferStateJson: JSON.stringify(state),
        manifestJson: JSON.stringify(nextManifest),
        error: null,
      },
    });
    if (allUploaded && row.status !== "ready") {
      await emitHandoffUpdated(updated, input.ctx.auth.userKey);
    }
    return {
      handoff: toHandoffSummary(updated),
      file: { path: relPath, size: written, sha256: digest },
    };
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    if (error instanceof HandoffUploadLimitError) {
      throw new NativeApiError(
        "payload_too_large",
        error.message,
        413,
        { details: { maxBytes } },
      );
    }
    if (error instanceof NativeApiError) throw error;
    const message = error instanceof Error ? error.message : "Upload failed.";
    if (/abort/i.test(message)) throw new NativeApiError("aborted", "Upload aborted.", 499);
    throw new NativeApiError("handoff_state_conflict", message, 500);
  }
}

// ── Streaming download (to_desktop) ──────────────────────────────────────────

export async function openNativeHandoffDownload(input: {
  ctx: NativeAuthContext;
  handoffId: string;
  rawPath: string | null;
  signal: AbortSignal;
  range?: { start?: number; end?: number };
}): Promise<{
  upstream: Response;
  file: HandoffManifestFile;
}> {
  const row = await loadOwnedHandoff(input.ctx, input.handoffId);
  if (row.direction !== "to_desktop") {
    throw new NativeApiError("handoff_state_conflict", "This handoff does not offer downloads.", 409);
  }
  if (!["ready"].includes(row.status)) {
    throw new NativeApiError(
      "handoff_state_conflict",
      `Cannot download while handoff is ${row.status}.`,
      409,
    );
  }
  const relPath = normalizeWorkspacePath(input.rawPath, "path");
  const manifest = parseManifestRaw(row.manifestJson);
  const entry = manifest.files.find((file) => file.path === relPath);
  if (!entry) {
    throw new NativeApiError("invalid_request", "Path is not listed in the handoff manifest.", 400);
  }
  if (!row.chatId) throw new NativeApiError("handoff_state_conflict", "Handoff has no chat.", 409);
  const chat = await prisma.chat.findFirst({
    where: { id: row.chatId, userId: input.ctx.auth.userId },
    include: { agentSession: { select: { id: true } } },
  });
  if (!chat?.agentSession) {
    throw new NativeApiError("not_found", "Workspace not available.", 404);
  }
  if (chat.ownerKind === "desktop") {
    throw new NativeApiError("not_found", "Workspace files were already returned to the desktop.", 404);
  }
  let upstream: Response;
  try {
    upstream = await sandboxFileStreamDownload(chat.agentSession.id, relPath, {
      signal: input.signal,
      timeoutMs: 60_000,
      ...(input.range ? { range: input.range } : {}),
    });
  } catch (error) {
    if (error instanceof SandboxError && error.statusCode === 404) {
      throw new NativeApiError("not_found", "File not found in workspace.", 404);
    }
    if (error instanceof SandboxError && error.statusCode === 416) {
      throw new NativeApiError("invalid_request", "Requested range not satisfiable.", 416);
    }
    throw new NativeApiError("handoff_state_conflict", "Could not read file from workspace.", 502);
  }
  return { upstream, file: entry };
}

// ── Commit ───────────────────────────────────────────────────────────────────

function mapTranscriptToolCalls(raw: TranscriptToolCall[] | undefined): ChatToolCall[] | undefined {
  if (!raw?.length) return undefined;
  const out: ChatToolCall[] = [];
  for (const call of raw) {
    if (!call || typeof call.toolCallId !== "string" || typeof call.toolName !== "string") continue;
    const status =
      call.status === "success" || call.status === "error" ? call.status : "running";
    out.push({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      status,
      ...(call.arguments ? { arguments: call.arguments } : {}),
      ...(typeof call.output === "string" ? { output: call.output } : {}),
      ...(typeof call.error === "string" ? { error: call.error } : {}),
      ...(typeof call.durationMs === "number" ? { durationMs: call.durationMs } : {}),
    });
  }
  return out.length ? out : undefined;
}

function normalizeTranscriptSegmentsForImport(
  segments: TranscriptMessage["contentSegments"] | undefined,
): MessageSegment[] | undefined {
  if (!segments?.length) return undefined;
  const out: MessageSegment[] = [];
  for (const seg of segments) {
    if (seg && typeof seg.text === "string" && typeof seg.beforeToolIndex === "number") {
      out.push({ text: seg.text, beforeToolIndex: seg.beforeToolIndex });
    }
  }
  return out.length ? out : undefined;
}

async function uploadHandoffFilesToWorkspace(input: {
  handoffId: string;
  sessionId: string;
  manifest: HandoffManifest;
  userKey: Buffer;
  existingPaths?: Set<string>;
}): Promise<void> {
  const dir = nativeHandoffDir(input.handoffId);
  const filesDir = join(dir, "files");
  for (const file of input.manifest.files) {
    const { full } = filePathContained(filesDir, file.path);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) {
      throw new NativeApiError(
        "handoff_state_conflict",
        `Uploaded file missing for ${file.path}.`,
        409,
        { details: { path: file.path } },
      );
    }
    const stream = Readable.toWeb(createReadStream(full)) as unknown as ReadableStream<Uint8Array>;
    try {
      await sandboxFileStreamUpload(input.sessionId, file.path, stream, {
        sha256: file.sha256,
        timeoutMs: 30 * 60 * 1000,
      });
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new NativeApiError(
          "handoff_state_conflict",
          `Could not write ${file.path} into the cloud workspace: ${error.message}`,
          502,
        );
      }
      throw error;
    }
  }
  void input.userKey;
  void input.existingPaths;
}

async function createHandoffAgentSession(chatId: string, userId: string): Promise<string> {
  const session = await prisma.agentSession.create({
    data: { chatId, userId, status: "idle", workspacePath: "" },
  });
  const workspacePath = await createHostWorkspace(session.id).catch(() => "");
  if (workspacePath) {
    await prisma.agentSession
      .update({ where: { id: session.id }, data: { workspacePath } })
      .catch(() => undefined);
  }
  return session.id;
}

function transcriptMessageCreateData(input: {
  chatId: string;
  parentId: string | null;
  message: TranscriptMessage;
  userKey: Buffer;
}) {
  const { message, userKey } = input;
  const reasoningSegments = normalizeTranscriptSegmentsForImport(message.reasoningSegments);
  const contentSegments = normalizeTranscriptSegmentsForImport(message.contentSegments);
  const toolCalls = mapTranscriptToolCalls(message.toolCalls);
  return {
    chatId: input.chatId,
    parentId: input.parentId,
    role: message.role,
    encryptedContent: encryptString(message.content, userKey),
    encryptedReasoning: message.reasoning ? encryptString(message.reasoning, userKey) : null,
    encryptedReasoningSegments: reasoningSegments
      ? encryptString(JSON.stringify(reasoningSegments), userKey)
      : null,
    encryptedContentSegments: contentSegments
      ? encryptString(JSON.stringify(contentSegments), userKey)
      : null,
    encryptedToolPayload: message.toolPayload
      ? encryptString(message.toolPayload, userKey)
      : null,
    encryptedToolCalls: toolCalls ? encryptString(JSON.stringify(toolCalls), userKey) : null,
    usagePromptTokens: message.usage?.promptTokens ?? null,
    usageCompletionTokens: message.usage?.completionTokens ?? null,
    usageTotalTokens: message.usage?.totalTokens ?? null,
    usageCachedTokens: message.usage?.cachedTokens ?? null,
    energyJoules: message.usage?.energyJoules ?? null,
    energyKwh: message.usage?.energyKwh ?? null,
    energyDurationSeconds: message.usage?.energyDurationSeconds ?? null,
    providerModel: message.providerModel ?? null,
    ttftMs: message.ttftMs ?? null,
    avgTokensPerSecond: message.avgTokensPerSecond ?? null,
  };
}

/**
 * Atomically replace a chat's transcript with the imported one. Runs inside
 * the caller's transaction so a failure anywhere rolls back to the old
 * messages/activeLeafId instead of leaving an empty or half-imported chat.
 */
async function replaceTranscriptMessagesInTx(
  tx: Prisma.TransactionClient,
  input: { chatId: string; transcript: Transcript; userKey: Buffer },
): Promise<string | null> {
  await tx.message.deleteMany({ where: { chatId: input.chatId } });
  let parentId: string | null = null;
  let lastId: string | null = null;
  for (const message of input.transcript.messages) {
    if (message.hidden) continue;
    if (message.role === "tool") continue;
    const created: { id: string } = await tx.message.create({
      data: transcriptMessageCreateData({
        chatId: input.chatId,
        parentId,
        message,
        userKey: input.userKey,
      }),
      select: { id: true },
    });
    parentId = created.id;
    lastId = created.id;
  }
  return lastId;
}

async function commitToCloud(
  ctx: NativeAuthContext,
  row: NativeHandoff,
  request: HandoffCommitRequest,
): Promise<HandoffCommitResponse> {
  const settings = getNativeSettings();
  const manifest = parseManifestRaw(row.manifestJson);
  const state = parseTransferState(row.transferStateJson);

  // Verify every manifest file was uploaded with matching size/hash.
  const missing: string[] = [];
  for (const file of manifest.files) {
    const uploaded = state.files[file.path];
    if (!uploaded) {
      missing.push(file.path);
      continue;
    }
    if (uploaded.size !== file.size) missing.push(file.path);
    if (file.sha256 && uploaded.sha256 !== file.sha256) missing.push(file.path);
  }
  if (missing.length > 0) {
    throw new NativeApiError(
      "handoff_state_conflict",
      "Not all manifest files have been uploaded/verified.",
      409,
      { details: { missing } },
    );
  }

  const claimed = await prisma.nativeHandoff.updateMany({
    where: { id: row.id, status: { in: ["uploading", "ready"] } },
    data: { status: "committing" },
  });
  if (claimed.count === 0) {
    const fresh = await prisma.nativeHandoff.findUnique({ where: { id: row.id } });
    if (fresh?.status === "completed") {
      return buildCommitResponse(fresh, false);
    }
    throw new NativeApiError("handoff_state_conflict", "Handoff is no longer committable.", 409);
  }

  const transcript = parseTranscriptJson(
    decryptString(row.transcriptCipher, ctx.auth.userKey),
  );
  if (!transcript) {
    await revertCommit(row.id, "uploading", "Stored transcript could not be decrypted.");
    throw new NativeApiError("internal_error", "Stored transcript could not be decrypted.", 500);
  }

  const title = (() => {
    const fromRow = row.encryptedTitle
      ? safeDecrypt(row.encryptedTitle, ctx.auth.userKey)
      : null;
    return (fromRow || transcript.title || "Imported from desktop").trim().slice(0, 120) || "New chat";
  })();

  let createdChatId: string | null = null;
  let createdSessionId: string | null = null;
  let committed = false;
  try {
    let chat = row.chatId
      ? await prisma.chat.findFirst({
          where: { id: row.chatId, userId: ctx.auth.userId },
          include: { agentSession: true },
        })
      : null;
    const wasStaging = chat?.nativeStaging === true;
    const hadExistingSession = Boolean(chat?.agentSession);

    if (!chat) {
      chat = await prisma.chat.create({
        data: {
          userId: ctx.auth.userId,
          encryptedTitle: encryptString(title, ctx.auth.userKey),
          model: row.model || normalizeDefaultModel(getAppSettings().models.default),
          webSearchEnabled: true,
          agentModeLocked: true,
          ownerKind: "cloud",
        },
        include: { agentSession: true },
      });
      createdChatId = chat.id;
    }

    let sessionId: string;
    if (chat.agentSession) {
      sessionId = chat.agentSession.id;
    } else {
      sessionId = await createHandoffAgentSession(chat.id, ctx.auth.userId);
      createdSessionId = sessionId;
    }

    // Prepare the workspace + upload files BEFORE any destructive DB change.
    // On failure the old transcript/messages and activeLeafId stay intact.
    const healthy = await sandboxHealthCheck().catch(() => false);
    if (healthy) {
      await sandboxCreateWorkspace(sessionId).catch(() => undefined);
    }

    // Cache the files currently present so stale entries can be removed only
    // after the transcript commit succeeds.
    let existingPaths: Set<string> | undefined;
    if (healthy && hadExistingSession) {
      try {
        const current = await sandboxFileManifest(sessionId, {
          maxFiles: Math.max(settings.handoff.maxFiles, manifest.files.length) + 1,
        });
        existingPaths = new Set(current.files.map((file) => file.path));
      } catch {
        existingPaths = undefined;
      }
    }

    await uploadHandoffFilesToWorkspace({
      handoffId: row.id,
      sessionId,
      manifest,
      userKey: ctx.auth.userKey,
      existingPaths,
    });

    // Atomic replacement of the transcript + chat metadata/ownership promotion.
    await prisma.$transaction(async (tx) => {
      const lastId = await replaceTranscriptMessagesInTx(tx, {
        chatId: chat.id,
        transcript,
        userKey: ctx.auth.userKey,
      });
      await tx.chat.update({
        where: { id: chat.id },
        data: {
          nativeStaging: false,
          clientOrigin: null,
          ownerKind: "cloud",
          ownerDeviceId: null,
          detachedAt: null,
          encryptedTitle: encryptString(title, ctx.auth.userKey),
          model: row.model || chat.model,
          agentModeLocked: true,
          activeLeafId: lastId,
          updatedAt: new Date(),
        },
      });
      if (hadExistingSession) {
        await tx.agentToolCall.deleteMany({ where: { sessionId } });
        await tx.agentArtifact.deleteMany({ where: { sessionId } });
      }
    });
    committed = true;

    // The transcript is safely persisted; now clean up stale files/link rows.
    if (existingPaths) {
      const wanted = new Set(manifest.files.map((file) => file.path));
      for (const stale of existingPaths) {
        if (!wanted.has(stale)) {
          await sandboxFileDelete(sessionId, stale).catch(() => undefined);
        }
      }
    }
    if (wasStaging) {
      await prisma.nativeChatLink.deleteMany({ where: { chatId: chat.id } }).catch(() => undefined);
    }

    const baseline = new Date().toISOString();
    const continuationAllowed =
      row.autoContinue &&
      settings.handoff.allowAutomaticContinuation &&
      (request.autoContinue === undefined ? true : request.autoContinue);
    let continuationStarted = false;
    if (continuationAllowed) {
      state.continuation = { state: "pending", attempts: 0, baseline };
      continuationStarted = true;
    }

    const completed = await prisma.nativeHandoff.update({
      where: { id: row.id },
      data: {
        status: "completed",
        chatId: chat.id,
        completedAt: new Date(),
        error: null,
        transferStateJson: JSON.stringify(state),
        snapshotCipher: encryptString(JSON.stringify({ transcript, manifest }), ctx.auth.userKey),
      },
    });
    await removeNativeHandoffDir(row.id);
    await emitHandoffUpdated(completed, ctx.auth.userKey);

    if (continuationStarted) {
      void runHandoffContinuation(completed.id).catch(() => undefined);
    }

    return {
      handoff: toHandoffSummary(completed),
      chatId: chat.id,
      continuationStarted,
      agentSessionId: sessionId,
    };
  } catch (error) {
    if (!committed) {
      if (createdSessionId) {
        await deleteHostWorkspace(createdSessionId).catch(() => undefined);
        await prisma.agentSession
          .delete({ where: { id: createdSessionId } })
          .catch(() => undefined);
      }
      if (createdChatId) {
        await prisma.chat.delete({ where: { id: createdChatId } }).catch(() => undefined);
      }
      await revertCommit(row.id, "ready", error instanceof Error ? error.message : "Commit failed.");
    }
    throw error;
  }
}

async function revertCommit(id: string, status: string, error: string): Promise<void> {
  await prisma.nativeHandoff
    .updateMany({
      where: { id, status: "committing" },
      data: { status, error: error.slice(0, 500) },
    })
    .catch(() => undefined);
}

function buildCommitResponse(row: NativeHandoff, continuationStarted: boolean): HandoffCommitResponse {
  return {
    handoff: toHandoffSummary(row),
    chatId: row.chatId,
    continuationStarted,
    agentSessionId: null,
  };
}

async function commitToDesktop(
  ctx: NativeAuthContext,
  row: NativeHandoff,
  request: HandoffCommitRequest,
): Promise<HandoffCommitResponse> {
  if (!row.chatId) {
    throw new NativeApiError("handoff_state_conflict", "Handoff has no target chat.", 409);
  }
  const chat = await prisma.chat.findFirst({
    where: { id: row.chatId, userId: ctx.auth.userId, nativeStaging: false },
    include: { agentSession: true },
  });
  if (!chat) throw new NativeApiError("chat_not_found", "Chat not found.", 404);
  if (chat.ownerKind === "desktop" && chat.ownerDeviceId !== ctx.device.id) {
    throw new NativeApiError(
      "chat_owned_by_desktop",
      "This chat is owned by another desktop device.",
      409,
    );
  }
  if (chat.agentSession) {
    const session = chat.agentSession;
    if (
      agentSignals.has(session.id) ||
      session.status === "thinking" ||
      session.status === "executing"
    ) {
      throw new NativeApiError(
        "run_active",
        "A cloud run started while the handoff was pending; stop it and retry the commit.",
        409,
        { details: { sessionId: session.id, status: session.status } },
      );
    }
  }

  const claimed = await prisma.nativeHandoff.updateMany({
    where: { id: row.id, status: "ready" },
    data: { status: "committing" },
  });
  if (claimed.count === 0) {
    const fresh = await prisma.nativeHandoff.findUnique({ where: { id: row.id } });
    if (fresh?.status === "completed") return buildCommitResponse(fresh, false);
    throw new NativeApiError("handoff_state_conflict", "Handoff is no longer committable.", 409);
  }

  try {
    const manifest = parseManifestRaw(row.manifestJson);
    const transcript = parseTranscriptJson(
      decryptString(row.transcriptCipher, ctx.auth.userKey),
    );

    // Keep a frozen encrypted snapshot for the web placeholder / re-pull before
    // deleting the workspace files.
    if (transcript) {
      await prisma.nativeHandoff.update({
        where: { id: row.id },
        data: {
          snapshotCipher: encryptString(
            JSON.stringify({ transcript, manifest }),
            ctx.auth.userKey,
          ),
        },
      });
    }

    // Move ownership atomically FIRST. Workspace/artifact cleanup runs only
    // after the ownership transaction succeeds, so a failed commit cannot
    // delete cloud files while the chat still belongs to the cloud.
    const completed = await prisma.$transaction(async (tx) => {
      await tx.chat.update({
        where: { id: chat.id },
        data: {
          ownerKind: "desktop",
          ownerDeviceId: ctx.device.id,
          detachedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      return tx.nativeHandoff.update({
        where: { id: row.id },
        data: { status: "completed", completedAt: new Date(), error: null },
      });
    });

    if (chat.agentSession) {
      const sessionId = chat.agentSession.id;
      for (const file of manifest.files) {
        await sandboxFileDelete(sessionId, file.path).catch(() => undefined);
      }
      // Also remove any output files discovered on the workspace beyond manifest.
      const healthy = await sandboxHealthCheck().catch(() => false);
      if (healthy) {
        try {
          const found = await sandboxFileManifest(sessionId, { maxFiles: 5000 });
          for (const file of found.files) {
            await sandboxFileDelete(sessionId, file.path).catch(() => undefined);
          }
        } catch {
          // Best effort — ownership still moves to the desktop.
        }
      }
      await prisma.agentArtifact.deleteMany({ where: { sessionId } }).catch(() => undefined);
    }

    await removeNativeHandoffDir(row.id);
    await emitHandoffUpdated(completed, ctx.auth.userKey);

    const continuationStarted = false;
    void request;
    return {
      handoff: toHandoffSummary(completed),
      chatId: chat.id,
      continuationStarted,
      agentSessionId: chat.agentSession?.id ?? null,
    };
  } catch (error) {
    await revertCommit(row.id, "ready", error instanceof Error ? error.message : "Commit failed.");
    throw error;
  }
}

export async function commitNativeHandoff(
  ctx: NativeAuthContext,
  handoffId: string,
  request: HandoffCommitRequest,
): Promise<HandoffCommitResponse> {
  await reloadAppSettings();
  const row = await loadOwnedHandoff(ctx, handoffId);
  if (row.status === "completed") {
    return buildCommitResponse(row, false);
  }
  if (row.status === "expired") {
    throw new NativeApiError("handoff_expired", "Handoff transfer expired.", 410);
  }
  if (row.status === "aborted") {
    throw new NativeApiError("handoff_state_conflict", "Handoff was aborted.", 409);
  }
  if (row.status === "committing") {
    throw new NativeApiError("handoff_state_conflict", "Handoff commit is already in progress.", 409);
  }
  if (row.direction === "to_cloud") return commitToCloud(ctx, row, request);
  return commitToDesktop(ctx, row, request);
}

// ── Abort / cleanup ──────────────────────────────────────────────────────────

export async function abortNativeHandoff(
  ctx: NativeAuthContext,
  handoffId: string,
): Promise<HandoffSummary> {
  const row = await loadOwnedHandoff(ctx, handoffId);
  if (row.status === "completed") {
    throw new NativeApiError("handoff_state_conflict", "Handoff already completed.", 409);
  }
  if (row.status === "committing") {
    throw new NativeApiError("handoff_state_conflict", "Handoff commit is in progress.", 409);
  }
  if (row.status === "aborted" || row.status === "expired") {
    return toHandoffSummary(row);
  }
  const updated = await prisma.nativeHandoff.update({
    where: { id: row.id },
    data: { status: "aborted", completedAt: new Date(), error: null },
  });
  await removeNativeHandoffDir(row.id);
  await emitHandoffUpdated(updated, ctx.auth.userKey);
  return toHandoffSummary(updated);
}

export async function cleanupExpiredHandoffs(): Promise<number> {
  const now = new Date();
  const expired = await prisma.nativeHandoff.findMany({
    where: {
      status: { in: [...ACTIVE_HANDOFF_STATUSES] },
      expiresAt: { lte: now },
    },
    select: { id: true },
    take: 500,
  });
  let count = 0;
  for (const row of expired) {
    await prisma.nativeHandoff
      .updateMany({
        where: { id: row.id, status: { in: [...ACTIVE_HANDOFF_STATUSES] } },
        data: { status: "expired", error: "Transfer expired" },
      })
      .catch(() => undefined);
    await removeNativeHandoffDir(row.id);
    count++;
  }
  return count;
}

// ── Auto-continue after to_cloud commit ──────────────────────────────────────

function resolveNativeUserKey(userId: string): Promise<Buffer | null> {
  return (async () => {
    const token = await prisma.nativeToken
      .findFirst({
        where: { userId },
        orderBy: [{ revokedAt: "asc" }, { createdAt: "desc" }],
        select: { wrappedUserKeyCipher: true },
      })
      .catch(() => null);
    if (token) {
      try {
        const base64 = decryptString(token.wrappedUserKeyCipher, getSessionKey());
        return decodeKeyFromBase64(base64, "native wrapped user key");
      } catch {
        // try next source
      }
    }
    const session = await prisma.session
      .findFirst({
        where: { userId, expiresAt: { gt: new Date() } },
        orderBy: { updatedAt: "desc" },
        select: { wrappedUserKey: true },
      })
      .catch(() => null);
    if (session) {
      try {
        const base64 = decryptString(session.wrappedUserKey, getSessionKey());
        return decodeKeyFromBase64(base64, "session wrapped user key");
      } catch {
        return null;
      }
    }
    if (!env.AUTH_REQUIRED) {
      return decodeKeyFromBase64(env.APP_ENCRYPTION_KEY, "APP_ENCRYPTION_KEY");
    }
    return null;
  })();
}

const noopAgentEvent = (): void => undefined;

/**
 * Durably cancel any pending/started auto-continuation for a chat. Called by
 * the stop route so a stop is terminal even when no live AbortController
 * exists yet (pending continuation), and so the sweeper never resumes it.
 */
export async function cancelHandoffContinuationsForChat(chatId: string): Promise<number> {
  const rows = await prisma.nativeHandoff.findMany({
    where: { chatId, direction: "to_cloud", status: "completed" },
    select: { id: true, transferStateJson: true },
  });
  let cancelled = 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    const state = parseTransferState(row.transferStateJson);
    const cont = state.continuation;
    if (!cont || cont.state === "done" || cont.state === "failed" || cont.state === "cancelled") {
      continue;
    }
    state.continuation = {
      ...cont,
      state: "cancelled",
      finishedAt: now,
      cancelledAt: now,
      error: "Stopped by user",
    };
    const updated = await prisma.nativeHandoff
      .updateMany({
        where: { id: row.id, status: "completed" },
        data: { transferStateJson: JSON.stringify(state) },
      })
      .catch(() => null);
    if (updated?.count) cancelled++;
  }
  return cancelled;
}

async function readFreshContinuation(handoffId: string): Promise<ContinuationState | undefined> {
  const fresh = await prisma.nativeHandoff
    .findUnique({ where: { id: handoffId }, select: { transferStateJson: true } })
    .catch(() => null);
  if (!fresh) return undefined;
  return parseTransferState(fresh.transferStateJson).continuation;
}

export async function runHandoffContinuation(handoffId: string): Promise<void> {
  const row = await prisma.nativeHandoff.findUnique({ where: { id: handoffId } });
  if (!row || row.direction !== "to_cloud" || row.status !== "completed" || !row.chatId) return;
  const state = parseTransferState(row.transferStateJson);
  const cont = state.continuation;
  if (!cont || cont.state === "done" || cont.state === "failed" || cont.state === "cancelled") return;
  if (cont.attempts >= MAX_CONTINUATION_ATTEMPTS) {
    state.continuation = {
      ...cont,
      state: "failed",
      finishedAt: new Date().toISOString(),
      error: "Maximum continuation attempts reached",
    };
    await prisma.nativeHandoff
      .update({ where: { id: row.id }, data: { transferStateJson: JSON.stringify(state) } })
      .catch(() => undefined);
    return;
  }

  const userKey = await resolveNativeUserKey(row.userId);
  if (!userKey) return;

  const chat = await prisma.chat.findFirst({
    where: { id: row.chatId, userId: row.userId },
    include: { agentSession: true, user: { select: { username: true } } },
  });
  if (!chat || !chat.agentSession) return;
  if (chat.ownerKind === "desktop") return;
  const session = chat.agentSession;

  // Confirm the previous continuation (if any) did not already persist an
  // assistant reply after the handoff baseline before retrying.
  if (cont.baseline) {
    const baselineDate = new Date(cont.baseline);
    if (!Number.isNaN(baselineDate.getTime())) {
      const existingReply = await prisma.message.findFirst({
        where: {
          chatId: chat.id,
          role: "assistant",
          createdAt: { gt: baselineDate },
        },
        select: { id: true },
      });
      if (existingReply) {
        state.continuation = { ...cont, state: "done", finishedAt: new Date().toISOString() };
        await prisma.nativeHandoff
          .update({ where: { id: row.id }, data: { transferStateJson: JSON.stringify(state) } })
          .catch(() => undefined);
        return;
      }
    }
  }

  const claim = await claimAgentSessionForRun(session.id);
  if (!claim.claimed) {
    // Another run is active; leave pending for the sweeper/retry window.
    return;
  }

  // Re-check after winning the claim: the user may have stopped the pending
  // continuation in the meantime.
  const freshBeforeStart = await readFreshContinuation(row.id);
  if (
    !freshBeforeStart ||
    freshBeforeStart.state === "cancelled" ||
    freshBeforeStart.state === "done" ||
    freshBeforeStart.state === "failed"
  ) {
    await prisma.agentSession
      .updateMany({ where: { id: session.id, status: "thinking" }, data: { status: "idle" } })
      .catch(() => undefined);
    return;
  }

  const attemptId = randomUUID();
  state.continuation = {
    ...freshBeforeStart,
    state: "started",
    attempts: freshBeforeStart.attempts + 1,
    startedAt: new Date().toISOString(),
    attemptId,
  };
  await prisma.nativeHandoff
    .updateMany({
      where: { id: row.id, status: "completed" },
      data: { transferStateJson: JSON.stringify(state) },
    })
    .catch(() => undefined);

  const resumeInstruction = row.resumeInstructionCipher
    ? safeDecrypt(row.resumeInstructionCipher, userKey)
    : null;
  const userMessage =
    resumeInstruction?.trim() ||
    "Continue from the desktop handoff. Use the imported conversation and workspace as context and carry on with the user's task.";

  // Persist the continuation prompt as a visible user turn (never a hidden
  // assistant-only run). On a retry after a failed attempt, reuse the already
  // persisted prompt and build history from before it so it is not duplicated.
  let priorConversation;
  const baselineDate = state.continuation.baseline
    ? new Date(state.continuation.baseline)
    : null;
  let existingContinuationUser: { id: string; parentId: string | null } | null = null;
  if (baselineDate && !Number.isNaN(baselineDate.getTime())) {
    const candidates = await prisma.message.findMany({
      where: { chatId: chat.id, role: "user", createdAt: { gt: baselineDate } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, parentId: true, encryptedContent: true },
    });
    for (const candidate of candidates) {
      try {
        if (decryptString(candidate.encryptedContent, userKey) === userMessage) {
          existingContinuationUser = { id: candidate.id, parentId: candidate.parentId };
          break;
        }
      } catch {
        // ignore undecryptable row
      }
    }
  }
  if (existingContinuationUser) {
    priorConversation = existingContinuationUser.parentId
      ? await getConversationForModelFromLeaf({
          userId: row.userId,
          chatId: chat.id,
          userKey,
          leafId: existingContinuationUser.parentId,
          includeLeaf: true,
          maxMessages: 30,
        })
      : [];
  } else {
    priorConversation = await getConversationForModel({
      userId: row.userId,
      chatId: chat.id,
      userKey,
      maxMessages: 30,
    });
    await appendMessageToChat({
      chatId: chat.id,
      role: "user",
      content: userMessage,
      userKey,
    });
  }

  const existingAc = agentSignals.get(session.id);
  const ac = existingAc ?? new AbortController();
  if (!existingAc) agentSignals.set(session.id, ac);
  const collector = createAgentTurnEventCollector();
  const wrappedSendEvent = (event: import("@/lib/agent/types").AgentSseEvent) => {
    collector.handle(event);
    noopAgentEvent();
  };
  const isAdmin = isAdminUsername(chat.user.username);
  let stopped = false;

  try {
    const completion = await runAgentExecution({
      sessionId: session.id,
      providerSessionId: chat.id,
      userMessage,
      priorConversation,
      model: chat.model,
      sendEvent: wrappedSendEvent,
      signal: ac.signal,
      taskSource: "native",
      viewerIsAdmin: isAdmin,
    });

    const freshAfter = await readFreshContinuation(row.id);
    stopped = ac.signal.aborted || freshAfter?.state === "cancelled";
    if (stopped) {
      state.continuation = {
        ...state.continuation!,
        state: "cancelled",
        finishedAt: new Date().toISOString(),
        cancelledAt: new Date().toISOString(),
        error: "Stopped by user",
      };
    } else {
      collector.flush();
      const toolCalls = collector.getToolCalls();
      const contentSegments = completion.contentSegments ?? collector.getContentSegments();
      const reasoningSegments = completion.reasoningSegments ?? collector.getReasoningSegments();
      await appendMessageToChat({
        chatId: chat.id,
        role: "assistant",
        content: completion.content,
        reasoning: completion.reasoning,
        reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
        contentSegments: contentSegments.length ? contentSegments : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        userKey,
        usagePromptTokens: completion.usagePromptTokens,
        usageCompletionTokens: completion.usageCompletionTokens,
        usageTotalTokens: completion.usageTotalTokens,
        usageCachedTokens: completion.usageCachedTokens,
        energyJoules: completion.energyJoules,
        energyKwh: completion.energyKwh,
        energyDurationSeconds: completion.energyDurationSeconds,
        providerModel: completion.providerModel,
        ttftMs: completion.ttftMs,
        avgTokensPerSecond: completion.avgTokensPerSecond,
      });
      state.continuation = {
        ...state.continuation!,
        state: "done",
        finishedAt: new Date().toISOString(),
        error: undefined,
      };
      await maybeAutoGenerateChatTitle({
        userId: row.userId,
        chatId: chat.id,
        userKey,
        userMessage,
        assistantMessage: completion.content,
        chatModel: chat.model,
        viewerIsAdmin: isAdmin,
        providerSessionId: chat.id,
      }).catch(() => undefined);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Continuation failed.";
    const freshOnError = await readFreshContinuation(row.id).catch(() => undefined);
    const wasStopped =
      ac.signal.aborted ||
      (error as Error)?.name === "AbortError" ||
      freshOnError?.state === "cancelled";
    stopped = wasStopped;
    if (wasStopped) {
      state.continuation = {
        ...state.continuation!,
        state: "cancelled",
        finishedAt: new Date().toISOString(),
        cancelledAt: new Date().toISOString(),
        error: "Stopped by user",
      };
    } else if (freshOnError?.state === "cancelled") {
      state.continuation = freshOnError;
    } else {
      state.continuation = {
        ...state.continuation!,
        state:
          state.continuation!.attempts >= MAX_CONTINUATION_ATTEMPTS ? "failed" : "pending",
        error: message.slice(0, 500),
      };
    }
    await prisma.agentSession
      .updateMany({
        where: { id: session.id, status: { in: ["thinking", "executing"] } },
        data: {
          status: wasStopped ? "idle" : "error",
          errorMessage: wasStopped ? "Stopped by user" : message.slice(0, 500),
        },
      })
      .catch(() => undefined);
  } finally {
    if (agentSignals.get(session.id) === ac) agentSignals.delete(session.id);
    clearGracefulStop(session.id);
    endLiveRun(session.id);
    // A stop route may have durably marked the continuation cancelled while
    // this worker was running; never overwrite that terminal state.
    const latestCont = await readFreshContinuation(row.id).catch(() => undefined);
    const localAttemptId = state.continuation?.attemptId;
    const supersededByNewAttempt =
      latestCont?.state === "started" &&
      Boolean(latestCont.attemptId) &&
      latestCont.attemptId !== localAttemptId;
    if (latestCont?.state !== "cancelled" && !supersededByNewAttempt) {
      await prisma.nativeHandoff
        .update({ where: { id: row.id }, data: { transferStateJson: JSON.stringify(state) } })
        .catch(() => undefined);
    }
    void stopped;
  }
}

/** Startup/periodic sweeper: retry pending continuation runs left by a crash. */
export async function resumePendingHandoffContinuations(): Promise<number> {
  const rows = await prisma.nativeHandoff.findMany({
    where: {
      direction: "to_cloud",
      status: "completed",
      autoContinue: true,
      chatId: { not: null },
    },
    select: { id: true, transferStateJson: true, completedAt: true, createdAt: true },
    orderBy: { completedAt: "desc" },
    take: 100,
  });
  let scheduled = 0;
  const now = Date.now();
  for (const row of rows) {
    const state = parseTransferState(row.transferStateJson);
    const cont = state.continuation;
    if (!cont || (cont.state !== "pending" && cont.state !== "started")) continue;

    // Expire stale pending/started continuations (the handoff transfer itself
    // is long completed; a continuation left behind by a crash must not retry
    // forever).
    const referenceMs = cont.baseline
      ? new Date(cont.baseline).getTime()
      : (row.completedAt ?? row.createdAt).getTime();
    if (Number.isFinite(referenceMs) && now - referenceMs > CONTINUATION_MAX_AGE_MS) {
      state.continuation = {
        ...cont,
        state: "failed",
        finishedAt: new Date().toISOString(),
        error: "Continuation expired",
      };
      await prisma.nativeHandoff
        .update({ where: { id: row.id }, data: { transferStateJson: JSON.stringify(state) } })
        .catch(() => undefined);
      continue;
    }
    if (cont.attempts >= MAX_CONTINUATION_ATTEMPTS) {
      state.continuation = {
        ...cont,
        state: "failed",
        finishedAt: new Date().toISOString(),
        error: "Maximum continuation attempts reached",
      };
      await prisma.nativeHandoff
        .update({ where: { id: row.id }, data: { transferStateJson: JSON.stringify(state) } })
        .catch(() => undefined);
      continue;
    }
    // Avoid racing a run that is literally just starting.
    const startedMs = cont.startedAt ? new Date(cont.startedAt).getTime() : 0;
    if (cont.state === "started" && now - startedMs < CONTINUATION_STARTED_LEASE_MS) continue;
    void runHandoffContinuation(row.id).catch(() => undefined);
    scheduled++;
  }
  return scheduled;
}

/** Parse a Range header into the sandbox streaming helper's range shape. */
export function parseHandoffRange(
  header: string | null,
): { start?: number; end?: number } | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  return {
    ...(match[1] ? { start: Number.parseInt(match[1], 10) } : {}),
    ...(match[2] ? { end: Number.parseInt(match[2], 10) } : {}),
  };
}
