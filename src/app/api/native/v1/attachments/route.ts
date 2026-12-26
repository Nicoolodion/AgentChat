import type { NativeAttachmentUploadResponse } from "@native-protocol";
import {
  AttachmentError,
  attachmentLimits,
  saveAttachmentForUser,
} from "@/lib/attachments";
import { nativeError, nativeJson, requireNativeRequest, toNativeErrorResponse } from "@/lib/native/http";
import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "@/lib/native/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/native/v1/attachments (multipart, field "files" or "file")
 * Uses the same encrypted attachment pipeline as the web upload API.
 */
export async function POST(request: Request) {
  const guard = await requireNativeRequest(request);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;
  try {
    await consumeNativeRateLimit(
      `attachments:${ctx.device.id}`,
      NATIVE_RATE_LIMITS.uploadPerDevice.max,
      NATIVE_RATE_LIMITS.uploadPerDevice.windowSeconds,
    );
    const formData = await request.formData();
    let files = formData.getAll("files").filter((entry): entry is File => entry instanceof File);
    if (files.length === 0) {
      files = formData.getAll("file").filter((entry): entry is File => entry instanceof File);
    }
    if (files.length === 0) return nativeError("invalid_request", "No files uploaded.", 400);
    if (files.length > attachmentLimits.maxAttachmentsPerMessage) {
      return nativeError(
        "payload_too_large",
        `Upload up to ${attachmentLimits.maxAttachmentsPerMessage} files at once.`,
        400,
      );
    }
    let totalBytes = 0;
    for (const file of files) {
      if (file.size > attachmentLimits.maxFileSizeBytes) {
        return nativeError("payload_too_large", `File ${file.name} is too large.`, 413);
      }
      totalBytes += file.size;
      if (totalBytes > attachmentLimits.maxTotalUploadBytes) {
        return nativeError("payload_too_large", "Upload exceeds the total size limit.", 413);
      }
    }
    const attachments: NativeAttachmentUploadResponse[] = [];
    for (const file of files) {
      const bytes = Buffer.from(await file.arrayBuffer());
      const saved = await saveAttachmentForUser({
        userId: ctx.auth.userId,
        userKey: ctx.auth.userKey,
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        bytes,
      });
      attachments.push({
        id: saved.id,
        fileName: saved.fileName,
        mimeType: saved.mimeType,
        size: saved.size,
        kind: saved.kind,
        createdAt: saved.createdAt,
        expiresAt: saved.expiresAt,
        downloadUrl: `/api/native/v1/attachments/${saved.id}/download`,
      });
    }
    return nativeJson({ attachments }, 201);
  } catch (error) {
    if (error instanceof AttachmentError) {
      return toNativeErrorResponse(error, "native-attachment-upload");
    }
    return toNativeErrorResponse(error, "native-attachment-upload");
  }
}
