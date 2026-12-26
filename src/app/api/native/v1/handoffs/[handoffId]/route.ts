import type { HandoffSummary, HandoffManifest } from "@native-protocol";

import { getNativeHandoff } from "@/lib/native/handoffs";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/handoffs/:handoffId — handoff status + manifest. */
export async function GET(
  request: Request,
  context: { params: Promise<{ handoffId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { handoffId } = await context.params;
    const data = await getNativeHandoff(guard.ctx, handoffId);
    return nativeJson<{ handoff: HandoffSummary; manifest: HandoffManifest }>(data, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff");
  }
}
