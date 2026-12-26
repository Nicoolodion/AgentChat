import type { CloudTaskSummary } from "@native-protocol";

import { getNativeCloudTask } from "@/lib/native/cloud-tasks";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/cloud/tasks/:taskId — task status summary. */
export async function GET(
  request: Request,
  context: { params: Promise<{ taskId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { taskId } = await context.params;
    const task = await getNativeCloudTask({ ctx: guard.ctx, taskId });
    return nativeJson<{ task: CloudTaskSummary }>({ task }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-task");
  }
}
