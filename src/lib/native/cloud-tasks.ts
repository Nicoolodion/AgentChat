/**
 * Native cloud tasks: headless server runs spawned from desktop Mixed chats.
 *
 * Built on the existing task pipeline (createTask/runTask with source
 * "native"); this module owns the NativeCloudTask link row, quota/lifecycle
 * rules, durable completion events, and result/artifact queries.
 */
import {
  NativeApiError,
  type CloudTaskArtifact,
  type CloudTaskCreateRequest,
  type CloudTaskResultResponse,
  type CloudTaskStatus,
  type CloudTaskSummary,
} from "@native-protocol";
import { AttachmentError, getAttachmentMetaForUser } from "@/lib/attachments";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { decryptString, encryptString } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import {
  isModelAllowedForViewer,
  normalizeDefaultModel,
} from "@/lib/providers";
import { createTask, enqueueTask } from "@/lib/tasks";
import {
  agentSignals,
  requestGracefulStop,
} from "@/lib/agent/runner-store";
import { safeDownloadFilename } from "./paths";

import type { NativeAuthContext } from "./device-auth";
import { createNativeEvent } from "./events";

type NativeCloudTaskRow = {
  id: string;
  userId: string;
  deviceId: string;
  parentLocalChatId: string;
  cloudChatId: string | null;
  mobileTaskId: string | null;
  encryptedTitle: string | null;
  wakeOnComplete: boolean;
  status: string;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  errorMessage: string | null;
  wakeDeliveredAt: Date | null;
};

const ACTIVE_TASK_STATUSES = ["queued", "running"];
const TERMINAL_TASK_STATUSES = ["done", "error", "suppressed", "cancelled"];

function decryptedTitle(row: Pick<NativeCloudTaskRow, "encryptedTitle">, userKey: Buffer): string | null {
  if (!row.encryptedTitle) return null;
  try {
    return decryptString(row.encryptedTitle, userKey);
  } catch {
    return null;
  }
}

export function toCloudTaskSummary(row: NativeCloudTaskRow, userKey: Buffer): CloudTaskSummary {
  return {
    id: row.id,
    title: decryptedTitle(row, userKey),
    status: row.status as CloudTaskStatus,
    parentLocalChatId: row.parentLocalChatId,
    cloudChatId: row.cloudChatId,
    agentSessionId: null,
    wakeOnComplete: row.wakeOnComplete,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    errorMessage: row.errorMessage,
  };
}

function mapAttachmentError(error: unknown): NativeApiError {
  if (error instanceof NativeApiError) return error;
  if (error instanceof AttachmentError) {
    const status = error.statusCode ?? 400;
    if (status === 404) return new NativeApiError("not_found", error.message, 404);
    if (status === 413) return new NativeApiError("payload_too_large", error.message, 413);
    if (status === 410) return new NativeApiError("not_found", error.message, 410);
    return new NativeApiError("invalid_request", error.message, status);
  }
  return new NativeApiError("invalid_request", "Invalid attachment.", 400);
}

