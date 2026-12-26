/** Cloud-mode chat parity DTOs + normalized agent SSE events. */

import type { ReasoningEffort } from "./constants";
import type { TranscriptMessage, TranscriptToolCall } from "./transcript";
import type { NativeUsage } from "./usage";
import type { NativeAttachmentRef } from "./cloud";

export type NativeChatOwnership = {
  ownerKind: "cloud" | "desktop";
  ownerDeviceId?: string | null;
  detachedAt?: string | null;
};

export type NativeChatSummary = {
  id: string;
  title: string;
  model: string;
  webSearchEnabled: boolean;
  agentModeLocked: boolean | null;
  customAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  lastMessagePreview: string;
  ownership: NativeChatOwnership;
  /** Set for hidden cloud-task child chats surfaced in the tasks list. */
  clientOrigin?: string | null;
};

export type NativeChatDetail = {
  id: string;
  title: string;
  model: string;
  webSearchEnabled: boolean;
  agentModeLocked: boolean | null;
  customAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  messages: TranscriptMessage[];
  agentSession: { id: string; status: string } | null;
  ownership: NativeChatOwnership;
  clientOrigin?: string | null;
};

export type NativeChatListResponse = {
  chats: NativeChatSummary[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type NativeCreateChatRequest = {
  title?: string;
  model?: string;
  webSearchEnabled?: boolean;
  customAgentId?: string | null;
};

export type NativeUpdateChatRequest = {
  title?: string;
  model?: string;
  webSearchEnabled?: boolean;
  customAgentId?: string | null;
};

export type NativeSendMessageRequest = {
  content: string;
  attachments?: string[];
  agentEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
};

export type NativeAgentExecuteRequest = {
  message: string;
  attachments?: string[];
  reasoningEffort?: ReasoningEffort;
};

export type NativeAgentSessionInfo = {
  id: string;
  chatId: string;
  status: string;
  workspacePath: string;
  planSnapshot?: string | null;
  lastStep?: string | null;
  createdAt: string;
  updatedAt: string;
  errorMessage?: string | null;
};

export type NativeArtifactInfo = {
  id: string;
  sessionId: string;
  fileName: string;
  mimeType: string;
  size: number;
  kind: string;
  storagePath: string;
  description?: string;
  createdAt: string;
  downloadUrl?: string;
};

/** Normalized agent SSE events. Event names match the `type` field. */
export type NativeAgentSseEvent =
  | { type: "status"; data: { status: string; step?: string } }
  | { type: "content"; data: { text: string } }
  | { type: "reasoning"; data: { text: string } }
  | { type: "tool_start"; data: { toolCallId: string; toolName: string; arguments: Record<string, unknown> } }
  | { type: "tool_output"; data: { toolCallId: string; output: string; images?: string[] } }
  | { type: "tool_done"; data: { toolCallId: string; toolName: string; ok: boolean; durationMs: number; error?: string } }
  | { type: "artifact"; data: { artifact: NativeArtifactInfo } }
  | { type: "plan_update"; data: { plan: string; step: string } }
  | { type: "budget_exceeded"; data: { used: number; budget: number } }
  | { type: "retry_marker"; data: { reason: string; contentTruncatedTo: number } }
  | { type: "run_budget"; data: { remainingMs: number; totalMs: number } }
  | { type: "live_state"; data: { state: Record<string, unknown> } }
  | { type: "replay_tool_start"; data: { toolCallId: string; toolName: string; arguments: Record<string, unknown>; timestamp: number } }
  | { type: "replay_tool_output"; data: { toolCallId: string; output: string; timestamp: number } }
  | { type: "replay_tool_done"; data: { toolCallId: string; toolName: string; ok: boolean; durationMs: number; error?: string; timestamp: number } }
  | { type: "session"; data: { session: NativeAgentSessionInfo } }
  | { type: "error"; data: { message: string; code?: string } }
  | {
      type: "done";
      data: {
        session: NativeAgentSessionInfo | null;
        artifacts: NativeArtifactInfo[];
        meta?: { totalToolCalls: number; totalDurationMs: number };
        assistantMessage?: TranscriptMessage;
        userMessage?: TranscriptMessage;
        usage?: NativeUsage;
        finishReason?: string;
        zdrFallback?: boolean;
      };
    }
  | { type: "title"; data: { title: string } };

export type NativeAgentSessionStreamQuery = {
  fromCreatedAt?: string;
};

/** Handoff transcript import/export uses the same message shape. */
export type NativeTranscriptMessage = TranscriptMessage;
export type NativeTranscriptToolCall = TranscriptToolCall;
export type NativeMessageAttachment = NativeAttachmentRef;
