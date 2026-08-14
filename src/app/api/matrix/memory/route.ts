/**
 * Memory file read/write for the admin UI.
 *   GET  /api/matrix/memory?file=personality|projects|facts  → { content }
 *   PUT  /api/matrix/memory  body { file, content }            → { ok }
 * Cookie-authed. Only active when Matrix is configured.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { isConfigured } from "@/lib/matrix/client";
import {
  readFacts,
  readPersonality,
  readProjects,
  writePersonality,
  appendProjectNote,
  appendFact,
  logAction,
} from "@/lib/matrix/memory";
import { writeTextFileAtomic, matrixDir } from "@/lib/matrix/store";

const FILES = ["personality", "projects", "facts"] as const;
type MemoryFile = (typeof FILES)[number];

function isMemoryFile(v: string): v is MemoryFile {
  return (FILES as readonly string[]).includes(v);
}

async function readMemory(file: MemoryFile): Promise<string> {
  if (file === "personality") return readPersonality();
  if (file === "projects") return readProjects();
  return readFacts();
}

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const file = new URL(request.url).searchParams.get("file") ?? "personality";
  if (!isMemoryFile(file)) return NextResponse.json({ error: "Invalid file" }, { status: 400 });
  return NextResponse.json({ file, content: await readMemory(file) });
}

const putSchema = z.object({
  file: z.enum(FILES),
  content: z.string().max(200_000),
  append: z.boolean().optional(),
});

export async function PUT(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  const { file, content, append } = parsed.data;

  if (append) {
    if (file === "projects") await appendProjectNote(content);
    else if (file === "facts") await appendFact(content);
    else await writeTextFileAtomic(matrixDir("personality.md"), content);
  } else {
    // Personality has a dedicated writer (seeded default on empty); projects +
    // facts are plain markdown writes.
    if (file === "personality") await writePersonality(content);
    else await writeTextFileAtomic(matrixDir(file === "projects" ? "projects.md" : "facts.md"), content);
  }
  await logAction(`[memory] edited ${file} via admin UI`).catch(() => undefined);
  return NextResponse.json({ ok: true, content: await readMemory(file) });
}
