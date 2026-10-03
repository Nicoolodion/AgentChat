import { NextResponse } from "next/server";
import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { prisma } from "@/lib/prisma";
import {
  applyCharacterEdits,
  createEmptyCharacterCard,
  parseCharacterCard,
  type CharacterEdit,
} from "@/lib/character/card";
import {
  sandboxFileList,
  sandboxFileRead,
  sandboxFileWrite,
} from "@/lib/agent/sandbox";
import {
  createHostWorkspace,
  listHostWorkspaceFiles,
  resolveHostWorkspaceFile,
} from "@/lib/agent/workspace";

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
  });
  if (!session) {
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

// ── File helpers ─────────────────────────────────────────────────────────────

type CharacterFile = {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
};

function isJsonFile(name: string): boolean {
  return name.toLowerCase().endsWith(".json");
}

function isValidCharacterPath(filePath: string): boolean {
  if (!filePath.startsWith("output/")) return false;
  if (!filePath.toLowerCase().endsWith(".json")) return false;
  if (filePath.includes("..")) return false;
  return true;
}

function toRelativeOutputPath(
  sessionId: string,
  entryPath: string,
  name: string
): string {
  const marker = `/${sessionId}/`;
  const index = entryPath.indexOf(marker);
  if (index >= 0) {
    const rel = entryPath.slice(index + marker.length);
    if (rel) return rel;
  }
  return `output/${name}`;
}

async function listCharacterFiles(
  sessionId: string
): Promise<CharacterFile[]> {
  try {
    const entries = await sandboxFileList(sessionId, "/output");
    return entries
      .filter((entry) => !entry.is_directory && isJsonFile(entry.name))
      .map((entry) => ({
        path: toRelativeOutputPath(sessionId, entry.path, entry.name),
        name: entry.name,
        size: entry.size,
        modifiedAt: entry.modified_at,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    // Sandbox unreachable — best-effort host fallback for offline sessions.
    await createHostWorkspace(sessionId).catch(() => undefined);
    const files = await listHostWorkspaceFiles(sessionId, "/output").catch(
      () => []
    );
    return files
      .filter((file) => !file.isDirectory && isJsonFile(file.name))
      .map((file) => ({
        path: file.path,
        name: file.name,
        size: file.size,
        modifiedAt: file.modifiedAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

async function readCharacterFile(
  sessionId: string,
  filePath: string
): Promise<string> {
  try {
    const result = await sandboxFileRead(sessionId, filePath, "utf8");
    return result.content;
  } catch {
    return await readFile(resolveHostWorkspaceFile(sessionId, filePath), "utf8");
  }
}

async function writeCharacterFile(
  sessionId: string,
  filePath: string,
  text: string
): Promise<void> {
  try {
    await sandboxFileWrite(sessionId, filePath, text, "utf8");
  } catch {
    const hostPath = resolveHostWorkspaceFile(sessionId, filePath);
    await mkdir(path.dirname(hostPath), { recursive: true });
    await writeFile(hostPath, text, "utf8");
  }
}

function sanitizeFileName(input: string): string {
  let name = input
    .replace(/[/\\]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!name) return "character.json";
  if (name.length > 115) name = name.slice(0, 115);
  if (!name.toLowerCase().endsWith(".json")) name += ".json";
  return name;
}

function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "character"}.json`;
}

function emptyCardResponse(empty: Record<string, unknown>) {
  return parseCharacterCard(empty);
}

// ── Handlers ─────────────────────────────────────────────────────────────────

export async function GET(request: Request, context: RouteContext) {
  try {
    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const files = await listCharacterFiles(sessionId);
    const { searchParams } = new URL(request.url);
    const requestedPath = searchParams.get("path");

    if (!requestedPath) {
      return NextResponse.json({ files, selected: null });
    }

    if (!isValidCharacterPath(requestedPath)) {
      return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    }

    let text: string;
    try {
      text = await readCharacterFile(sessionId, requestedPath);
    } catch (error) {
      console.error("[Character GET Read Error]", error);
      return NextResponse.json(
        { error: "Character file could not be read.", files, selected: null },
        { status: 404 }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return NextResponse.json(
        {
          error: "Character file is not valid JSON.",
          files,
          selected: null,
        },
        { status: 422 }
      );
    }

    return NextResponse.json({
      files,
      selected: { path: requestedPath, card: parseCharacterCard(parsed) },
    });
  } catch (error) {
    console.error("[Character GET Error]", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PUT(request: Request, context: RouteContext) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const body = await request.json().catch(() => null);
    const parsed = putSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    const filePath = parsed.data.path;
    if (!isValidCharacterPath(filePath)) {
      return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    }

    let raw: Record<string, unknown>;
    try {
      const text = await readCharacterFile(sessionId, filePath);
      const json = JSON.parse(text);
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        throw new Error("Character file is not a JSON object.");
      }
      raw = json as Record<string, unknown>;
    } catch (error) {
      console.error("[Character PUT Read Error]", error);
      return NextResponse.json(
        { error: "Character file is not valid JSON." },
        { status: 422 }
      );
    }

    let updated: Record<string, unknown>;
    if ("card" in parsed.data) {
      updated = structuredClone(parsed.data.card);
    } else {
      updated = applyCharacterEdits(
        raw,
        parsed.data.edits as CharacterEdit[]
      );
    }

    await writeCharacterFile(
      sessionId,
      filePath,
      JSON.stringify(updated, null, 3)
    );

    return NextResponse.json({
      selected: { path: filePath, card: parseCharacterCard(updated) },
    });
  } catch (error) {
    console.error("[Character PUT Error]", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const authResult = await authorize(request, context);
    if (!authResult.ok) return authResult.response;
    const { sessionId } = authResult;

    const body = await request.json().catch(() => null);
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    const { name } = parsed.data;
    const baseName = parsed.data.fileName
      ? sanitizeFileName(parsed.data.fileName)
      : slugifyName(name);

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

    return NextResponse.json(
      { selected: { path: filePath, card: emptyCardResponse(empty) } },
      { status: 201 }
    );
  } catch (error) {
    console.error("[Character POST Error]", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
