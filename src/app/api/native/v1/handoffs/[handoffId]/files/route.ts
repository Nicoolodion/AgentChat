import {
  getNativeHandoffFiles,
  openNativeHandoffDownload,
  parseHandoffRange,
  uploadNativeHandoffFile,
} from "@/lib/native/handoffs";
import { nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { safeDownloadFilename } from "@/lib/native/paths";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * PUT /api/native/v1/handoffs/:handoffId/files?path=<rel>
 * Raw streaming upload for a to_cloud handoff (manifest-listed paths only).
 */
export async function PUT(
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
    const url = new URL(request.url);
    const rawPath = url.searchParams.get("path");
    const result = await uploadNativeHandoffFile({
      ctx: guard.ctx,
      handoffId,
      rawPath,
      request,
    });
    return nativeJson(result, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff-upload");
  }
}

/**
 * GET /api/native/v1/handoffs/:handoffId/files?path=<rel>
 * With `path`: raw streaming download for a to_desktop handoff (range-capable).
 * Without `path`: manifest file list + current upload state.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ handoffId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { handoffId } = await context.params;
    const url = new URL(request.url);
    const rawPath = url.searchParams.get("path");
    if (!rawPath) {
      const data = await getNativeHandoffFiles(guard.ctx, handoffId);
      return nativeJson(data, 200);
    }
    const { upstream, file } = await openNativeHandoffDownload({
      ctx: guard.ctx,
      handoffId,
      rawPath,
      signal: request.signal,
      range: parseHandoffRange(request.headers.get("range")),
    });
    const headers = new Headers({
      "Content-Type": file.mimeType ?? "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="${safeDownloadFilename(file.path)}"`,
    });
    if (file.sha256) headers.set("X-Content-SHA256", file.sha256);
    for (const name of [
      "content-length",
      "content-range",
      "accept-ranges",
      "x-sandbox-file-size",
    ]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (error) {
    return toNativeErrorResponse(error, "native-handoff-download");
  }
}
