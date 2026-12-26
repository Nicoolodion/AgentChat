import { NativeApiError } from "@native-protocol";
import { prisma } from "@/lib/prisma";
import { sandboxFileStreamDownload, SandboxError } from "@/lib/agent/sandbox";
import { normalizeWorkspacePath, safeDownloadFilename } from "@/lib/native/paths";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { nativeError, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseRange(header: string | null): { start?: number; end?: number } | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  return {
    ...(match[1] ? { start: Number.parseInt(match[1], 10) } : {}),
    ...(match[2] ? { end: Number.parseInt(match[2], 10) } : {}),
  };
}

/** GET /api/native/v1/agent/sessions/:sessionId/files/download?path= */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { sessionId } = await context.params;
    const url = new URL(request.url);
    const relPath = normalizeWorkspacePath(url.searchParams.get("path"), "path");
    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: true },
    });
    if (!session || session.userId !== guard.ctx.auth.userId) {
      return nativeError("session_not_found", "Session not found.", 404);
    }
    const block = await getChatWriteBlock(session.chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });

    let upstream: Response;
    try {
      upstream = await sandboxFileStreamDownload(sessionId, relPath, {
        signal: request.signal,
        timeoutMs: 60_000,
        range: parseRange(request.headers.get("range")),
      });
    } catch (error) {
      if (error instanceof SandboxError && error.statusCode === 404) {
        return nativeError("not_found", "File not found.", 404);
      }
      if (error instanceof SandboxError && error.statusCode === 416) {
        return nativeError("invalid_request", "Requested range not satisfiable.", 416);
      }
      throw error;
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
    return toNativeErrorResponse(error, "native-agent-file-download");
  }
}
