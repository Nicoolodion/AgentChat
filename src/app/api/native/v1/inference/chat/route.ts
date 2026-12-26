import { z } from "zod";

import {
  NativeApiError,
  REASONING_EFFORTS,
  type NativeInferenceChatRequest,
  type NativeUsage,
} from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { describeCompletionError, reloadProviders } from "@/lib/providers";

import { streamNativeInference } from "@/lib/native/inference";
import {
  NATIVE_INFERENCE_MAX_IMAGE_URL_CHARS,
  applyNativeImagePolicy,
  estimateInputCharacters,
  resolveNativeModelImageCapabilities,
} from "@/lib/native/image-context";
import { requireNativeRequest, nativeError, readNativeJson, toNativeErrorResponse } from "@/lib/native/http";
import {
  acquireInferenceSlot,
  checkInferenceQuota,
  recordNativeUsage,
} from "@/lib/native/quota";
import { safeCloseStream, sseResponseHeaders, writeSseSync } from "@/lib/native/sse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const contentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().max(4_000_000) }),
  z.object({
    type: z.literal("image_url"),
    image_url: z.object({
      url: z.string().min(1).max(NATIVE_INFERENCE_MAX_IMAGE_URL_CHARS),
      detail: z.enum(["auto", "low", "high"]).optional(),
    }),
  }),
]);

const messageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string().max(4_000_000), z.array(contentPartSchema).max(100)]),
  tool_call_id: z.string().max(200).optional(),
  name: z.string().max(200).optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        type: z.literal("function"),
        function: z.object({
          name: z.string().min(1).max(200),
          arguments: z.string().max(2_000_000),
        }),
      }),
    )
    .max(100)
    .optional(),
});

const toolSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    description: z.string().max(20_000).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  }),
});

const requestSchema = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(messageSchema).min(1).max(10_000),
    tools: z.array(toolSchema).max(300).optional(),
    tool_choice: z
      .union([
        z.enum(["auto", "none", "required"]),
        z.object({
          type: z.literal("function"),
          function: z.object({ name: z.string().min(1).max(200) }),
        }),
      ])
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_tokens: z.number().int().positive().max(10_000_000).optional(),
    reasoning_effort: z.enum(REASONING_EFFORTS).optional(),
    stream: z.boolean().optional(),
  })
  .strict();

/**
 * POST /api/native/v1/inference/chat
 *
 * Body: NativeInferenceChatRequest. Response: SSE stream of normalized events
 * (start, content_delta, reasoning_delta, tool_call_delta, tool_call, usage,
 * finish | error). Quotas/limits are enforced BEFORE the stream opens so
 * refusals are normal JSON error envelopes (429/413/403/400).
 */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  let releaseSlot: (() => void) | null = null;
  try {
    await reloadAppSettings();
    await reloadProviders();
    const settings = getNativeSettings();

    const parsed = requestSchema.safeParse(await readNativeJson(request, 64 * 1024 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid inference request.",
        400,
      );
    }
    const parsedBody = parsed.data as NativeInferenceChatRequest;

    if (parsedBody.messages.length > settings.inference.maxMessages) {
      return nativeError(
        "payload_too_large",
        `Too many messages (max ${settings.inference.maxMessages}).`,
        413,
        { details: { maxMessages: settings.inference.maxMessages } },
      );
    }

    // Model-aware image pruning happens BEFORE the character-cap check so old
    // images dropped to placeholders do not cause a spurious 413. The estimate
    // still counts the remaining images (approximately).
    const capabilities = await resolveNativeModelImageCapabilities(parsedBody.model);
    const imagePolicy = applyNativeImagePolicy({
      messages: parsedBody.messages,
      supportsVision: capabilities.supportsVision,
      maxImages: capabilities.maxImages,
      contextLength: capabilities.contextLength,
      tools: parsedBody.tools,
    });
    const body: NativeInferenceChatRequest = imagePolicy.changed
      ? { ...parsedBody, messages: imagePolicy.messages }
      : parsedBody;

    const inputChars = estimateInputCharacters(body);
    if (
      settings.inference.maxInputCharacters > 0 &&
      inputChars > settings.inference.maxInputCharacters
    ) {
      return nativeError(
        "payload_too_large",
        `Input exceeds the ${settings.inference.maxInputCharacters}-character cap.`,
        413,
        {
          details: {
            maxInputCharacters: settings.inference.maxInputCharacters,
            actualCharacters: inputChars,
          },
        },
      );
    }

    // Quota + concurrency are acquired before the SSE response starts.
    await checkInferenceQuota({ userId: ctx.auth.userId, deviceId: ctx.device.id });
    releaseSlot = acquireInferenceSlot(ctx.auth.userId);

    const abort = new AbortController();
    const onAbort = () => abort.abort();
    if (request.signal.aborted) abort.abort();
    else request.signal.addEventListener("abort", onAbort, { once: true });

    const userId = ctx.auth.userId;
    const deviceId = ctx.device.id;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          let closed = false;
          const close = () => {
            if (closed) return;
            closed = true;
            safeCloseStream(controller);
          };
          try {
            writeSseSync(controller, "start", { model: body.model });
            const result = await streamNativeInference(
              {
                request: body,
                viewerIsAdmin: ctx.isAdmin,
                signal: abort.signal,
                providerSessionId: request.headers.get("x-session-id") ?? undefined,
                maxOutputTokens: settings.inference.maxOutputTokens,
              },
              {
                onContentDelta: (text) => writeSseSync(controller, "content_delta", { text }),
                onReasoningDelta: (text) => writeSseSync(controller, "reasoning_delta", { text }),
                onToolCallDelta: (delta) => writeSseSync(controller, "tool_call_delta", delta),
                onToolCall: (call) => writeSseSync(controller, "tool_call", call),
              },
            );

            const usage: NativeUsage = {
              ...result.usage,
              providerModel: result.providerModel,
              ttftMs: result.ttftMs,
            };
            const hasUsage = Object.keys(usage).length > 0;
            if (hasUsage) writeSseSync(controller, "usage", usage);
            writeSseSync(controller, "finish", { finishReason: result.finishReason });

            try {
              await recordNativeUsage({
                userId,
                deviceId,
                model: result.model,
                kind: "chat",
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                cachedTokens: result.usage.cachedTokens,
                latencyMs: result.durationMs,
              });
            } catch {
              // Usage accounting is best-effort; never fail a completed stream.
            }
          } catch (error) {
            const aborted = abort.signal.aborted || (error as Error)?.name === "AbortError";
            const apiError =
              error instanceof NativeApiError
                ? error
                : new NativeApiError(
                    aborted ? "aborted" : "provider_error",
                    aborted
                      ? "Request aborted."
                      : describeCompletionError(error),
                    aborted ? 499 : 502,
                    { details: { retryable: !aborted } },
                  );
            if (!closed) {
              writeSseSync(controller, "error", {
                code: apiError.code,
                message: apiError.message,
                retryable: !aborted,
              });
            }
          } finally {
            request.signal.removeEventListener("abort", onAbort);
            releaseSlot?.();
            releaseSlot = null;
            close();
          }
        })();
      },
      cancel() {
        abort.abort();
      },
    });

    return new Response(stream, { headers: sseResponseHeaders() });
  } catch (error) {
    releaseSlot?.();
    return toNativeErrorResponse(error, "native-inference");
  }
}
