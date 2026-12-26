import { NativeApiError } from "@native-protocol";
import { sandboxFileStreamDownload } from "@/lib/agent/sandbox";

import { requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { normalizeWorkspacePath, safeDownloadFilename } from "@/lib/native/paths";
import { findStagingWorkspace } from "@/lib/native/staging";
import { mapSandboxError } from "@/lib/native/staging-files";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseRangeHeader(header: string | null): { start?: number; end?: number } | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  return {
    ...(match[1] ? { start: Number.parseInt(match[1], 10) } : {}),
    ...(match[2] ? { end: Number.parseInt(match[2], 10) } : {}),
  };
}

/**
 * GET /api/native/v1/cloud/workspaces/:localChatId/files/download?path=<rel>
 * Raw streaming download from the staging workspace (single-range resume).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ localChatId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  try {
    const { localChatId } = await context.params;
    const url = new URL(request.url);
    const relPath = normalizeWorkspacePath(url.searchParams.get("path"), "path");
    const staging = await findStagingWorkspace({
      userId: ctx.auth.userId,
      deviceId: ctx.device.id,
      localChatId,
    });
    if (!staging) {
      throw new NativeApiError("not_found", "Staging workspace not found.", 404);
    }
    const range = parseRangeHeader(request.headers.get("range"));
    let upstream: Response;
    try {
      upstream = await sandboxFileStreamDownload(staging.sessionId, relPath, {
        signal: request.signal,
        timeoutMs: 60_000,
        ...(range ? { range } : {}),
      });
    } catch (error) {
      throw mapSandboxError(error, "Cloud file download failed.");
    }

    const headers = new Headers({
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="${safeDownloadFilename(relPath)}"`,
    });
    for (const name of ["content-length", "content-range", "accept-ranges", "x-sandbox-file-size"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (error) {
    return toNativeErrorResponse(mapSandboxError(error, "Cloud file download failed."), "native-staging-download");
  }
}
