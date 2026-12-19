/**
 * Anthropic Messages wire adapter.
 *
 * The app is built around the OpenAI chat-completions shape. This module
 * exposes a tiny OpenAI-compatible facade (`client.chat.completions.create`)
 * that translates requests to `POST <baseUrl>/messages` and translates the
 * Anthropic response/SSE stream back into OpenAI-shaped chunks. Existing call
 * sites therefore keep working unchanged for Anthropic models — including
 * streaming, tool calls, images, usage, and reasoning/thinking deltas.
 *
 * No SDK dependency: the Messages API is small enough to speak directly and
 * this keeps the provider system uniform (fetch + JSON/SSE).
 */
import type OpenAI from "openai";

import type { ResolvedProvider } from "./types";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;

/** OpenAI-shaped chunk emitted by the streaming adapter. */
export type AnthropicCompatChunk = {
  id?: string;
  object?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      content?: string;
      reasoning?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
};

type OpenAIToolCall = {
  id?: string;
  type?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
};

type OpenAIMessage = {
  role?: string;
  content?: unknown;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
};

type AnthropicTextBlock = { type: "text"; text: string };
type AnthropicImageBlock = {
  type: "image";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "url"; url: string };
};
type AnthropicToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
};
type AnthropicToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};
type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

type AnthropicMessage = {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
};

type AnthropicTool = {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
};

export type AnthropicMessagesPayload = {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: string;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  tools?: AnthropicTool[];
  tool_choice?: Record<string, unknown>;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringifyToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return asRecord(parsed) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Convert an OpenAI `image_url` part into an Anthropic image block. */
export function toAnthropicImageBlock(url: string): AnthropicImageBlock | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const dataUrl = /^data:([^;,]+)(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(trimmed);
  if (dataUrl) {
    return {
      type: "image",
      source: { type: "base64", media_type: dataUrl[1], data: dataUrl[2] },
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { type: "image", source: { type: "url", url: trimmed } };
  }
  return null;
}

function contentToBlocks(content: unknown): AnthropicContentBlock[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks: AnthropicContentBlock[] = [];
  for (const part of content) {
    const record = asRecord(part);
    if (!record) continue;
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "text" || type === "input_text") {
      const text = typeof record.text === "string" ? record.text : "";
      if (text) blocks.push({ type: "text", text });
    } else if (type === "image_url" || type === "input_image") {
      const imageUrl =
        typeof record.image_url === "string"
          ? record.image_url
          : typeof asRecord(record.image_url)?.url === "string"
            ? (asRecord(record.image_url)!.url as string)
            : typeof record.url === "string"
              ? record.url
              : "";
      const block = imageUrl ? toAnthropicImageBlock(imageUrl) : null;
      if (block) blocks.push(block);
    }
  }
  return blocks;
}

function flushPendingToolResults(
  out: AnthropicMessage[],
  pending: Map<string, string>,
  reason: string,
): void {
  if (pending.size === 0) return;
  const content: AnthropicContentBlock[] = [...pending.keys()].map((id) => ({
    type: "tool_result",
    tool_use_id: id,
    content: reason,
    is_error: true,
  }));
  pending.clear();
  const last = out[out.length - 1];
  if (last?.role === "user") last.content.push(...content);
  else out.push({ role: "user", content });
}

/**
 * Translate OpenAI chat messages into Anthropic `system` + `messages`.
 * Handles tool round-trips, multimodal content, and same-role coalescing.
 */
export function toAnthropicMessages(messages: OpenAIMessage[]): {
  system?: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];
  /** tool_use ids from the most recent assistant turn, awaiting results. */
  const pending = new Map<string, string>();

  const push = (role: "user" | "assistant", blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last?.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };

  for (const message of messages) {
    const role = message.role ?? "user";
    if (role === "system" || role === "developer") {
      const text = typeof message.content === "string" ? message.content : "";
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "tool") {
      const toolCallId = message.tool_call_id ?? "";
      const text =
        typeof message.content === "string"
          ? message.content
          : contentToBlocks(message.content)
              .map((b) => (b.type === "text" ? b.text : ""))
              .join("\n");
      if (toolCallId) pending.delete(toolCallId);
      push("user", [
        {
          type: "tool_result",
          tool_use_id: toolCallId || "unknown_tool_call",
          content: text || "(no output)",
        },
      ]);
      continue;
    }

    if (role === "assistant") {
      // A new assistant turn means any unresolved tool calls from the previous
      // assistant turn can never be answered — close them so the API accepts
      // the conversation.
      flushPendingToolResults(
        out,
        pending,
        "Tool call was not executed (the run stopped before a result was produced).",
      );

      const blocks: AnthropicContentBlock[] = contentToBlocks(message.content);
      for (const call of message.tool_calls ?? []) {
        const name = call.function?.name?.trim();
        if (!name) continue;
        // Tool ids must round-trip; synthesize one only if the provider omitted.
        const id = call.id || `toolu_${Date.now()}_${pending.size}`;
        pending.set(id, name);
        blocks.push({
          type: "tool_use",
          id,
          name,
          input: parseToolArguments(call.function?.arguments),
        });
      }
      push("assistant", blocks);
      continue;
    }

    // user
    flushPendingToolResults(
      out,
      pending,
      "Tool call was not executed (the run stopped before a result was produced).",
    );
    push("user", contentToBlocks(message.content));
  }

  flushPendingToolResults(
    out,
    pending,
    "Tool call was not executed (the run stopped before a result was produced).",
  );

  if (out.length === 0) out.push({ role: "user", content: [{ type: "text", text: "" }] });

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: out,
  };
}

