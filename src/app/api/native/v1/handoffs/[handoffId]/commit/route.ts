import { z } from "zod";

import type { HandoffCommitResponse } from "@native-protocol";
import { commitNativeHandoff } from "@/lib/native/handoffs";
import {
  nativeError,
  nativeJson,
  requireNativeRequest,
  toNativeErrorResponse,
} from "@/lib/native/http";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const commitSchema = z
  .object({
    autoContinue: z.boolean().optional(),
    resumeInstruction: z.string().max(20_000).optional(),
  })
  .strict();

/** POST /api/native/v1/handoffs/:handoffId/commit — finalize + switch ownership. */
export async function POST(
  request: Request,
  context: { params: Promise<{ handoffId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { handoffId } = await context.params;
    await consumeNativeRateLimit(
      `handoff:${guard.ctx.device.id}`,
      NATIVE_RATE_LIMITS.handoffPerDevice.max,
      NATIVE_RATE_LIMITS.handoffPerDevice.windowSeconds,
    );
    const raw = await request.text();
    let body: unknown = {};
    if (raw.trim()) {
      try {
        body = JSON.parse(raw);
      } catch {
        return nativeError("invalid_request", "Invalid JSON body.", 400);
      }
    }
    const parsed = commitSchema.safeParse(body);
    if (!parsed.success) {
      return nativeError("invalid_request", "Invalid commit payload.", 400);
    }
    const result = await commitNativeHandoff(guard.ctx, handoffId, parsed.data);
    return nativeJson<HandoffCommitResponse>(result, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff-commit");
  }
}