/** POST /cloud/tasks — validate quotas, create the headless run, enqueue it. */
export async function createNativeCloudTask(input: {
  ctx: NativeAuthContext;
  request: CloudTaskCreateRequest;
  /** Test hook: skip background enqueue. */
  enqueue?: boolean;
}): Promise<CloudTaskSummary> {
  await reloadAppSettings();
  const settings = getNativeSettings();
  if (!settings.cloudTasks.enabled) {
    throw new NativeApiError("task_disabled", "Cloud tasks are disabled.", 403);
  }

  const prompt = input.request.prompt?.trim() ?? "";
  if (!prompt) {
    throw new NativeApiError("invalid_request", "A prompt is required.", 400);
  }
  if (prompt.length > 100_000) {
    throw new NativeApiError("payload_too_large", "Prompt is too long (max 100000 characters).", 413);
  }
  const parentLocalChatId = input.request.parentLocalChatId?.trim();
  if (!parentLocalChatId || parentLocalChatId.length > 200) {
    throw new NativeApiError("invalid_request", "parentLocalChatId is required.", 400);
  }

  const attachmentIds = Array.from(new Set(input.request.attachmentIds ?? []));
  if (attachmentIds.length > settings.cloudTasks.maxAttachments) {
    throw new NativeApiError(
      "payload_too_large",
      `Too many attachments (max ${settings.cloudTasks.maxAttachments}).`,
      413,
      { details: { maxAttachments: settings.cloudTasks.maxAttachments } },
    );
  }
  let totalAttachmentBytes = 0;
  for (const attachmentId of attachmentIds) {
    try {
      const { meta } = await getAttachmentMetaForUser({
        userId: input.ctx.auth.userId,
        userKey: input.ctx.auth.userKey,
        attachmentId,
      });
      totalAttachmentBytes += meta.size;
    } catch (error) {
      throw mapAttachmentError(error);
    }
  }
  if (totalAttachmentBytes > settings.cloudTasks.maxAttachmentBytes) {
    throw new NativeApiError(
      "payload_too_large",
      `Attachments exceed the ${settings.cloudTasks.maxAttachmentBytes}-byte task cap.`,
      413,
      { details: { maxAttachmentBytes: settings.cloudTasks.maxAttachmentBytes } },
    );
  }

  let modelOverride: string | undefined;
  if (input.request.model?.trim()) {
    if (!settings.cloudTasks.allowModelOverride) {
      throw new NativeApiError(
        "model_not_allowed",
        "Model overrides are disabled for cloud tasks.",
        403,
      );
    }
    const normalized = normalizeDefaultModel(input.request.model.trim());
    if (!isModelAllowedForViewer(normalized, input.ctx.isAdmin)) {
      throw new NativeApiError(
        "model_not_allowed",
        `Model "${normalized}" is not available to your account.`,
        403,
      );
    }
    modelOverride = normalized;
  }

  const activeCount = await prisma.nativeCloudTask.count({
    where: { userId: input.ctx.auth.userId, status: { in: ACTIVE_TASK_STATUSES } },
  });
  if (activeCount >= settings.cloudTasks.maxConcurrentPerUser) {
    throw new NativeApiError(
      "task_limit_reached",
      `Cloud task limit reached (${settings.cloudTasks.maxConcurrentPerUser} active). Wait for one to finish or cancel it.`,
      429,
      {
        details: { maxConcurrentPerUser: settings.cloudTasks.maxConcurrentPerUser, activeCount },
        retryAfterSeconds: 30,
      },
    );
  }

  const title = (input.request.title?.trim() || prompt).slice(0, 120);
  const created = await createTask({
    userId: input.ctx.auth.userId,
    userKey: input.ctx.auth.userKey,
    username: input.ctx.auth.username,
    prompt,
    model: modelOverride,
    source: "native",
    attachmentIds,
    title,
    clientOrigin: "native_task",
  });

  try {
    await prisma.chat
      .update({ where: { id: created.chatId }, data: { agentModeLocked: true } })
      .catch(() => undefined);
    const row = await prisma.nativeCloudTask.create({
      data: {
        userId: input.ctx.auth.userId,
        deviceId: input.ctx.device.id,
        parentLocalChatId,
        cloudChatId: created.chatId,
        mobileTaskId: created.taskId,
        encryptedTitle: encryptString(title, input.ctx.auth.userKey),
        wakeOnComplete: input.request.wakeOnComplete === true,
        status: "queued",
      },
    });
    if (input.enqueue !== false) enqueueTask(created.taskId);
    return toCloudTaskSummary(row, input.ctx.auth.userKey);
  } catch (error) {
    // Do not strand a queued MobileTask without a link row.
    await prisma.mobileTask
      .update({
        where: { id: created.taskId },
        data: { status: "error", errorMessage: "Could not create cloud task link", completedAt: new Date() },
      })
      .catch(() => undefined);
    await prisma.agentSession
      .updateMany({ where: { id: created.agentSessionId, status: "idle" }, data: { status: "error" } })
      .catch(() => undefined);
    throw error;
  }
}

