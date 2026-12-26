/**
 * Native inference gateway: streams chat completions for the desktop app over
 * the same provider registry/wire-format layer as the web app.
 *
 * Differences from the web completion helper: supports caller-supplied tools,
 * temperature/top_p/max_tokens, cancellation, streamed tool-call deltas, and
 * returns normalized usage + timing without persisting messages.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions/completions";

import {
  NativeApiError,
  type NativeInferenceChatRequest,
  type NativeInferenceMessage,
  type NativeInferenceTool,
  type NativeUsage,
} from "@native-protocol";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  createWithZdrFallback,
  generateChatTitle,
  hasModelBehavior,
  isModelAllowedForViewer,
  isStreamOptionsUnsupportedError,
  normalizeDefaultModel,
  reloadProviders,
  resolveProviderForModel,
  resolveReasoningEffort,
  resolveWireFormatForModel,
} from "@/lib/providers";
import { providerSessionHeaders } from "@/lib/providers/session";
import { SentinelThinkingSplitter, ThinkingSplitter } from "@/lib/providers/thinking-splitter";

export type NativeInferenceCallbacks = {
  onContentDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolCallDelta?: (delta: {
    index: number;
    id?: string;
    name?: string;
    argumentsDelta?: string;
  }) => void;
  onToolCall?: (call: { id: string; name: string; arguments: string }) => void;
};

export type NativeInferenceResult = {
  model: string;
  providerModel?: string;
  content: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason?: string;
  usage: NativeUsage;
  ttftMs?: number;
  durationMs: number;
  zdrFallback?: boolean;
};

type StreamChunk = {
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  energy?: {
    energy_joules?: number;
    energy_kwh?: number;
    duration_seconds?: number;
    measurement_available?: boolean;
  };
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
};

function toOpenAIMessages(messages: NativeInferenceMessage[]): ChatCompletionMessageParam[] {
  return messages.map((message) => {
    if (message.role === "assistant" && message.tool_calls?.length) {
      return {
        role: "assistant",
        content: typeof message.content === "string" ? message.content : null,
        tool_calls: message.tool_calls,
      } as ChatCompletionMessageParam;
    }
    if (message.role === "tool") {
      return {
        role: "tool",
        content:
          typeof message.content === "string" ? message.content : JSON.stringify(message.content),
        tool_call_id: message.tool_call_id ?? "",
        ...(message.name ? { name: message.name } : {}),
      } as ChatCompletionMessageParam;
    }
    return { role: message.role, content: message.content } as ChatCompletionMessageParam;
  });
}

function toOpenAITools(tools: NativeInferenceTool[]): unknown[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.function.name,
      ...(tool.function.description !== undefined
        ? { description: tool.function.description }
        : {}),
      parameters: tool.function.parameters ?? { type: "object", properties: {} },
    },
  }));
}

/**
 * Stream one inference turn. Provider/model routing, ZDR retry, Anthropic
 * facade, reasoning effort, and thinking-tag splitting all match the web
 * completion path. Throws NativeApiError for pre-flight failures.
 */
