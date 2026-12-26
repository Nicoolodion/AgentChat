import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import {
  chatWriteBlockJson,
  getChatWriteBlock,
  type ChatOwnershipFields,
} from "@/lib/native/ownership";
import {
  applyCharacterEdits,
  createEmptyCharacterCard,
  parseCharacterCard,
  validateCharacterCard,
  type CharacterEdit,
} from "@/lib/character/card";
import {
  isValidCharacterPath,
  listCharacterFiles,
  readCharacterFile,
  sanitizeCharacterFileName,
  slugifyCharacterName,
  writeCharacterFile,
  type CharacterFileMeta,
} from "@/lib/character/store";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sessionId: string }> };

type AuthResult =
  | { ok: true; sessionId: string; chat: ChatOwnershipFields }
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

  return { ok: true, sessionId, chat: session.chat };
}

function json(data: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(data, init);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function splitFiles(files: CharacterFileMeta[]): {
  files: CharacterFileMeta[];
  invalidFiles: CharacterFileMeta[];
} {
  const invalidFiles = files.filter((file) => !file.valid);
  return {
    files: files.filter((file) => file.valid),
    invalidFiles,
  };
}

function isInvalidJsonError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("not valid JSON") ||
      error.message.includes("not a JSON object"))
  );
}

// ── Validation schemas ───────────────────────────────────────────────────────

const characterEditSchema = z.union([
  z.object({
    op: z.literal("set"),
    path: z.array(z.union([z.string(), z.number()])),
    value: z.unknown(),
  }),
  z.object({
    op: z.literal("insert"),
    path: z.array(z.union([z.string(), z.number()])),
    index: z.number(),
    value: z.unknown(),
  }),
  z.object({
    op: z.literal("remove"),
    path: z.array(z.union([z.string(), z.number()])),
    index: z.number(),
  }),
  z.object({
    op: z.literal("replace"),
    card: z.record(z.string(), z.unknown()),
  }),
]);

const putSchema = z.union([
  z.object({
    path: z.string().min(1).max(400),
    edits: z.array(characterEditSchema).min(1),
  }),
  z.object({
    path: z.string().min(1).max(400),
    card: z.record(z.string(), z.unknown()),
  }),
]);

const postSchema = z.object({
  name: z.string().min(1).max(120),
  fileName: z.string().min(1).max(120).optional(),
});

// ── Handlers ─────────────────────────────────────────────────────────────────

/**
 * GET /api/agent/sessions/:sessionId/character
 * GET /api/agent/sessions/:sessionId/character?path=output/foo.json
 *
 * Lists character card files and, when `path` is supplied, returns the parsed
 * card plus its health report. `selected` is null for the list-only response.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const files = await listCharacterFiles(sessionId);
    const listed = splitFiles(files);
    const { searchParams } = new URL(request.url);
    const requestedPath = searchParams.get("path");

    if (!requestedPath) {
      return json({ ...listed, selected: null });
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
          {
            error: "Character file is not valid JSON.",
            ...listed,
            selected: null,
          },
          { status: 422 }
        );
      }
      console.error("[Character GET Read Error]", error);
      return json(
        { error: "Character file could not be read.", ...listed, selected: null },
        { status: 404 }
      );
    }

    return json({
      ...listed,
      selected: {
        path: loaded.path,
        card: loaded.card,
        health: loaded.health,
        modifiedAt: loaded.modifiedAt,
      },
    });
  } catch (error) {
    console.error("[Character GET Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PUT /api/agent/sessions/:sessionId/character
 * Body: { path, edits } | { path, card }
 */
export async function PUT(request: Request, context: RouteContext) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId, chat } = authResult;
    const ownershipBlock = await getChatWriteBlock(chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    const body = await request.json().catch(() => null);
    const parsed = putSchema.safeParse(body);
    if (!parsed.success) {
      return json({ error: "Invalid request body" }, { status: 400 });
    }

    const filePath = parsed.data.path;
    if (!isValidCharacterPath(filePath)) {
      return json({ error: "Invalid path" }, { status: 400 });
    }

    let current;
    try {
      current = await readCharacterFile(sessionId, filePath);
    } catch (error) {
      if (isInvalidJsonError(error)) {
        return json(
          { error: "Character file is not valid JSON." },
          { status: 422 }
        );
      }
      console.error("[Character PUT Read Error]", error);
      return json(
        { error: "Character file could not be read." },
        { status: 404 }
      );
    }

    let updated: Record<string, unknown>;
    if ("card" in parsed.data) {
      updated = structuredClone(parsed.data.card);
    } else {
      updated = applyCharacterEdits(
        current.raw,
        parsed.data.edits as CharacterEdit[]
      );
    }

    await writeCharacterFile(
      sessionId,
      filePath,
      JSON.stringify(updated, null, 3)
    );

    let modifiedAt = new Date().toISOString();
    try {
      const reloaded = await readCharacterFile(sessionId, filePath);
      modifiedAt = reloaded.modifiedAt;
    } catch {
      // The write succeeded; keep the local timestamp if the read-back races.
    }

    return json({
      selected: {
        path: filePath,
        card: parseCharacterCard(updated),
        health: validateCharacterCard(updated),
        modifiedAt,
      },
    });
  } catch (error) {
    console.error("[Character PUT Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/agent/sessions/:sessionId/character
 * Body: { name, fileName? } — creates a new empty card.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId, chat } = authResult;
    const ownershipBlock = await getChatWriteBlock(chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    const body = await request.json().catch(() => null);
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      return json({ error: "Invalid request body" }, { status: 400 });
    }

    const { name } = parsed.data;
    const baseName = parsed.data.fileName
      ? sanitizeCharacterFileName(parsed.data.fileName)
      : `${slugifyCharacterName(name)}.json`;

    const existing = await listCharacterFiles(sessionId);
    const usedNames = new Set(existing.map((file) => file.name.toLowerCase()));

    let finalName = baseName;
    let counter = 1;
    while (usedNames.has(finalName.toLowerCase())) {
      counter += 1;
      finalName = baseName.replace(/\.json$/i, `-${counter}.json`);
    }

    const filePath = `output/${finalName}`;
    const empty = createEmptyCharacterCard(name);
    await writeCharacterFile(
      sessionId,
      filePath,
      JSON.stringify(empty, null, 3)
    );

    return json(
      {
        selected: {
          path: filePath,
          card: parseCharacterCard(empty),
          health: validateCharacterCard(empty),
          modifiedAt: new Date().toISOString(),
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("[Character POST Error]", error);
    return json({ error: "Internal server error" }, { status: 500 });
  }
}
