import { z } from "zod";

import type { NativeInferenceTitleResponse } from "@native-protocol";
import { generateNativeTitle } from "@/lib/native/inference";
import {
  nativeError,
  nativeJson,
  readNativeJson,
  requireNativeRequest,
  toNativeErrorResponse,
} from "@/lib/native/http";
import { consumeNativeRateLimit } from "@/lib/native/rate-limit";
import { recordNativeUsage } from "@/lib/native/quota";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const titleSchema = z
  .object({
    userMessage: z.string().min(1).max(20_000),
    assistantMessage: z.string().min(1).max(40_000),
    model: z.string().max(200).optional(),
  })
  .strict();

/** POST /api/native/v1/inference/title — title suggestion for a local chat turn. */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const parsed = titleSchema.safeParse(await readNativeJson(request, 128 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid title request.",
        400,
      );
    }

    // Title generation costs a provider call; throttle it per device.
    await consumeNativeRateLimit(`inference:title:device:${ctx.device.id}`, 20, 60);

    const startedAt = Date.now();
    const title = await generateNativeTitle({
      userMessage: parsed.data.userMessage,
      assistantMessage: parsed.data.assistantMessage,
      model: parsed.data.model,
      viewerIsAdmin: ctx.isAdmin,
      providerSessionId: request.headers.get("x-session-id") ?? undefined,
    });

    void recordNativeUsage({
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      model: parsed.data.model ?? "",
      kind: "title",
      latencyMs: Date.now() - startedAt,
    }).catch(() => undefined);

    return nativeJson<NativeInferenceTitleResponse>({ title }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-title");
  }
}
