/** Mappers + helpers shared by the native cloud-mode parity routes. */
import {
  NativeApiError,
  type NativeAgentSessionInfo,
  type NativeAgentSseEvent,
  type NativeArtifactInfo,
  type NativeChatDetail,
  type NativeChatSummary,
  type TranscriptMessage,
  type TranscriptToolCall,
} from "@native-protocol";
import { decodeUserAttachmentsPayload, type ChatDetail, type ChatListItem, type ChatMessage, type ChatToolCall } from "@/lib/chat-types";
import { getAppSettings } from "@/lib/app-settings";
import {
  isModelAllowedForViewer,
  normalizeDefaultModel,
  resolveDefaultModelForViewer,
} from "@/lib/providers";

export function toNativeChatSummary(item: ChatListItem): NativeChatSummary {
  return {
    id: item.id,
    title: item.title,
    model: item.model,
    webSearchEnabled: item.webSearchEnabled,
    agentModeLocked: item.agentModeLocked,
    customAgentId: item.customAgentId,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastMessagePreview: item.lastMessagePreview,
    ownership: {
      ownerKind: item.ownerKind === "desktop" ? "desktop" : "cloud",
      ownerDeviceId: item.ownerDeviceId ?? null,
      detachedAt: item.detachedAt ?? null,
    },
    clientOrigin: item.clientOrigin ?? null,
  };
}

function mapToolCall(call: ChatToolCall): TranscriptToolCall {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    status: call.status,
    ...(call.arguments ? { arguments: call.arguments } : {}),
    ...(call.output !== undefined ? { output: call.output } : {}),
    ...(call.error !== undefined ? { error: call.error } : {}),
    ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
    execution: "cloud" as const,
  };
}

export function toNativeTranscriptMessage(message: ChatMessage): TranscriptMessage {
  const usagePresent =
    message.usagePromptTokens !== undefined ||
    message.usageCompletionTokens !== undefined ||
    message.usageTotalTokens !== undefined ||
    message.usageCachedTokens !== undefined ||
    message.energyJoules !== undefined ||
    message.energyKwh !== undefined ||
    message.energyDurationSeconds !== undefined;
  const attachments = message.toolPayload
    ? decodeUserAttachmentsPayload(message.toolPayload)
    : [];
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    ...(message.reasoning ? { reasoning: message.reasoning } : {}),
    ...(message.reasoningSegments ? { reasoningSegments: message.reasoningSegments } : {}),
    ...(message.contentSegments ? { contentSegments: message.contentSegments } : {}),
    ...(message.toolPayload !== undefined ? { toolPayload: message.toolPayload } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map(mapToolCall) } : {}),
    ...(usagePresent
      ? {
          usage: {
            ...(message.usagePromptTokens !== undefined
              ? { promptTokens: message.usagePromptTokens }
              : {}),
            ...(message.usageCompletionTokens !== undefined
              ? { completionTokens: message.usageCompletionTokens }
              : {}),
            ...(message.usageTotalTokens !== undefined
              ? { totalTokens: message.usageTotalTokens }
              : {}),
            ...(message.usageCachedTokens !== undefined
              ? { cachedTokens: message.usageCachedTokens }
              : {}),
            ...(message.energyJoules !== undefined ? { energyJoules: message.energyJoules } : {}),
            ...(message.energyKwh !== undefined ? { energyKwh: message.energyKwh } : {}),
            ...(message.energyDurationSeconds !== undefined
              ? { energyDurationSeconds: message.energyDurationSeconds }
              : {}),
          },
        }
      : {}),
    ...(message.providerModel ? { providerModel: message.providerModel } : {}),
    ...(message.ttftMs !== undefined ? { ttftMs: message.ttftMs } : {}),
    ...(message.avgTokensPerSecond !== undefined
      ? { avgTokensPerSecond: message.avgTokensPerSecond }
      : {}),
    createdAt: message.createdAt ?? new Date().toISOString(),
  };
}

export function toNativeChatDetail(detail: ChatDetail): NativeChatDetail {
  return {
    id: detail.id,
    title: detail.title,
    model: detail.model,
    webSearchEnabled: detail.webSearchEnabled,
    agentModeLocked: detail.agentModeLocked,
    customAgentId: detail.customAgentId,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    messages: detail.messages.map(toNativeTranscriptMessage),
    agentSession: detail.agentSession,
    ownership: {
      ownerKind: detail.ownerKind === "desktop" ? "desktop" : "cloud",
      ownerDeviceId: detail.ownerDeviceId ?? null,
      detachedAt: detail.detachedAt ?? null,
    },
    clientOrigin: detail.clientOrigin ?? null,
  };
}

type SessionLike = {
  id: string;
  chatId?: string;
  status: string;
  workspacePath?: unknown;
  planSnapshot?: string | null;
  lastStep?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  errorMessage?: string | null;
};

