/**
 * Completion engine — streams chat completions from whichever provider the
 * model id routes to (see registry.ts). Provider-specific quirks (e.g.
 * Neuralwatt energy metrics) are behavior flags on the provider config, not
 * hardcoded switches.
 */
import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions/completions";

import {
  buildMultimodalUserContent,
  isOversizeModelError,
  resolveAttachmentTextBudget,
  type PreparedAttachment,
} from "@/lib/attachments";
import type { ReasoningEffort } from "@/lib/chat-types";
import { getAppSettings, reloadAppSettings } from "@/lib/app-settings";

import {
  resolveModelContextLength,
  resolveReasoningEffort,
  resolveWireFormatForModel,
} from "./catalog";
import { reloadProviders } from "./config";
import {
  getClientFor,
  isModelAllowedForViewer,
  resolveProviderForModel,
  normalizeDefaultModel,
} from "./registry";
import { providerSessionHeaders } from "./session";
import type { ResolvedProvider, WireFormat } from "./types";

/**
 * CommandCode (and any provider speaking the same API) answers 422
 * cmd_zdr_no_providers when x-cmd-zdr is set but the model has no
 * ZDR-capable upstream. Detected so the caller can retry without the header.
 */
export function isZdrNoProvidersError(error: unknown): boolean {
  const err = error as {
    status?: number;
    code?: string;
    message?: string;
    error?: { code?: string; error?: { code?: string } } | null;
  } | null;
  if (!err || err.status !== 422) return false;
  if (typeof err.code === "string" && err.code.includes("cmd_zdr_no_providers")) return true;
  const code = err.error?.code ?? err.error?.error?.code;
  if (typeof code === "string" && code.includes("cmd_zdr_no_providers")) return true;
  return typeof err.message === "string" && err.message.includes("cmd_zdr_no_providers");
}

/**
 * Whether the provider rejected `stream_options` (used to request token usage
 * on streamed OpenAI-spec responses). Some OpenAI-compatible gateways answer
 * 400/422 "unsupported parameter: stream_options"; we then retry once without
 * it so usage-less providers still work.
 */
export function isStreamOptionsUnsupportedError(error: unknown): boolean {
  const err = error as {
    status?: number;
    code?: string;
    message?: string;
    param?: string;
    error?: { code?: string; message?: string; param?: string } | null;
  } | null;
  if (!err) return false;
  const status = err.status;
  const code = `${err.code ?? ""} ${err.error?.code ?? ""}`.toLowerCase();
  const message = `${err.message ?? ""} ${err.error?.message ?? ""}`.toLowerCase();
  const param = `${err.param ?? ""} ${err.error?.param ?? ""}`.toLowerCase();
  const mentions =
    code.includes("stream_options") ||
    message.includes("stream_options") ||
    message.includes("include_usage") ||
    param.includes("stream_options");
  if (!mentions) return false;
  return status === undefined || status === 400 || status === 404 || status === 422;
}

/**
 * Whether a completion failure is an API-key/authentication problem, as opposed
 * to an entitlement/quota/policy rejection that also answers 403.
 */
export function isAuthError(error: unknown): boolean {
  const err = error as {
    status?: number;
    code?: string;
    message?: string;
    response?: { status?: number };
    error?: { code?: string; message?: string } | null;
  } | null;
  if (!err) return false;
  const status = err.status ?? err.response?.status;
  const code = `${err.code ?? ""} ${err.error?.code ?? ""}`.toLowerCase();
  const message = `${err.message ?? ""} ${err.error?.message ?? ""}`.toLowerCase();
  if (code.includes("invalid_api_key") || code.includes("authentication") || code.includes("unauthorized")) {
    return true;
  }
  if (
    message.includes("invalid api key") ||
    message.includes("incorrect api key") ||
    message.includes("authentication")
  ) {
    return true;
  }
  // A bare 401 is authentication; a 403 is only treated as auth when the
  // provider gave nothing more specific (it is often an entitlement error).
  if (status === 401) return true;
  if (status === 403 && !message && !code) return true;
  return false;
}

/**
 * Human-readable message for a failed completion. Prefers the provider's own
 * message for entitlement/quota/policy rejections (e.g. a 403 saying web search
 * is a paid add-on) instead of reporting every 403 as a bad API key.
 */
