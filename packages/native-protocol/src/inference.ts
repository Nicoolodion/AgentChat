/** Inference gateway DTOs: POST /api/native/v1/inference/chat + /title. */

import type { ReasoningEffort } from "./constants";
import type { NativeUsage } from "./usage";

export type NativeInferenceContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type NativeInferenceMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | NativeInferenceContentPart[];
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
};

export type NativeInferenceTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type NativeInferenceChatRequest = {
  model: string;
  messages: NativeInferenceMessage[];
  /** Local/Mixed tool definitions (cloud_* included in Mixed). */
  tools?: NativeInferenceTool[];
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  reasoning_effort?: ReasoningEffort;
  /** Always streamed; kept for future OpenAI-compatible clients. */
  stream?: boolean;
};

/** Normalized SSE events emitted by the gateway. */
export type NativeInferenceSseEvent =
  | { type: "start"; data: { model: string; providerModel?: string } }
  | { type: "content_delta"; data: { text: string } }
  | { type: "reasoning_delta"; data: { text: string } }
  | { type: "tool_call_delta"; data: { index: number; id?: string; name?: string; argumentsDelta?: string } }
  | { type: "tool_call"; data: { id: string; name: string; arguments: string } }
  | { type: "usage"; data: NativeUsage }
  | { type: "finish"; data: { finishReason?: string } }
  | { type: "error"; data: { code: string; message: string; retryable?: boolean } };

export const NATIVE_INFERENCE_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type NativeInferenceTitleRequest = {
  userMessage: string;
  assistantMessage: string;
  /** Optional model hint; server validates it against the allowlist. */
  model?: string;
};

export type NativeInferenceTitleResponse = {
  title: string;
};

export type NativeInferenceErrorCode =
  | "rate_limited"
  | "quota_exceeded"
  | "model_not_allowed"
  | "payload_invalid"
  | "payload_too_large"
  | "unsupported_media"
  | "provider_error"
  | "aborted";
