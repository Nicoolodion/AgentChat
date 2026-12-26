import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";
import { importCharacterFile } from "@/lib/character/store";

export const runtime = "nodejs";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
// Allow for multipart boundaries/headers so a 16 MB file is not rejected by
// the coarse Content-Length guard before the exact size check runs.
const MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + 1024 * 1024;
// Base64 inflates a 16 MB payload by ~4/3, so JSON imports need a larger
// coarse cap; the decoded buffer is still checked against MAX_UPLOAD_BYTES.
const MAX_JSON_REQUEST_BYTES =
  Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 1024 * 1024;

type RouteContext = { params: Promise<{ sessionId: string }> };

type AuthResult =
  | { ok: true; sessionId: string }
  | { ok: false; response: NextResponse };

async function authorize(
  request: Request,
  context: RouteContext
): Promise<AuthResult> {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  const { sessionId } = await context.params;
  const session = await prisma.agentSession.findUnique({
    where: { id: sessionId },
    include: { chat: true },
  });
  if (!session || !session.chat || session.chat.nativeStaging) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Session not found" },
        { status: 404 }
      ),
    };
  }
  if (session.userId !== auth.userId) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Access denied" }, { status: 403 }),
    };
  }

  const ownershipBlock = await getChatWriteBlock(session.chat);
  if (ownershipBlock) return { ok: false, response: chatWriteBlockJson(ownershipBlock) };

  return { ok: true, sessionId };
}

function json(data: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(data, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isFile(value: FormDataEntryValue | null): value is File {
  return typeof File !== "undefined" && value instanceof File;
}

function mapImportError(error: unknown): { status: number; message: string } {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("not valid JSON")) {
    return { status: 422, message: "File is not valid JSON." };
  }
  if (message.includes("PNG does not contain")) {
    return {
      status: 422,
      message: "PNG does not contain an embedded character card.",
    };
  }
  if (
    message.includes("not a character card") ||
    message.includes("does not contain a character card")
  ) {
    return { status: 422, message: "File does not contain a character card." };
  }
  if (message.includes("Invalid character file path")) {
    return { status: 400, message: "Invalid file name." };
  }
  return { status: 500, message: "Failed to import character file." };
}

const jsonImportSchema = z.object({
  fileName: z.string().min(1).max(400).optional(),
  dataBase64: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
});

/**
 * POST /api/agent/sessions/:sessionId/character/import
 *
 * Accepts either multipart/form-data with a `file` field (preferred) or JSON
 * `{ fileName?, dataBase64?, text? }`. PNG files are read for an embedded
 * `chara`/`ccv3` card chunk; JSON files are imported directly.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const contentType = request.headers.get("content-type") ?? "";
    const isMultipart = contentType
      .toLowerCase()
      .includes("multipart/form-data");
    const maxRequestBytes = isMultipart
      ? MAX_REQUEST_BYTES
      : MAX_JSON_REQUEST_BYTES;

    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > maxRequestBytes) {
      return json(
        { error: "File is too large. Maximum upload size is 16 MB." },
        { status: 413 }
      );
    }

    let fileName = "character.json";
    let data: Buffer | string;

    if (isMultipart) {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return json({ error: "Invalid multipart body." }, { status: 400 });
      }

      const file = form.get("file");
      if (!isFile(file)) {
        return json(
          { error: "Missing multipart `file` field." },
          { status: 400 }
        );
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        return json(
          { error: "File is too large. Maximum upload size is 16 MB." },
          { status: 413 }
        );
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      if (buffer.length > MAX_UPLOAD_BYTES) {
        return json(
          { error: "File is too large. Maximum upload size is 16 MB." },
          { status: 413 }
        );
      }

      fileName = file.name || fileName;
      data = buffer;
    } else {
      const body = await request.json().catch(() => null);
      const parsed = jsonImportSchema.safeParse(body);
      if (!parsed.success) {
        return json({ error: "Invalid request body" }, { status: 400 });
      }
      if (!parsed.data.dataBase64 && !parsed.data.text) {
        return json(
          { error: "Provide `file`, `dataBase64`, or `text`." },
          { status: 400 }
        );
      }

      fileName = parsed.data.fileName
        ? parsed.data.fileName
        : "character.json";

      if (parsed.data.dataBase64) {
        const buffer = Buffer.from(parsed.data.dataBase64, "base64");
        if (buffer.length === 0) {
          return json({ error: "Invalid base64 payload." }, { status: 400 });
        }
        if (buffer.length > MAX_UPLOAD_BYTES) {
          return json(
            { error: "File is too large. Maximum upload size is 16 MB." },
            { status: 413 }
          );
        }
        data = buffer;
      } else {
        data = parsed.data.text as string;
        if (Buffer.byteLength(data, "utf8") > MAX_UPLOAD_BYTES) {
          return json(
            { error: "File is too large. Maximum upload size is 16 MB." },
            { status: 413 }
          );
        }
      }
    }

    let loaded;
    try {
      loaded = await importCharacterFile(
        sessionId,
        fileName.slice(0, 400),
        data
      );
    } catch (error) {
      const mapped = mapImportError(error);
      if (mapped.status === 500) {
        console.error("[Character Import Error]", error);
      }
      return json({ error: mapped.message }, { status: mapped.status });
    }

    return json(
      {
        selected: {
          path: loaded.path,
          card: loaded.card,
          health: loaded.health,
          modifiedAt: loaded.modifiedAt,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("[Character Import Route Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}