export function toNativeSessionInfo(session: SessionLike, chatId?: string): NativeAgentSessionInfo {
  return {
    id: session.id,
    chatId: session.chatId ?? chatId ?? "",
    status: session.status,
    // Never leak the host workspace path; the desktop uses the session id.
    workspacePath: "",
    planSnapshot: session.planSnapshot ?? null,
    lastStep: session.lastStep ?? null,
    createdAt: (session.createdAt ?? new Date()).toISOString(),
    updatedAt: (session.updatedAt ?? new Date()).toISOString(),
    errorMessage: session.errorMessage ?? null,
  };
}

type ArtifactLike = {
  id: string;
  sessionId: string;
  fileName: string;
  mimeType: string;
  size: number;
  kind: string;
  storagePath: string;
  description?: string | null;
  createdAt?: Date | string;
};

export function toNativeArtifact(artifact: ArtifactLike): NativeArtifactInfo {
  return {
    id: artifact.id,
    sessionId: artifact.sessionId,
    fileName: artifact.fileName,
    mimeType: artifact.mimeType,
    size: artifact.size,
    kind: artifact.kind,
    storagePath: artifact.storagePath,
    ...(artifact.description ? { description: artifact.description } : {}),
    createdAt:
      artifact.createdAt instanceof Date
        ? artifact.createdAt.toISOString()
        : (artifact.createdAt ?? new Date().toISOString()),
  };
}

/**
 * Normalize an orchestrator SSE event to the shared native protocol union.
 * Event names are identical; only `done`/`artifact` payloads need projecting.
 */
function toNativeTranscriptMessageSafe(value: unknown): TranscriptMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as ChatMessage & { createdAt?: string };
  if (typeof raw.role !== "string" || typeof raw.content !== "string") return undefined;
  return toNativeTranscriptMessage({
    ...raw,
    createdAt: raw.createdAt ?? new Date().toISOString(),
  });
}

export function normalizeNativeAgentEvent(
  event: string,
  data: unknown,
  fallbackChatId?: string,
): NativeAgentSseEvent {
  if (event === "done") {
    const d = (data ?? {}) as {
      session?: SessionLike | null;
      artifacts?: ArtifactLike[];
      meta?: { totalToolCalls: number; totalDurationMs: number };
      assistantMessage?: unknown;
      userMessage?: unknown;
      usage?: unknown;
      finishReason?: string;
      zdrFallback?: boolean;
    };
    const assistantMessage = toNativeTranscriptMessageSafe(d.assistantMessage);
    const userMessage = toNativeTranscriptMessageSafe(d.userMessage);
    return {
      type: "done",
      data: {
        session: d.session ? toNativeSessionInfo(d.session, fallbackChatId) : null,
        artifacts: (d.artifacts ?? []).map(toNativeArtifact),
        ...(d.meta ? { meta: d.meta } : {}),
        ...(assistantMessage ? { assistantMessage } : {}),
        ...(userMessage ? { userMessage } : {}),
        ...(d.usage !== undefined ? { usage: d.usage as import("@native-protocol").NativeUsage } : {}),
        ...(d.finishReason !== undefined ? { finishReason: d.finishReason } : {}),
        ...(d.zdrFallback !== undefined ? { zdrFallback: d.zdrFallback } : {}),
      },
    };
  }
  if (event === "session") {
    const d = (data ?? {}) as { session?: SessionLike | null };
    if (d.session) {
      return {
        type: "session",
        data: { session: toNativeSessionInfo(d.session, fallbackChatId) },
      };
    }
  }
  if (event === "artifact") {
    const d = (data ?? {}) as { artifact?: ArtifactLike };
    if (d.artifact) {
      return {
        type: "artifact",
        data: { artifact: toNativeArtifact(d.artifact) },
      };
    }
  }
  if (event === "error") {
    const d = (data ?? {}) as { message?: string; code?: string };
    return {
      type: "error",
      data: { message: d.message ?? "Agent error", ...(d.code ? { code: d.code } : {}) },
    };
  }
  if (event === "title") {
    const d = (data ?? {}) as { title?: unknown };
    return {
      type: "title",
      data: { title: typeof d.title === "string" ? d.title : "" },
    };
  }
  return { type: event, data } as NativeAgentSseEvent;
}

/** Validate + normalize a model id for a native chat, with adminOnly fallback. */
export async function resolveNativeChatModel(
  requested: string | undefined,
  isAdmin: boolean,
): Promise<string> {
  const configuredDefault = normalizeDefaultModel(getAppSettings().models.default);
  const candidate = requested ? normalizeDefaultModel(requested) : configuredDefault;
  if (isModelAllowedForViewer(candidate, isAdmin)) return candidate;
  if (requested) {
    throw new NativeApiError(
      "model_not_allowed",
      "This model is not available to your account.",
      403,
    );
  }
  const fallback = await resolveDefaultModelForViewer(isAdmin);
  if (!fallback) {
    throw new NativeApiError(
      "model_not_allowed",
      "No model is available for your account.",
      403,
    );
  }
  return fallback;
}