export function describeCompletionError(error: unknown): string {
  const err = error as {
    status?: number;
    message?: string;
    response?: { status?: number; data?: { error?: { message?: string } } };
    error?: { message?: string } | null;
  } | null;
  const status = err?.status ?? err?.response?.status;
  const upstream = (
    err?.error?.message ??
    err?.response?.data?.error?.message ??
    (typeof err?.message === "string" ? err.message : "")
  ).trim();

  if (isAuthError(error)) {
    return "AI authentication failed - verify your API key is correct";
  }
  if (status === 404) {
    return "Model not found - check if the model ID and API base URL are correct";
  }
  if (status === 429) {
    return "AI service rate limit reached, please try again in a moment";
  }
  if (upstream && upstream.toLowerCase() !== "forbidden" && upstream !== "AI service error") {
    return upstream;
  }
  if (status === 403) {
    return "AI authentication failed - verify your API key is correct";
  }
  return "AI service error";
}

/**
 * Run a chat.completions.create against the provider's client, sending the
 * provider's ZDR header (e.g. CommandCode's x-cmd-zdr: 1) when configured. If
 * the provider answers 422 cmd_zdr_no_providers (model has no ZDR-capable
 * upstream), retry once without the header — ZDR is used when possible, not
 * mandated. Returns whether the fallback was needed so callers can surface it.
 */
export async function createWithZdrFallback<T>(
  provider: ResolvedProvider,
  run: (client: OpenAI) => Promise<T>,
  opts?: { wireFormat?: WireFormat },
): Promise<{ result: T; zdrFallback: boolean }> {
  if (provider.enabled === false) {
    throw new Error(
      `Provider "${provider.config.displayName}" is disabled in the provider config — enable it to use its models.`,
    );
  }
  try {
    return { result: await run(getClientFor(provider, { wireFormat: opts?.wireFormat })), zdrFallback: false };
  } catch (error) {
    const hasZdrHeader = Object.keys(provider.config.headers ?? {}).some(
      (k) => k.toLowerCase() === "x-cmd-zdr",
    );
    if (!hasZdrHeader || !isZdrNoProvidersError(error)) {
      throw error;
    }
    console.warn(
      `[Providers] ${provider.config.displayName}: model has no ZDR-capable upstream — retrying without x-cmd-zdr.`,
    );
    return {
      result: await run(
        getClientFor(provider, { omitHeaders: ["x-cmd-zdr"], wireFormat: opts?.wireFormat }),
      ),
      zdrFallback: true,
    };
  }
}

type MessageInput = {
  role: "system" | "user" | "assistant";
  content: string;
  tool_call_id?: string;
  name?: string;
};

async function buildConversationMessages(input: {
  messages: MessageInput[];
  attachments: PreparedAttachment[];
  latestUserPrompt?: string;
  compressedAttachments: boolean;
  maxAttachmentTextChars?: number;
}): Promise<ChatCompletionMessageParam[]> {
  const baseConversation: ChatCompletionMessageParam[] = input.messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
  }));

  if (input.attachments.length === 0) {
    return baseConversation;
  }

  const lastUserIndex = [...input.messages]
    .reverse()
    .findIndex((message) => message.role === "user");

  if (lastUserIndex === -1) {
    return baseConversation;
  }

  const absoluteUserIndex = input.messages.length - 1 - lastUserIndex;
  const prompt = input.latestUserPrompt ?? input.messages[absoluteUserIndex]?.content ?? "";

  const multimodalContent = await buildMultimodalUserContent({
    prompt,
    attachments: input.attachments,
    compressed: input.compressedAttachments,
    maxTotalTextChars: input.maxAttachmentTextChars,
  });

  baseConversation[absoluteUserIndex] = {
    role: "user",
    content: multimodalContent,
  } as ChatCompletionMessageParam;

  return baseConversation;
}

export type CompletionResult = {
  content: string;
  reasoning?: string;
  providerModel?: string;
  usagePromptTokens?: number;
  usageCompletionTokens?: number;
  usageTotalTokens?: number;
  usageCachedTokens?: number;
  energyJoules?: number;
  energyKwh?: number;
  energyDurationSeconds?: number;
  /**
   * The provider's finish_reason (e.g. "stop", "length", "tool_calls").
   * "length" means the output was truncated by max_output_tokens — surfaced
   * to the client so it can offer a "Continue generating" action.
   */
  finishReason?: string;
  /** True when the request had to be retried without the ZDR header. */
  zdrFallback?: boolean;
};

