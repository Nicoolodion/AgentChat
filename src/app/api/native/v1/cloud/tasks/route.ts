import { z } from "zod";

import type { CloudTaskCreateResponse } from "@native-protocol";
import { getNativeSettings, reloadAppSettings } from "@/lib/app-settings";

import {
  createNativeCloudTask,
  listNativeCloudTasks,
} from "@/lib/native/cloud-tasks";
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

const createSchema = z
  .object({
    parentLocalChatId: z.string().min(1).max(200),
    prompt: z.string().min(1).max(100_000),
    attachmentIds: z.array(z.string().min(8).max(128)).max(1000).optional(),
    model: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
    wakeOnComplete: z.boolean().optional(),
  })
  .strict();

/** GET /api/native/v1/cloud/tasks?parentLocalChatId= — this device's tasks. */
export async function GET(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;

  try {
    await reloadAppSettings();
    const url = new URL(request.url);
    const parentLocalChatId = url.searchParams.get("parentLocalChatId") ?? undefined;
    const tasks = await listNativeCloudTasks({
      ctx: guard.ctx,
      parentLocalChatId: parentLocalChatId || undefined,
    });
    return nativeJson({ tasks }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-tasks");
  }
}

/** POST /api/native/v1/cloud/tasks — enqueue a headless cloud task. */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    await reloadAppSettings();
    const settings = getNativeSettings();
    if (!settings.cloudTasks.enabled) {
      return nativeError("task_disabled", "Cloud tasks are disabled.", 403);
    }
    const parsed = createSchema.safeParse(await readNativeJson(request, 256 * 1024));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return nativeError(
        "invalid_request",
        issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid cloud task request.",
        400,
      );
    }
    await consumeNativeRateLimit(
      `cloud-tasks:${ctx.device.id}`,
      NATIVE_RATE_LIMITS.cloudTaskPerDevice.max,
      NATIVE_RATE_LIMITS.cloudTaskPerDevice.windowSeconds,
    );
    const task = await createNativeCloudTask({ ctx, request: parsed.data });
    return nativeJson<CloudTaskCreateResponse>({ task }, 202);
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-task-create");
  }
}