/** Convert OpenAI function tools to Anthropic tool definitions. */
export function toAnthropicTools(tools: unknown): AnthropicTool[] {
  if (!Array.isArray(tools)) return [];
  const result: AnthropicTool[] = [];
  for (const tool of tools) {
    const record = asRecord(tool);
    const fn = asRecord(record?.function);
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (!name) continue;
    const parameters = asRecord(fn?.parameters);
    result.push({
      name,
      description: typeof fn?.description === "string" ? fn.description : undefined,
      input_schema: parameters ?? { type: "object", properties: {} },
    });
  }
  return result;
}

/** Convert OpenAI `tool_choice` to the Anthropic equivalent. */
export function toAnthropicToolChoice(choice: unknown): Record<string, unknown> | undefined {
  if (typeof choice === "string") {
    if (choice === "auto") return { type: "auto" };
    if (choice === "required" || choice === "any") return { type: "any" };
    if (choice === "none") return { type: "none" };
    return undefined;
  }
  const record = asRecord(choice);
  const fn = asRecord(record?.function);
  const name = typeof fn?.name === "string" ? fn.name : undefined;
  return name ? { type: "tool", name } : undefined;
}

/** Build the Messages API request body from OpenAI create() options. */
export function toAnthropicRequest(
  options: Record<string, unknown>,
  model: string,
): AnthropicMessagesPayload {
  const { system, messages } = toAnthropicMessages(
    (Array.isArray(options.messages) ? options.messages : []) as OpenAIMessage[],
  );
  const tools = toAnthropicTools(options.tools);
  const toolChoice = toAnthropicToolChoice(options.tool_choice);
  const maxTokensRaw = options.max_tokens ?? options.max_completion_tokens;
  const maxTokens =
    typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw) && maxTokensRaw > 0
      ? Math.floor(maxTokensRaw)
      : DEFAULT_MAX_TOKENS;

  const payload: AnthropicMessagesPayload = {
    model,
    max_tokens: maxTokens,
    messages,
  };
  if (system) payload.system = system;
  if (options.stream) payload.stream = true;
  if (typeof options.temperature === "number") payload.temperature = options.temperature;
  if (typeof options.top_p === "number") payload.top_p = options.top_p;
  if (typeof options.stop === "string") payload.stop_sequences = [options.stop];
  else if (Array.isArray(options.stop)) {
    const stopSequences = options.stop.filter((s): s is string => typeof s === "string");
    if (stopSequences.length > 0) payload.stop_sequences = stopSequences;
  }
  if (tools.length > 0) {
    payload.tools = tools;
    if (toolChoice) payload.tool_choice = toolChoice;
  }
  return payload;
}

function mapStopReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return reason ?? null;
  }
}

function messagesUrl(provider: ResolvedProvider): string {
  return `${provider.config.baseUrl.replace(/\/+$/, "")}/messages`;
}

function requestHeaders(
  provider: ResolvedProvider,
  omitHeaders: string[] = [],
  stream = false,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
    authorization: `Bearer ${provider.config.apiKey}`,
    "x-api-key": provider.config.apiKey,
  };
  for (const [key, value] of Object.entries(provider.config.headers ?? {})) {
    if (omitHeaders.includes(key)) continue;
    headers[key] = value;
  }
  // Per-request headers (e.g. x-session-id) win over static provider headers.
  for (const [key, value] of Object.entries(extraHeaders ?? {})) {
    headers[key] = value;
  }
  return headers;
}

