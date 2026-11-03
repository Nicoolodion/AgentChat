import { NextResponse } from "next/server";

import { AttachmentError, getAttachmentForUser } from "@/lib/attachments";
import { resolveAuthContext } from "@/lib/auth";
import { contentDispositionValue, resolveDownloadContent } from "@/lib/download-content";

export async function GET(
  request: Request,
  context: { params: Promise<{ attachmentId: string }> },
) {
  try {
    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { attachmentId } = await context.params;
    const { meta, bytes } = await getAttachmentForUser({
      userId: auth.userId,
      userKey: auth.userKey,
      attachmentId,
    });

    // The stored MIME type is the uploader's declaration and must never drive
    // rendering. Only inert, extension-allowlisted types render inline;
    // anything else (HTML, SVG, JS, XML, unknown) is forced to a download.
    const content = resolveDownloadContent(meta.fileName, true);

    return new NextResponse(bytes.buffer as ArrayBuffer, {
      headers: {
        "Content-Type": content.contentType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": contentDispositionValue(content.disposition, meta.fileName),
        "Cache-Control": "private, max-age=120",
        ...content.headers,
      },
    });
  } catch (error) {
    if (error instanceof AttachmentError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }

    console.error("[Attachment Read Route Error]", error);
    return NextResponse.json({ error: "Failed to read attachment." }, { status: 500 });
  }
}
