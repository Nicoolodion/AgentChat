import { type NextRequest } from "next/server";

import { sandboxFileStreamDownload, SandboxError } from "@/lib/agent/sandbox";

import { findNativeTaskArtifact } from "@/lib/native/cloud-tasks";
import { requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { NativeApiError } from "@native-protocol";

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
 * GET /api/native/v1/cloud/tasks/:taskId/artifacts/*name
 * Raw streaming download of a cloud-task artifact (fileName or storagePath).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ taskId: string; name: string[] }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { taskId, name } = await context.params;
    const artifact = await findNativeTaskArtifact({
      ctx: guard.ctx,
      taskId,
      name: (name ?? []).join("/"),
    });
    const range = parseRangeHeader(request.headers.get("range"));
    let upstream: Response;
    try {
      upstream = await sandboxFileStreamDownload(artifact.sessionId, artifact.storagePath, {
        signal: request.signal,
        timeoutMs: 60_000,
        ...(range ? { range } : {}),
      });
    } catch (error) {
      if (error instanceof SandboxError && error.statusCode === 404) {
        throw new NativeApiError("not_found", "Artifact file is no longer available.", 404);
      }
      throw error;
    }
    const headers = new Headers({
      "Content-Type": artifact.mimeType || "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
    });
    for (const name of ["content-length", "content-range", "accept-ranges", "x-sandbox-file-size"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (error) {
    return toNativeErrorResponse(error, "native-cloud-task-artifact");
  }
}
