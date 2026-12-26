import { z } from "zod";

import { NativeApiError, type CloudToolExecuteResponse } from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";

import { executeNativeCloudTool } from "@/lib/native/cloud-tools";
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

const executeSchema = z
  .object({
    localChatId: z.string().min(1).max(200),
    tool: z.string().min(1).max(120),
    args: z.record(z.string(), z.unknown()),
    model: z.string().max(200).optional(),
    toolCallId: z.string().max(200).optional(),
  })
  .strict();

/**
 * POST /api/native/v1/cloud/tools/execute
 * Runs one cloud tool (name with or without `cloud_`) in the hidden staging
 * workspace for `localChatId`, persisting the tool call/artifacts.
 */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    await reloadAppSettings();
    const settings = getNativeSettings();
    if (!settings.cloudTools.enabled) {
      return nativeError("tool_not_allowed", "Cloud tools are disabled.", 403);
    }

    const parsed = executeSchema.safeParse(await readNativeJson(request, 4 * 1024 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid cloud tool request.",
        400,
      );
    }

    await consumeNativeRateLimit(
      `cloud-tools:${ctx.device.id}`,
      NATIVE_RATE_LIMITS.cloudToolPerDevice.max,
      NATIVE_RATE_LIMITS.cloudToolPerDevice.windowSeconds,
    );

    const result = await executeNativeCloudTool({
      ctx,
      localChatId: parsed.data.localChatId,
      tool: parsed.data.tool,
      args: parsed.data.args,
      model: parsed.data.model,
      signal: request.signal,
    });
    return nativeJson<CloudToolExecuteResponse>(result, 200);
  } catch (error) {
    if (error instanceof NativeApiError) {
      return toNativeErrorResponse(error, "native-cloud-tool-execute");
    }
    return toNativeErrorResponse(error, "native-cloud-tool-execute");
  }
}
