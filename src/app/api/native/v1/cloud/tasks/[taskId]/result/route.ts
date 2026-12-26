import type { CloudTaskResultResponse } from "@native-protocol";

import { getNativeCloudTaskResult } from "@/lib/native/cloud-tasks";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/native/v1/cloud/tasks/:taskId/result
 * Final assistant content, usage, and artifact download links.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { taskId } = await context.params;
    const result = await getNativeCloudTaskResult({ ctx: guard.ctx, taskId });
    return nativeJson<CloudTaskResultResponse>(result, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-task-result");
  }
}
