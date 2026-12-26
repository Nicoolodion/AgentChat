import { z } from "zod";

import type { CreateHandoffResponse, Transcript } from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import { createNativeHandoff } from "@/lib/native/handoffs";
import {
  nativeError,
  nativeJson,
  readNativeJson,
  requireNativeRequest,
  toNativeErrorResponse,
} from "@/lib/native/http";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const manifestSchema = z.object({
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(2000),
        size: z.number().int().nonnegative(),
        sha256: z.string().max(128).optional(),
        mimeType: z.string().max(300).optional(),
      }),
    )
    .max(20_000),
  totalBytes: z.number().nonnegative(),
  partial: z.boolean().optional(),
});

const createSchema = z
  .object({
    direction: z.enum(["to_cloud", "to_desktop"]),
    localChatId: z.string().min(1).max(200),
    existingChatId: z.string().min(1).max(200).optional(),
    idempotencyKey: z.string().min(8).max(200),
    manifest: manifestSchema,
    transcript: z.record(z.string(), z.unknown()),
    autoContinue: z.boolean().optional(),
    resumeInstruction: z.string().max(20_000).optional(),
    title: z.string().max(200).optional(),
    model: z.string().max(200).optional(),
  })
  .strict();

/** POST /api/native/v1/handoffs — create a transfer (idempotent by key). */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    await reloadAppSettings();
    const settings = getNativeSettings();
    if (!settings.handoff.enabled) {
      return nativeError("handoff_state_conflict", "Handoffs are disabled.", 403);
    }
    const parsed = createSchema.safeParse(await readNativeJson(request, 24 * 1024 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid handoff request.",
        400,
      );
    }
    await consumeNativeRateLimit(
      `handoff:${ctx.device.id}`,
      NATIVE_RATE_LIMITS.handoffPerDevice.max,
      NATIVE_RATE_LIMITS.handoffPerDevice.windowSeconds,
    );
    const response = await createNativeHandoff(ctx, {
      direction: parsed.data.direction,
      localChatId: parsed.data.localChatId,
      ...(parsed.data.existingChatId ? { existingChatId: parsed.data.existingChatId } : {}),
      idempotencyKey: parsed.data.idempotencyKey,
      manifest: parsed.data.manifest,
      transcript: parsed.data.transcript as unknown as Transcript,
      autoContinue: parsed.data.autoContinue === true,
      ...(parsed.data.resumeInstruction
        ? { resumeInstruction: parsed.data.resumeInstruction }
        : {}),
      ...(parsed.data.title ? { title: parsed.data.title } : {}),
      ...(parsed.data.model ? { model: parsed.data.model } : {}),
    });
    return nativeJson<CreateHandoffResponse>(response, 201);
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff-create");
  }
}
