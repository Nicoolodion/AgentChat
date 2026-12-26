import { AttachmentError, getAttachmentForUser } from "@/lib/attachments";
import { nativeError, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { safeDownloadFilename } from "@/lib/native/paths";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/native/v1/attachments/:attachmentId/download — decrypted attachment bytes. */
export async function GET(
  request: Request,
  context: { params: Promise<{ attachmentId: string }> },
) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  try {
    const { attachmentId } = await context.params;
    const { meta, bytes } = await getAttachmentForUser({
      userId: guard.ctx.auth.userId,
      userKey: guard.ctx.auth.userKey,
      attachmentId,
    });
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": meta.mimeType || "application/octet-stream",
        "Content-Length": String(bytes.length),
        "Content-Disposition": `attachment; filename="${safeDownloadFilename(meta.fileName)}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AttachmentError) {
      return nativeError(
        error.statusCode === 404 ? "not_found" : "invalid_request",
        error.message,
        error.statusCode,
      );
    }
    return toNativeErrorResponse(error, "native-attachment-download");
  }
}
