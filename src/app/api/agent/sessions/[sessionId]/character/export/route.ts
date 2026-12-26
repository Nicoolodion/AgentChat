import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  exportCharacterPng,
  findCharacterAvatar,
  isValidCharacterPath,
  readCharacterFile,
  slugifyCharacterName,
} from "@/lib/character/store";
import { isPngBuffer } from "@/lib/character/png";
import { contentDispositionValue } from "@/lib/download-content";

export const runtime = "nodejs";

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
    include: { chat: { select: { nativeStaging: true } } },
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

  return { ok: true, sessionId };
}

function json(data: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(data, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isInvalidJsonError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("not valid JSON") ||
      error.message.includes("not a JSON object"))
  );
}

function pathStem(filePath: string): string {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "character";
  return base.replace(/\.json$/i, "") || "character";
}

function downloadName(name: string, filePath: string, extension: string): string {
  const source = name && name !== "Unnamed" ? name : pathStem(filePath);
  return `${slugifyCharacterName(source)}.${extension}`;
}

function attachment(filename: string): string {
  return contentDispositionValue("attachment", filename);
}

const PLACEHOLDER_SIZE = 512;

async function buildPlaceholderAvatar(name: string): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(PLACEHOLDER_SIZE, PLACEHOLDER_SIZE);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#181a20";
  ctx.fillRect(0, 0, PLACEHOLDER_SIZE, PLACEHOLDER_SIZE);

  const initial =
    Array.from((name || "").trim())[0]?.toUpperCase() ?? "?";

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#e6e8ef";
  ctx.font = "bold 220px sans-serif";
  ctx.fillText(initial, PLACEHOLDER_SIZE / 2, PLACEHOLDER_SIZE / 2 - 20);

  const label = (name || "Unnamed").trim().slice(0, 40);
  if (label) {
    ctx.fillStyle = "#9aa0ad";
    ctx.font = "600 30px sans-serif";
    ctx.fillText(label, PLACEHOLDER_SIZE / 2, PLACEHOLDER_SIZE - 96);
  }

  return canvas.toBuffer("image/png");
}

/**
 * GET /api/agent/sessions/:sessionId/character/export?path=output/foo.json&format=json|png
 *
 * Streams the raw card JSON or a PNG with the card embedded in a `chara`/`ccv3`
 * text chunk. Both responses are direct downloads (no JSON wrapper).
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const { searchParams } = new URL(request.url);
    const requestedPath = searchParams.get("path");
    const format = (searchParams.get("format") ?? "json").toLowerCase();

    if (format !== "json" && format !== "png") {
      return json(
        { error: "Unsupported format. Use `json` or `png`." },
        { status: 400 }
      );
    }
    if (!requestedPath) {
      return json({ error: "Missing `path` query parameter." }, { status: 400 });
    }
    if (!isValidCharacterPath(requestedPath)) {
      return json({ error: "Invalid path" }, { status: 400 });
    }

    let loaded;
    try {
      loaded = await readCharacterFile(sessionId, requestedPath);
    } catch (error) {
      if (isInvalidJsonError(error)) {
        return json(
          { error: "Character file is not valid JSON." },
          { status: 422 }
        );
      }
      console.error("[Character Export Read Error]", error);
      return json(
        { error: "Character file could not be read." },
        { status: 404 }
      );
    }

    if (format === "json") {
      return new Response(loaded.text, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": attachment(
            downloadName(loaded.card.name, requestedPath, "json")
          ),
          "Cache-Control": "no-store",
        },
      });
    }

    const avatar = await findCharacterAvatar(sessionId, requestedPath);
    let basePng: Buffer | undefined;
    if (avatar && isPngBuffer(avatar)) {
      basePng = avatar;
    } else {
      basePng = await buildPlaceholderAvatar(loaded.card.name).catch(
        (error: unknown) => {
          console.error("[Character Export Placeholder Error]", error);
          return undefined;
        }
      );
    }

    let png: Buffer;
    try {
      png = await exportCharacterPng(sessionId, requestedPath, basePng);
    } catch (error) {
      // A broken avatar (or a canvas-less environment) still has to produce a
      // valid download; the lib builds a solid placeholder when none is given.
      console.error("[Character Export PNG Error]", error);
      if (basePng) {
        png = await exportCharacterPng(sessionId, requestedPath);
      } else {
        return json(
          { error: "Character PNG could not be generated." },
          { status: 500 }
        );
      }
    }

    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": attachment(
          downloadName(loaded.card.name, requestedPath, "png")
        ),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[Character Export Route Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}