export async function listNativeCloudTasks(input: {
  ctx: NativeAuthContext;
  parentLocalChatId?: string | null;
}): Promise<CloudTaskSummary[]> {
  const rows = await prisma.nativeCloudTask.findMany({
    where: {
      userId: input.ctx.auth.userId,
      deviceId: input.ctx.device.id,
      ...(input.parentLocalChatId ? { parentLocalChatId: input.parentLocalChatId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map((row) => toCloudTaskSummary(row, input.ctx.auth.userKey));
}

export async function findOwnedNativeCloudTask(input: {
  ctx: NativeAuthContext;
  taskId: string;
}): Promise<NativeCloudTaskRow> {
  const row = await prisma.nativeCloudTask.findFirst({
    where: { id: input.taskId, userId: input.ctx.auth.userId, deviceId: input.ctx.device.id },
  });
  if (!row) throw new NativeApiError("task_not_found", "Cloud task not found.", 404);
  return row;
}

export async function getNativeCloudTask(input: {
  ctx: NativeAuthContext;
  taskId: string;
}): Promise<CloudTaskSummary> {
  const row = await findOwnedNativeCloudTask(input);
  const mobile = row.mobileTaskId
    ? await prisma.mobileTask.findUnique({
        where: { id: row.mobileTaskId },
        select: { agentSessionId: true },
      })
    : null;
  return { ...toCloudTaskSummary(row, input.ctx.auth.userKey), agentSessionId: mobile?.agentSessionId ?? null };
}

async function loadTaskArtifacts(
  cloudChatId: string | null,
  taskId: string,
): Promise<{ artifacts: CloudTaskArtifact[]; agentSessionId: string | null }> {
  if (!cloudChatId) return { artifacts: [], agentSessionId: null };
  const session = await prisma.agentSession.findUnique({
    where: { chatId: cloudChatId },
    include: { artifacts: { orderBy: { createdAt: "asc" } } },
  });
  if (!session) return { artifacts: [], agentSessionId: null };
  return {
    agentSessionId: session.id,
    artifacts: session.artifacts.map((artifact) => ({
      name: artifact.fileName,
      size: artifact.size,
      mimeType: artifact.mimeType,
      downloadUrl: `/api/native/v1/cloud/tasks/${taskId}/artifacts/${encodeURIComponent(artifact.fileName)}`,
    })),
  };
}

/** GET /cloud/tasks/:id/result — final content, usage, and artifact links. */
export async function getNativeCloudTaskResult(input: {
  ctx: NativeAuthContext;
  taskId: string;
}): Promise<CloudTaskResultResponse> {
  const row = await findOwnedNativeCloudTask(input);
  const status = row.status as CloudTaskStatus;
  const { artifacts } = await loadTaskArtifacts(row.cloudChatId, row.id);

  let content: string | undefined;
  let reasoning: string | undefined;
  let usage: CloudTaskResultResponse["usage"];
  if (row.cloudChatId) {
    const message = await prisma.message.findFirst({
      where: { chatId: row.cloudChatId, role: "assistant" },
      orderBy: { createdAt: "desc" },
    });
    if (message) {
      try {
        content = decryptString(message.encryptedContent, input.ctx.auth.userKey);
      } catch {
        content = undefined;
      }
      if (message.encryptedReasoning) {
        try {
          reasoning = decryptString(message.encryptedReasoning, input.ctx.auth.userKey);
        } catch {
          reasoning = undefined;
        }
      }
      usage = {
        ...(message.usagePromptTokens !== null ? { promptTokens: message.usagePromptTokens } : {}),
        ...(message.usageCompletionTokens !== null
          ? { completionTokens: message.usageCompletionTokens }
          : {}),
        ...(message.usageTotalTokens !== null ? { totalTokens: message.usageTotalTokens } : {}),
        ...(message.usageCachedTokens !== null ? { cachedTokens: message.usageCachedTokens } : {}),
      };
    }
  }

  return {
    taskId: row.id,
    status,
    parentLocalChatId: row.parentLocalChatId,
    cloudChatId: row.cloudChatId,
    ...(content !== undefined ? { content } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(usage && Object.keys(usage).length ? { usage } : {}),
    artifacts: status === "done" || status === "error" ? artifacts : [],
    errorMessage: row.errorMessage,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

type MobileTaskWithNativeLink = {
  id: string;
  agentSessionId: string | null;
  chatId: string | null;
  status: string;
};

/**
 * Mark the linked NativeCloudTask running (called by runTask after the
 * MobileTask transitions queued → running).
 */
export async function startNativeCloudTask(mobileTaskId: string): Promise<void> {
  await prisma.nativeCloudTask
    .updateMany({
      where: { mobileTaskId, status: "queued" },
      data: { status: "running", startedAt: new Date() },
    })
    .catch(() => undefined);
}

async function emitTaskEvent(input: {
  row: NativeCloudTaskRow;
  userKey: Buffer;
  type: "cloud_task.completed" | "cloud_task.failed" | "cloud_task.cancelled";
  content?: string;
  artifactCount?: number;
  errorMessage?: string;
}): Promise<void> {
  const summary = toCloudTaskSummary(input.row, input.userKey);
  if (input.type === "cloud_task.completed") {
    await createNativeEvent({
      userId: input.row.userId,
      deviceId: input.row.deviceId,
      type: "cloud_task.completed",
      payload: {
        task: summary,
        parentLocalChatId: input.row.parentLocalChatId,
        resultSummary: (input.content ?? "").slice(0, 500),
        artifactCount: input.artifactCount ?? 0,
        cloudChatId: input.row.cloudChatId,
      },
      userKey: input.userKey,
    });
  } else if (input.type === "cloud_task.failed") {
    await createNativeEvent({
      userId: input.row.userId,
      deviceId: input.row.deviceId,
      type: "cloud_task.failed",
      payload: {
        task: { ...summary, status: "error", errorMessage: input.errorMessage ?? summary.errorMessage },
        parentLocalChatId: input.row.parentLocalChatId,
        errorMessage: input.errorMessage ?? "Cloud task failed.",
        cloudChatId: input.row.cloudChatId,
      },
      userKey: input.userKey,
    });
  } else {
    await createNativeEvent({
      userId: input.row.userId,
      deviceId: input.row.deviceId,
      type: "cloud_task.cancelled",
      payload: {
        taskId: input.row.id,
        parentLocalChatId: input.row.parentLocalChatId,
        cloudChatId: input.row.cloudChatId,
      },
      userKey: input.userKey,
    });
  }
  await prisma.nativeCloudTask
    .update({ where: { id: input.row.id }, data: { wakeDeliveredAt: new Date() } })
    .catch(() => undefined);
}

/** Called by runTask after a native task's final assistant message is stored. */
export async function completeNativeCloudTask(input: {
  mobileTaskId: string;
  userKey: Buffer;
  content: string;
  agentSessionId?: string | null;
}): Promise<void> {
  const row = await prisma.nativeCloudTask.findUnique({
    where: { mobileTaskId: input.mobileTaskId },
  });
  if (!row) return;
  const updated = await prisma.nativeCloudTask.updateMany({
    where: { id: row.id, status: { in: ACTIVE_TASK_STATUSES }, wakeDeliveredAt: null },
    data: { status: "done", completedAt: new Date(), errorMessage: null, startedAt: row.startedAt ?? new Date() },
  });
  if (updated.count === 0) return;

  let artifactCount = 0;
  if (input.agentSessionId) {
    artifactCount = await prisma.agentArtifact
      .count({ where: { sessionId: input.agentSessionId } })
      .catch(() => 0);
  }
  const fresh = { ...row, status: "done", completedAt: new Date(), errorMessage: null };
  await emitTaskEvent({
    row: fresh,
    userKey: input.userKey,
    type: "cloud_task.completed",
    content: input.content,
    artifactCount,
  }).catch(() => undefined);
}

/** Called by runTask when a native run ends with an error. */
export async function failNativeCloudTask(input: {
  mobileTaskId: string;
  userKey: Buffer;
  errorMessage: string;
}): Promise<void> {
  const row = await prisma.nativeCloudTask.findUnique({
    where: { mobileTaskId: input.mobileTaskId },
  });
  if (!row) return;
  const updated = await prisma.nativeCloudTask.updateMany({
    where: { id: row.id, status: { in: ACTIVE_TASK_STATUSES }, wakeDeliveredAt: null },
    data: { status: "error", completedAt: new Date(), errorMessage: input.errorMessage.slice(0, 1000) },
  });
  if (updated.count === 0) return;
  await emitTaskEvent({
    row: { ...row, status: "error", completedAt: new Date(), errorMessage: input.errorMessage.slice(0, 1000) },
    userKey: input.userKey,
    type: "cloud_task.failed",
    errorMessage: input.errorMessage.slice(0, 1000),
  }).catch(() => undefined);
}

/** Mark a native task cancelled (idempotent; emits one cancelled event). */
export async function stopNativeCloudTask(input: {
  mobileTaskId: string;
  userKey: Buffer;
  reason?: string;
}): Promise<boolean> {
  const row = await prisma.nativeCloudTask.findUnique({
    where: { mobileTaskId: input.mobileTaskId },
  });
  if (!row) return false;
  const updated = await prisma.nativeCloudTask.updateMany({
    where: { id: row.id, status: { in: ACTIVE_TASK_STATUSES }, wakeDeliveredAt: null },
    data: { status: "cancelled", completedAt: new Date(), errorMessage: null },
  });
  if (updated.count === 0) return false;
  await emitTaskEvent({
    row: { ...row, status: "cancelled", completedAt: new Date(), errorMessage: null },
    userKey: input.userKey,
    type: "cloud_task.cancelled",
  }).catch(() => undefined);
  return true;
}

/** POST /cloud/tasks/:id/cancel — stop queued/running task, idempotent. */
export async function cancelNativeCloudTask(input: {
  ctx: NativeAuthContext;
  taskId: string;
}): Promise<CloudTaskSummary> {
  const row = await findOwnedNativeCloudTask(input);
  if (TERMINAL_TASK_STATUSES.includes(row.status)) {
    return toCloudTaskSummary(row, input.ctx.auth.userKey);
  }

  // Stop the linked MobileTask: queued -> suppressed (so runTask never starts
  // it); running -> abort the active signal (runTask marks it suppressed).
  if (row.mobileTaskId) {
    const mobile: MobileTaskWithNativeLink | null = await prisma.mobileTask
      .findUnique({
        where: { id: row.mobileTaskId },
        select: { id: true, agentSessionId: true, chatId: true, status: true },
      })
      .catch(() => null);
    if (mobile) {
      if (mobile.status === "queued") {
        await prisma.mobileTask
          .updateMany({
            where: { id: mobile.id, status: "queued" },
            data: { status: "suppressed", completedAt: new Date() },
          })
          .catch(() => undefined);
      } else if (mobile.status === "running" && mobile.agentSessionId) {
        const sessionId = mobile.agentSessionId;
        const ac = agentSignals.get(sessionId);
        if (ac) {
          ac.abort();
        } else {
          requestGracefulStop(sessionId);
        }
        await prisma.agentToolCall
          .updateMany({
            where: { sessionId, status: "running" },
            data: { status: "error", error: "Cancelled (cloud task cancelled)" },
          })
          .catch(() => undefined);
      }
      await stopNativeCloudTask({
        mobileTaskId: mobile.id,
        userKey: input.ctx.auth.userKey,
        reason: "cancelled",
      }).catch(() => undefined);
    }
  }

  const fresh = await prisma.nativeCloudTask.findUnique({ where: { id: row.id } });
  return toCloudTaskSummary(fresh ?? row, input.ctx.auth.userKey);
}

/** Resolve an owned artifact for download by fileName (or storagePath). */
export async function findNativeTaskArtifact(input: {
  ctx: NativeAuthContext;
  taskId: string;
  name: string;
}): Promise<{
  sessionId: string;
  storagePath: string;
  fileName: string;
  mimeType: string;
}> {
  const row = await findOwnedNativeCloudTask({ ctx: input.ctx, taskId: input.taskId });
  if (!row.cloudChatId) {
    throw new NativeApiError("not_found", "Artifact not found.", 404);
  }
  const session = await prisma.agentSession.findUnique({
    where: { chatId: row.cloudChatId },
    include: { artifacts: true },
  });
  if (!session) throw new NativeApiError("not_found", "Artifact not found.", 404);
  const wanted = input.name.replace(/^\/+/, "");
  const artifact =
    session.artifacts.find((a) => a.storagePath === wanted) ??
    session.artifacts.find((a) => a.fileName === wanted) ??
    session.artifacts.find((a) => a.storagePath.endsWith(`/${wanted}`));
  if (!artifact) throw new NativeApiError("not_found", "Artifact not found.", 404);
  return {
    sessionId: session.id,
    storagePath: artifact.storagePath,
    fileName: safeDownloadFilename(artifact.fileName),
    mimeType: artifact.mimeType,
  };
}

/** Maintenance: drop terminal NativeCloudTask rows after 30 days. */
export async function cleanupExpiredNativeTasks(): Promise<number> {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const result = await prisma.nativeCloudTask.deleteMany({
    where: { status: { in: TERMINAL_TASK_STATUSES }, completedAt: { lt: cutoff } },
  });
  return result.count;
}