export async function runModelCompletion(input: {
  model: string;
  messages: MessageInput[];
  attachments?: PreparedAttachment[];
  latestUserPrompt?: string;
  reasoningEffort?: ReasoningEffort;
  viewerIsAdmin?: boolean;
  /** Conversation id sent to the provider as `x-session-id`. */
  providerSessionId?: string;
}): Promise<CompletionResult> {
  const result = await streamCompletionWithCallbacks(input, {
    onTTFT() {},
    onContent() {},
    onReasoning() {},
  });
  return result;
}

type StreamCallbacks = {
  onContent: (text: string) => void;
  onReasoning: (text: string) => void;
  onTTFT: (ttftMs: number) => void;
};

type StreamCompletionResult = CompletionResult & { ttftMs: number };

export async function streamCompletionWithCallbacks(
  input: {
    model: string;
    messages: MessageInput[];
    attachments?: PreparedAttachment[];
    latestUserPrompt?: string;
    reasoningEffort?: ReasoningEffort;
    /** Viewer role for admin-only provider enforcement. Defaults to admin (system callers). */
    viewerIsAdmin?: boolean;
    /**
     * Conversation id sent to providers that require session affinity
     * (CommandCode: `x-session-id`). Reuse the chat id for every turn.
     */
    providerSessionId?: string;
  },
  callbacks: StreamCallbacks,
): Promise<StreamCompletionResult> {
  // Refresh the provider snapshot so config-file edits apply without restart.
  await reloadProviders();
  // Normalize at the routing boundary so bare model ids stored before
  // normalization (or configured without a prefix) still route correctly.
  const resolvedModel = normalizeDefaultModel(input.model);
  const route = resolveProviderForModel(resolvedModel);
  if (route?.provider.enabled === false) {
    throw new Error(
      `Provider "${route.provider.config.displayName}" is disabled in the provider config — enable it to use model "${resolvedModel}".`,
    );
  }
  if (input.viewerIsAdmin === false && !isModelAllowedForViewer(resolvedModel, false)) {
    throw new Error(`Model "${resolvedModel}" is not available to your account.`);
  }
  if (!route || !route.provider.active) {
    throw new Error(
      `No active provider configured for model "${resolvedModel}" — check data/providers.json or the provider API-key env vars.`,
    );
  }

  const startTime = Date.now();
  const model = route.apiModelId;
  const wireFormat = await resolveWireFormatForModel(resolvedModel);
  // Stable per-conversation id (CommandCode requires it from 2026-12-23).
  const sessionHeaders = providerSessionHeaders(input.providerSessionId);
  const attachments = input.attachments ?? [];
  let maxAttachmentTextChars: number | undefined;
  if (attachments.length > 0) {
    await reloadAppSettings();
    const configured = getAppSettings().attachments.maxTotalChars;
    const contextLength =
      configured > 0
        ? undefined
        : await resolveModelContextLength(resolvedModel).catch(() => undefined);
    maxAttachmentTextChars = resolveAttachmentTextBudget({
      configuredMaxChars: configured,
      modelContextLength: contextLength,
    });
  }

  const effectiveReasoningEffort = await resolveReasoningEffort(resolvedModel, input.reasoningEffort);
  const createOptions: Record<string, unknown> = {
    model,
    messages: [] as ChatCompletionMessageParam[],
    stream: true,
    // Ask OpenAI-spec providers to emit a final usage-only chunk so token/cost
    // metrics are real instead of always zero. Providers that reject it are
    // retried once without it below.
    stream_options: { include_usage: true },
  };
  if (effectiveReasoningEffort) {
    createOptions.reasoning_effort = effectiveReasoningEffort;
  }
  let usingCompressedAttachments = false;
  let conversation = await buildConversationMessages({
    messages: input.messages,
    attachments,
    latestUserPrompt: input.latestUserPrompt,
    compressedAttachments: false,
    maxAttachmentTextChars,
  });

  let finalContent = "";
  let finalReasoning = "";
  let providerModel: string | undefined;
  let ttftMs: number | undefined;
  let ttftEmitted = false;
  let lastUsage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | undefined;
  // Energy metrics (Neuralwatt-type providers) arrive as a top-level chunk
  // field; other providers simply never send it.
  let lastEnergy: {
    energy_joules?: number;
    energy_kwh?: number;
    duration_seconds?: number;
    measurement_available?: boolean;
  } | undefined;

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
    choices?: Array<{ delta?: { content?: string; reasoning?: string; tool_calls?: unknown[] }; finish_reason?: string | null }>;
  };

  let lastFinishReason: string | undefined;
  let streamZdrFallback = false;

  const drain = async (response: AsyncIterable<StreamChunk>) => {
    for await (const chunk of response) {
      const usage = chunk.usage ?? undefined;
      if (usage) lastUsage = usage;
      const energy = chunk.energy ?? undefined;
      if (energy) lastEnergy = energy;
      if (!providerModel && typeof chunk.model === "string") providerModel = chunk.model;
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      // The provider reports finish_reason on the final chunk (often with an
      // empty delta). Capture it so the caller can detect truncation ("length").
      if (choice?.finish_reason) lastFinishReason = choice.finish_reason;

      if (!ttftEmitted && (delta?.content || delta?.reasoning)) {
        ttftMs = Date.now() - startTime;
        ttftEmitted = true;
        callbacks.onTTFT(ttftMs);
      }

      if (delta?.reasoning) {
        finalReasoning += delta.reasoning;
        callbacks.onReasoning(delta.reasoning);
      }

      if (delta?.content) {
        finalContent += delta.content;
        callbacks.onContent(delta.content);
      }
    }
  };

  const createStream = async (
    modelId: string,
  ): Promise<{ result: AsyncIterable<StreamChunk>; zdrFallback: boolean }> => {
    createOptions.model = modelId;
    const { result, zdrFallback } = await createWithZdrFallback<AsyncIterable<StreamChunk>>(
      route.provider,
      async (client) => {
        try {
          return (await client.chat.completions.create(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createOptions as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (sessionHeaders ? { headers: sessionHeaders } : undefined) as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          )) as any;
        } catch (error) {
          if (!isStreamOptionsUnsupportedError(error)) throw error;
          console.warn(
            `[Providers] ${route.provider.config.displayName}: stream_options unsupported — retrying without usage reporting.`,
          );
          delete createOptions.stream_options;
          return (await client.chat.completions.create(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            createOptions as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (sessionHeaders ? { headers: sessionHeaders } : undefined) as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          )) as any;
        }
      },
      { wireFormat },
    );
    return { result, zdrFallback };
  };

  try {
    createOptions.messages = conversation;
    const attempt = await createStream(model);
    await drain(attempt.result);
    streamZdrFallback = attempt.zdrFallback;
  } catch (error) {
    if (!usingCompressedAttachments && attachments.length > 0 && isOversizeModelError(error)) {
      usingCompressedAttachments = true;
      finalContent = "";
      finalReasoning = "";
      ttftEmitted = false;
      ttftMs = undefined;

      conversation = await buildConversationMessages({
        messages: input.messages,
        attachments,
        latestUserPrompt: input.latestUserPrompt,
        compressedAttachments: true,
        maxAttachmentTextChars,
      });

      createOptions.messages = conversation;
      const attempt = await createStream((createOptions.model as string) ?? model);
      await drain(attempt.result);
      streamZdrFallback = attempt.zdrFallback;
    } else {
      throw error;
    }
  }

  const usagePromptTokens = lastUsage?.prompt_tokens;
  const usageCompletionTokens = lastUsage?.completion_tokens;
  const usageTotalTokens = lastUsage?.total_tokens;
  const usageCachedTokens = lastUsage?.prompt_tokens_details?.cached_tokens;
  const energyJoules = lastEnergy?.energy_joules;
  const energyKwh = lastEnergy?.energy_kwh;
  const energyDurationSeconds = lastEnergy?.duration_seconds;

  return {
    content: finalContent,
    reasoning: finalReasoning || undefined,
    providerModel,
    usagePromptTokens,
    usageCompletionTokens,
    usageTotalTokens,
    usageCachedTokens,
    energyJoules,
    energyKwh,
    energyDurationSeconds,
    finishReason: lastFinishReason,
    zdrFallback: streamZdrFallback || undefined,
    ttftMs: ttftMs ?? Date.now() - startTime,
  };
}

