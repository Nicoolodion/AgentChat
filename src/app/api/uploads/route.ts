import { NextResponse } from "next/server";

import {
  AttachmentError,
  attachmentLimits,
  saveAttachmentForUser,
} from "@/lib/attachments";
import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { env } from "@/lib/env";
import { requestIp } from "@/lib/http";
import { enforceRateLimit } from "@/lib/rate-limit";

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rateKey = `uploads:${auth.userId || requestIp(request)}`;
    const rate = await enforceRateLimit(
      rateKey,
      env.RATE_LIMIT_MAX_REQUESTS,
      env.RATE_LIMIT_WINDOW_SECONDS,
    );
    if (!rate.ok) {
      return NextResponse.json(
        { error: "Rate limit exceeded" },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
      );
    }

    const formData = await request.formData();
    const files = formData
      .getAll("files")
      .filter((entry): entry is File => entry instanceof File);

    if (files.length === 0) {
      return NextResponse.json({ error: "No files uploaded." }, { status: 400 });
    }

    if (files.length > attachmentLimits.maxAttachmentsPerMessage) {
      return NextResponse.json(
        { error: `Upload up to ${attachmentLimits.maxAttachmentsPerMessage} files at once.` },
        { status: 400 },
      );
    }

    // Validate declared sizes before reading any bytes, so an oversize part is
    // rejected without being materialized and the aggregate cap is enforced.
    let totalBytes = 0;
    for (const file of files) {
      if (file.size > attachmentLimits.maxFileSizeBytes) {
        return NextResponse.json(
          { error: `File ${file.name} exceeds ${Math.round(attachmentLimits.maxFileSizeBytes / (1024 * 1024))} MB.` },
          { status: 413 },
        );
      }

      totalBytes += file.size;
      if (totalBytes > attachmentLimits.maxTotalUploadBytes) {
        return NextResponse.json(
          { error: `Upload exceeds ${Math.round(attachmentLimits.maxTotalUploadBytes / (1024 * 1024))} MB total.` },
          { status: 413 },
        );
      }
    }

    // Save one file at a time so only a single payload is held in memory.
    const uploaded = [];

    for (const file of files) {
      const bytes = Buffer.from(await file.arrayBuffer());

      const saved = await saveAttachmentForUser({
        userId: auth.userId,
        userKey: auth.userKey,
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        bytes,
      });

      uploaded.push(saved);
    }

    return NextResponse.json({ attachments: uploaded }, { status: 201 });
  } catch (error) {
    if (error instanceof AttachmentError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }

    console.error("[Upload Route Error]", error);
    return NextResponse.json({ error: "Failed to upload files." }, { status: 500 });
  }
}