export async function streamNativeInference(
  input: {
    request: NativeInferenceChatRequest;
    viewerIsAdmin: boolean;
    signal?: AbortSignal;
    /** Conversation id sent to providers as `x-session-id`. */
    providerSessionId?: string;
    /** Hard ceiling applied by the route; also guarded here. */
    maxOutputTokens?: number;
  },
  callbacks: NativeInferenceCallbacks = {},
): Promise<NativeInferenceResult> {
  await reloadProviders();
  const resolvedModel = normalizeDefaultModel(input.request.model);
  if (!resolvedModel) {
    throw new NativeApiError("invalid_request", "A model id is required.", 400);
  }
  const route = resolveProviderForModel(resolvedModel);
  if (!route) {
    throw new NativeApiError(
      "provider_error",
      `No active provider configured for model "${resolvedModel}".`,
      503,
    );
  }
  if (route.provider.enabled === false) {
    throw new NativeApiError(
      "provider_error",
      `Provider "${route.provider.config.displayName}" is disabled in the provider config — enable it to use model "${resolvedModel}".`,
      503,
    );
  }
  if (!route.provider.active) {
    throw new NativeApiError(
      "provider_error",
      `No active provider configured for model "${resolvedModel}".`,
      503,
    );
  }
  if (!input.viewerIsAdmin && !isModelAllowedForViewer(resolvedModel, false)) {
    throw new NativeApiError(
      "model_not_allowed",
      `Model "${resolvedModel}" is not available to your account.`,
      403,
    );
  }

  const apiModel = route.apiModelId;
  const wireFormat = await resolveWireFormatForModel(resolvedModel);
  const effort = await resolveReasoningEffort(resolvedModel, input.request.reasoning_effort);
  const sessionHeaders = providerSessionHeaders(input.providerSessionId);
  const requestOptions = (sessionHeaders ? { headers: sessionHeaders } : {});

  const options: Record<string, unknown> = {
    model: apiModel,
    messages: toOpenAIMessages(input.request.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (effort) options.reasoning_effort = effort;
  if (input.request.tools?.length) options.tools = toOpenAITools(input.request.tools);
  if (input.request.tool_choice !== undefined) options.tool_choice = input.request.tool_choice;
  if (input.request.temperature !== undefined) options.temperature = input.request.temperature;
  if (input.request.top_p !== undefined) options.top_p = input.request.top_p;
  const requestedMaxTokens = input.request.max_tokens;
  const cap = input.maxOutputTokens;
  if (requestedMaxTokens !== undefined || cap !== undefined) {
    const candidate =
      requestedMaxTokens !== undefined && cap !== undefined
        ? Math.min(requestedMaxTokens, cap)
        : (requestedMaxTokens ?? cap);
    if (candidate !== undefined) options.max_tokens = Math.max(1, Math.floor(candidate));
  }

  const createdAt = Date.now();
  let ttftMs: number | undefined;
  let ttftEmitted = false;
  let lastUsage: StreamChunk["usage"];
  let lastEnergy: StreamChunk["energy"];
  let providerModel: string | undefined;
  let finishReason: string | undefined;
  let zdrFallback = false;

  let content = "";
  let reasoning = "";

  const markFirstToken = () => {
    if (ttftEmitted) return;
    ttftEmitted = true;
    ttftMs = Date.now() - createdAt;
  };

  const onContentDelta = (text: string) => {
    if (!text) return;
    markFirstToken();
    content += text;
    callbacks.onContentDelta?.(text);
  };
  const onReasoningDelta = (text: string) => {
    if (!text) return;
    markFirstToken();
    reasoning += text;
    callbacks.onReasoningDelta?.(text);
  };

  const thinker = new ThinkingSplitter(onContentDelta, onReasoningDelta);
  const sentinel = new SentinelThinkingSplitter((text) => thinker.push(text), onReasoningDelta);
  const useSentinel = hasModelBehavior(resolvedModel, "sentinelReasoningSplitter");

  const accumulated: Array<{
    id: string;
    name: string;
    arguments: string;
    started: boolean;
  }> = [];
  let currentIndex = -1;
  let seq = 0;

  const response = await createWithZdrFallback<AsyncIterable<StreamChunk>>(
    route.provider,
    async (client) => {
      const create = client.chat.completions.create.bind(client.chat.completions) as unknown as (
        body: unknown,
        requestOptions?: unknown,
      ) => Promise<AsyncIterable<StreamChunk>>;
      const callOptions = { signal: input.signal, ...requestOptions };
      try {
        return await create(options, callOptions);
      } catch (error) {
        if (!isStreamOptionsUnsupportedError(error)) throw error;
        delete options.stream_options;
        return await create(options, callOptions);
      }
    },
    { wireFormat },
  ).then(({ result, zdrFallback: fallback }) => {
    zdrFallback = fallback;
    return result;
  });

  for await (const chunk of response) {
    if (chunk.usage) lastUsage = chunk.usage;
    if (chunk.energy) lastEnergy = chunk.energy;
    if (!providerModel && typeof chunk.model === "string") providerModel = chunk.model;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    const delta = choice?.delta;
    if (!delta) continue;

    const reasoningDelta = delta.reasoning ?? delta.reasoning_content;
    if (typeof reasoningDelta === "string" && reasoningDelta) {
      onReasoningDelta(reasoningDelta);
    }
    if (typeof delta.content === "string" && delta.content) {
      markFirstToken();
      if (useSentinel) sentinel.push(delta.content);
      else thinker.push(delta.content);
    }
    for (const toolCall of delta.tool_calls ?? []) {
      const index = typeof toolCall.index === "number" ? toolCall.index : Math.max(0, currentIndex);
      if (index !== currentIndex) {
        currentIndex = index;
      }
      if (!accumulated[index] || !accumulated[index]!.started) {
        accumulated[index] = {
          id: toolCall.id ?? `call_${Date.now()}_${index}_${seq++}`,
          name: toolCall.function?.name ?? "",
          arguments: "",
          started: true,
        };
      }
      const slot = accumulated[index]!;
      if (toolCall.function?.arguments) {
        slot.arguments += toolCall.function.arguments;
      }
      if (toolCall.function?.name) {
        if (!slot.name) slot.name = toolCall.function.name;
        else if (slot.name !== toolCall.function.name) slot.name += toolCall.function.name;
      }
      markFirstToken();
      callbacks.onToolCallDelta?.({
        index,
        ...(toolCall.id ? { id: toolCall.id } : {}),
        ...(toolCall.function?.name ? { name: toolCall.function.name } : {}),
        ...(toolCall.function?.arguments ? { argumentsDelta: toolCall.function.arguments } : {}),
      });
    }
  }

  if (useSentinel) sentinel.flush();
  thinker.flush();

  const toolCalls = accumulated
    .filter((call): call is NonNullable<typeof call> => Boolean(call && call.name))
    .map((call) => ({ id: call.id, name: call.name, arguments: call.arguments || "{}" }));
  for (const call of toolCalls) callbacks.onToolCall?.(call);

  const durationMs = Date.now() - createdAt;
  const promptTokens = lastUsage?.prompt_tokens;
  const completionTokens = lastUsage?.completion_tokens;
  const totalTokens = lastUsage?.total_tokens;
  const cachedTokens = lastUsage?.prompt_tokens_details?.cached_tokens;
  const generationMs = Math.max(1, durationMs - (ttftMs ?? 0));
  const avgTokensPerSecond =
    typeof completionTokens === "number" && completionTokens > 0
      ? Math.round((completionTokens / (generationMs / 1000)) * 10) / 10
      : undefined;

  return {
    model: resolvedModel,
    providerModel,
    content,
    reasoning,
    toolCalls,
    finishReason,
    zdrFallback: zdrFallback || undefined,
    ttftMs,
    durationMs,
    usage: {
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(typeof lastEnergy?.energy_joules === "number"
        ? { energyJoules: lastEnergy.energy_joules }
        : {}),
      ...(typeof lastEnergy?.energy_kwh === "number" ? { energyKwh: lastEnergy.energy_kwh } : {}),
      ...(typeof lastEnergy?.duration_seconds === "number"
        ? { energyDurationSeconds: lastEnergy.duration_seconds }
        : {}),
      ...(providerModel ? { providerModel } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(avgTokensPerSecond !== undefined ? { avgTokensPerSecond } : {}),
    },
  };
}

/**
 * Title generation for native chat turns: prefers the configured TITLE_MODEL
 * when the viewer may use it, otherwise the chat model, without ever routing
 * a non-admin's text to an admin-only provider.
 */
export async function generateNativeTitle(input: {
  userMessage: string;
  assistantMessage: string;
  model?: string;
  viewerIsAdmin: boolean;
  /** Conversation id sent to providers as `x-session-id`. */
  providerSessionId?: string;
}): Promise<string> {
  await reloadProviders();
  await reloadAppSettings();
  const settings = getAppSettings();
  const allowed = (candidate: string | undefined): string | undefined => {
    const normalized = candidate ? normalizeDefaultModel(candidate) : "";
    if (!normalized) return undefined;
    return isModelAllowedForViewer(normalized, input.viewerIsAdmin) ? normalized : undefined;
  };
  const chatModel = allowed(input.model);
  const titleModel = allowed(settings.models.title);
  const defaultModel = allowed(settings.models.default);
  const primary = titleModel ?? chatModel ?? defaultModel;
  const fallback = chatModel ?? defaultModel;
  if (!primary && !fallback) return "New chat";
  return generateChatTitle({
    userMessage: input.userMessage,
    assistantMessage: input.assistantMessage,
    model: primary,
    fallbackModel: fallback,
    viewerIsAdmin: input.viewerIsAdmin,
    providerSessionId: input.providerSessionId,
  });
}