const TITLE_SYSTEM_PROMPT =
  "You are a title generator. Given a user's first message and the AI's response, generate a concise descriptive title for this chat. Output ONLY the title - no quotes, no explanation, no extra text. Keep it to 6 words or fewer. Use title case.";

const PLACEHOLDER_TITLES = new Set(["new chat", "untitled", "untitled chat", "chat"]);

/** True when a title is a generated placeholder rather than a real title. */
export function isPlaceholderChatTitle(title: string | undefined | null): boolean {
  if (typeof title !== "string") return true;
  return PLACEHOLDER_TITLES.has(title.trim().toLowerCase());
}

/**
 * Normalize a raw model title. Models frequently wrap titles in quotes,
 * emit a "Title:" prefix, add markdown, or return a whole sentence — all of
 * which previously failed validation and fell back to "New chat".
 * Returns "" when nothing usable remains.
 */
export function sanitizeGeneratedTitle(raw: string): string {
  if (typeof raw !== "string") return "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";

  let title = firstLine
    // markdown heading / list markers first, so "### Title: …" also matches
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    // "Title: ..." / "Chat title - ..." prefixes
    .replace(/^(?:chat\s+)?title\s*[:=-]\s*/i, "")
    // wrapping quotes/backticks/emphasis
    .replace(/^["'`“”‘’*_]+/, "")
    .replace(/["'`“”‘’*_]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    // trailing sentence punctuation
    .replace(/[.,;:!?]+$/, "")
    .trim();

  if (!title || isPlaceholderChatTitle(title)) return "";
  const words = title.split(" ").filter(Boolean);
  if (words.length > 12) title = words.slice(0, 12).join(" ");
  if (title.length > 80) title = title.slice(0, 80).trim();
  return title.length >= 2 ? title : "";
}

export async function generateChatTitle({
  userMessage,
  assistantMessage,
  model,
  fallbackModel,
  viewerIsAdmin,
  providerSessionId,
}: {
  userMessage: string;
  assistantMessage: string;
  /** Optional model override (e.g. TASK_TITLE_MODEL); defaults to TITLE_MODEL. */
  model?: string;
  /**
   * Model to try when the configured title model is unavailable, inactive, or
   * returns nothing. Pass the chat's own model so title generation works even
   * when TITLE_MODEL was never configured for the providers in use.
   */
  fallbackModel?: string;
  /**
   * Viewer role. When false, a title model that routes to an admin-only
   * provider is skipped (the user's text must not be sent there).
   */
  viewerIsAdmin?: boolean;
  /** Chat/conversation id sent to providers as `x-session-id`. */
  providerSessionId?: string;
}): Promise<string> {
  await reloadProviders();
  await reloadAppSettings();
  const sessionHeaders = providerSessionHeaders(providerSessionId);

  const candidates: string[] = [];
  for (const candidate of [model || getAppSettings().models.title, fallbackModel]) {
    const normalized = normalizeDefaultModel(candidate ?? "");
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  }

  for (const titleModel of candidates) {
    if (viewerIsAdmin === false && !isModelAllowedForViewer(titleModel, false)) continue;
    const route = resolveProviderForModel(titleModel);
    if (!route || route.provider.enabled === false || !route.provider.active) continue;

    const apiModel = route.apiModelId;
    const wireFormat = await resolveWireFormatForModel(titleModel);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { result: response } = await createWithZdrFallback(
          route.provider,
          (client) =>
            client.chat.completions.create(
              {
                model: apiModel,
                messages: [
                  { role: "system", content: TITLE_SYSTEM_PROMPT },
                  {
                    role: "user",
                    content: `User: ${userMessage.replace(/\n/g, " ")}\nAI: ${assistantMessage.replace(/\n/g, " ").slice(0, 500)}`,
                  },
                ],
                max_tokens: 60,
                temperature: 0.3,
              },
              {
                signal: AbortSignal.timeout(15_000),
                ...(sessionHeaders ? { headers: sessionHeaders } : {}),
              },
            ),
          { wireFormat },
        );

        const title = sanitizeGeneratedTitle(response.choices?.[0]?.message?.content ?? "");
        if (title) return title;
      } catch {
        // Try the next attempt, then the fallback model.
      }
    }
  }

  return "New chat";
}