async function readError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => "");
  let message = `Anthropic Messages request failed (${response.status})`;
  let code: string | undefined;
  try {
    const json = asRecord(JSON.parse(text));
    const error = asRecord(json?.error);
    const nested = asRecord(error?.error);
    const messageValue = error?.message ?? json?.message;
    if (typeof messageValue === "string" && messageValue.trim()) message = messageValue;
    const codeValue = error?.code ?? error?.type ?? json?.code ?? nested?.code;
    if (typeof codeValue === "string") code = codeValue;
  } catch {
    if (text.trim()) message = `Anthropic Messages request failed (${response.status}): ${text.slice(0, 300)}`;
  }
  return Object.assign(new Error(message), {
    status: response.status,
    code,
    error: { code },
  });
}

function readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return (async function* () {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match || match.index === undefined) break;
          const event = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          yield event;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) yield buffer;
    } finally {
      reader.releaseLock();
    }
  })();
}

function eventPayload(event: string): Record<string, unknown> | undefined {
  const data = event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") return undefined;
  try {
    return asRecord(JSON.parse(data));
  } catch {
    return undefined;
  }
}

type ToolBlockState = {
  id: string;
  name: string;
  json: string;
  initialInput: Record<string, unknown>;
};

async function* streamMessage(
  body: ReadableStream<Uint8Array>,
  fallbackModel: string,
): AsyncGenerator<AnthropicCompatChunk> {
  let model = fallbackModel;
  let finishReason: string | null = null;
  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let completionTokens = 0;
  let sawFinish = false;

  const toolBlocks = new Map<number, ToolBlockState>();
  const toolIndexByBlock = new Map<number, number>();
  let nextToolIndex = 0;

  const emitFinal = (): AnthropicCompatChunk => {
    sawFinish = true;
    // Anthropic reports cache reads/writes separately from input_tokens; fold
    // them into prompt_tokens so OpenAI-style totals stay comparable.
    const promptTokens = inputTokens + cachedTokens + cacheCreationTokens;
    return {
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
      },
    };
  };

  for await (const event of readSseData(body)) {
    const payload = eventPayload(event);
    if (!payload) continue;
    const type = typeof payload.type === "string" ? payload.type : "";

    if (type === "error") {
      const err = asRecord(payload.error);
      const message = typeof err?.message === "string" ? err.message : "Anthropic stream error";
      const code = typeof err?.type === "string" ? err.type : undefined;
      throw Object.assign(new Error(message), { code, error: { code } });
    }

    if (type === "message_start") {
      const message = asRecord(payload.message);
      if (typeof message?.model === "string") model = message.model;
      const usage = asRecord(message?.usage);
      if (typeof usage?.input_tokens === "number") inputTokens = usage.input_tokens;
      if (typeof usage?.cache_read_input_tokens === "number") {
        cachedTokens = usage.cache_read_input_tokens;
      }
      if (typeof usage?.cache_creation_input_tokens === "number") {
        cacheCreationTokens = usage.cache_creation_input_tokens;
      }
      continue;
    }

    if (type === "content_block_start") {
      const index = typeof payload.index === "number" ? payload.index : 0;
      const block = asRecord(payload.content_block);
      if (!block) continue;
      if (block.type === "tool_use") {
        const id = typeof block.id === "string" ? block.id : `toolu_${Date.now()}_${index}`;
        const name = typeof block.name === "string" ? block.name : "";
        toolBlocks.set(index, {
          id,
          name,
          json: "",
          initialInput: asRecord(block.input) ?? {},
        });
        toolIndexByBlock.set(index, nextToolIndex++);
        continue;
      }
      const initial =
        block.type === "text" && typeof block.text === "string"
          ? block.text
          : block.type === "thinking" && typeof block.thinking === "string"
            ? block.thinking
            : "";
      if (initial) {
        yield {
          model,
          choices: [
            {
              index: 0,
              delta:
                block.type === "thinking" ? { reasoning: initial } : { content: initial },
              finish_reason: null,
            },
          ],
        };
      }
      continue;
    }

    if (type === "content_block_delta") {
      const index = typeof payload.index === "number" ? payload.index : 0;
      const delta = asRecord(payload.delta);
      if (!delta) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        yield {
          model,
          choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }],
        };
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        yield {
          model,
          choices: [{ index: 0, delta: { reasoning: delta.thinking }, finish_reason: null }],
        };
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const block = toolBlocks.get(index);
        if (block) block.json += delta.partial_json;
      }
      continue;
    }

    if (type === "content_block_stop") {
      const index = typeof payload.index === "number" ? payload.index : 0;
      const block = toolBlocks.get(index);
      if (block) {
        toolBlocks.delete(index);
        const toolIndex = toolIndexByBlock.get(index) ?? 0;
        toolIndexByBlock.delete(index);
        const hasDeltas = block.json.trim().length > 0;
        const hasInitial = Object.keys(block.initialInput).length > 0;
        yield {
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: toolIndex,
                    id: block.id,
                    type: "function",
                    function: {
                      name: block.name,
                      arguments: hasDeltas
                        ? block.json
                        : hasInitial
                          ? stringifyToolArguments(block.initialInput)
                          : "{}",
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
      }
      continue;
    }

    if (type === "message_delta") {
      const delta = asRecord(payload.delta);
      if (delta && "stop_reason" in delta) {
        finishReason = mapStopReason(
          typeof delta.stop_reason === "string" ? delta.stop_reason : null,
        );
      }
      const usage = asRecord(payload.usage);
      if (typeof usage?.output_tokens === "number") completionTokens = usage.output_tokens;
      if (typeof usage?.input_tokens === "number" && usage.input_tokens > inputTokens) {
        inputTokens = usage.input_tokens;
      }
      continue;
    }

    if (type === "message_stop") {
      yield emitFinal();
      continue;
    }
    // ping / signature_delta / unknown events are ignored.
  }

  if (!sawFinish) yield emitFinal();
}

