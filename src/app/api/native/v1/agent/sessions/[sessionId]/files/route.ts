import { NativeApiError, type NativeArtifactInfo } from "@native-protocol";
import { prisma } from "@/lib/prisma";
import { sandboxFileManifest } from "@/lib/agent/sandbox";
import { getChatWriteBlock } from "@/lib/native/ownership";
import { toNativeArtifact } from "@/lib/native/cloud-mode";
import { nativeError, nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/agent/sessions/:sessionId/files — workspace manifest + artifacts. */
export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { sessionId } = await context.params;
    const session = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      include: { chat: true, artifacts: { orderBy: { createdAt: "asc" } } },
    });
    if (!session || session.userId !== guard.ctx.auth.userId) {
      return nativeError("session_not_found", "Session not found.", 404);
    }
    const block = await getChatWriteBlock(session.chat);
    if (block) throw new NativeApiError(block.code, block.message, block.status, { details: block.details });

    let files: Array<{
      path: string;
      size: number;
      mimeType?: string;
      sha256?: string;
      modifiedAt?: string;
    }> = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      const manifest = await sandboxFileManifest(sessionId, { maxFiles: 5000 });
      files = manifest.files.map((file) => ({
        path: file.path,
        size: file.size,
        ...(file.mime_type ? { mimeType: file.mime_type } : {}),
        sha256: file.sha256,
        modifiedAt: file.modified_at,
      }));
      totalBytes = manifest.total_bytes;
      truncated = manifest.truncated;
    } catch {
      files = [];
    }
    const artifacts: NativeArtifactInfo[] = session.artifacts.map(toNativeArtifact);
    return nativeJson({ files, totalBytes, truncated, artifacts }, 200);
  } catch (error) {
    return toNativeErrorResponse(error, "native-agent-files");
  }
}
