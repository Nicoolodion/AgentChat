import type { HandoffSummary } from "@native-protocol";

import { abortNativeHandoff } from "@/lib/native/handoffs";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST /api/native/v1/handoffs/:handoffId/abort — cancel an in-flight transfer. */
export async function POST(
  request: Request,
  context: { params: Promise<{ handoffId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { handoffId } = await context.params;
    const handoff = await abortNativeHandoff(guard.ctx, handoffId);
    return nativeJson<{ handoff: HandoffSummary }>({ handoff }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff-abort");
  }
}