function mapResponse(
  json: Record<string, unknown>,
  fallbackModel: string,
): Record<string, unknown> {
  const model = typeof json.model === "string" ? json.model : fallbackModel;
  const content = Array.isArray(json.content) ? json.content : [];
  const texts: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }> = [];

  content.forEach((raw, index) => {
    const block = asRecord(raw);
    if (!block) return;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "thinking" && typeof block.thinking === "string") {
      reasoning.push(block.thinking);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : `toolu_${index}`,
        type: "function",
        function: {
          name: typeof block.name === "string" ? block.name : "",
          arguments: stringifyToolArguments(block.input),
        },
      });
    }
  });

  const usage = asRecord(json.usage);
  const inputTokens = typeof usage?.input_tokens === "number" ? usage.input_tokens : 0;
  const completionTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : 0;
  const cachedTokens =
    typeof usage?.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
  const cacheCreationTokens =
    typeof usage?.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
  const promptTokens = inputTokens + cachedTokens + cacheCreationTokens;

  return {
    id: typeof json.id === "string" ? json.id : `msg_${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: texts.join(""),
          ...(reasoning.length > 0 ? { reasoning: reasoning.join("") } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapStopReason(
          typeof json.stop_reason === "string" ? json.stop_reason : null,
        ),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    },
  };
}

async function createAnthropicCompletion(
  provider: ResolvedProvider,
  options: Record<string, unknown>,
  requestOptions?: { signal?: AbortSignal; headers?: Record<string, string> },
  omitHeaders?: string[],
) {
  const model = typeof options.model === "string" ? options.model : "";
  const payload = toAnthropicRequest(options, model);
  const response = await fetch(messagesUrl(provider), {
    method: "POST",
    headers: requestHeaders(provider, omitHeaders, false, requestOptions?.headers),
    body: JSON.stringify(payload),
    cache: "no-store",
    signal: requestOptions?.signal,
  });
  if (!response.ok) throw await readError(response);
  const json = asRecord(await response.json());
  if (!json) throw new Error("Anthropic Messages response was not a JSON object.");
  return mapResponse(json, model);
}

async function createAnthropicStream(
  provider: ResolvedProvider,
  options: Record<string, unknown>,
  requestOptions?: { signal?: AbortSignal; headers?: Record<string, string> },
  omitHeaders?: string[],
) {
  const model = typeof options.model === "string" ? options.model : "";
  const payload = toAnthropicRequest({ ...options, stream: true }, model);
  // Fetch eagerly so HTTP failures (401/422/…) are thrown by create(), which is
  // what the ZDR fallback and stream_options retry paths expect.
  const response = await fetch(messagesUrl(provider), {
    method: "POST",
    headers: requestHeaders(provider, omitHeaders, true, requestOptions?.headers),
    body: JSON.stringify(payload),
    cache: "no-store",
    signal: requestOptions?.signal,
  });
  if (!response.ok) throw await readError(response);
  if (!response.body) throw new Error("Anthropic Messages stream had no body.");
  return streamMessage(response.body, model);
}

/**
 * OpenAI-SDK-compatible facade backed by the Anthropic Messages API. Only the
 * `chat.completions.create` surface used by this app is implemented.
 */
export function createAnthropicCompatClient(
  provider: ResolvedProvider,
  opts?: { omitHeaders?: string[] },
): OpenAI {
  const client = {
    chat: {
      completions: {
        create: (
          options: Record<string, unknown>,
          requestOptions?: { signal?: AbortSignal; headers?: Record<string, string> },
        ) => {
          const optsRecord = options as Record<string, unknown>;
          if (optsRecord.stream) {
            return createAnthropicStream(provider, optsRecord, requestOptions, opts?.omitHeaders);
          }
          return createAnthropicCompletion(provider, optsRecord, requestOptions, opts?.omitHeaders);
        },
      },
    },
  };
  return client as unknown as OpenAI;
}
