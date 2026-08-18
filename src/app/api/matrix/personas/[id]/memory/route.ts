/**
 * GET  /api/matrix/personas/[id]/memory?type=memories|storage&storage=temporary|permanent&path=.
 *   - type=memories: list/read knowledge entries (never expire)
 *   - type=storage: list/read files (temporary or permanent)
 * POST /api/matrix/personas/[id]/memory — write {path, content, type, storage}
 * DELETE /api/matrix/personas/[id]/memory?path=x&type=memories|storage&storage=temporary|permanent
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { getPersona } from "@/lib/matrix/personas";
import {
  personaMemoryRead,
  personaMemoryList,
  personaMemoryWrite,
  personaMemoryDelete,
  personaStorageRead,
  personaStorageList,
  personaStorageWrite,
  personaStorageDelete,
} from "@/lib/matrix/persona-memory";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  const sp = new URL(request.url).searchParams;
  const type = sp.get("type") ?? "memories";
  const path = sp.get("path") ?? ".";
  const action = sp.get("action") ?? "list";

  if (type === "memories") {
    if (action === "read") {
      const res = await personaMemoryRead(persona.agentSessionId, { path });
      return NextResponse.json(res);
    }
    const res = await personaMemoryList(persona.agentSessionId, { path });
    return NextResponse.json(res);
  }
  // type === "storage"
  const storage = (sp.get("storage") ?? "temporary") as "temporary" | "permanent";
  if (action === "read") {
    const res = await personaStorageRead(persona.agentSessionId, { path, storage });
    return NextResponse.json(res);
  }
  const res = await personaStorageList(persona.agentSessionId, { path, storage });
  return NextResponse.json(res);
}

const writeSchema = z.object({
  path: z.string().min(1).max(500),
  content: z.string().max(500_000),
  type: z.enum(["memories", "storage"]).default("memories"),
  storage: z.enum(["temporary", "permanent"]).default("temporary"),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  const parsed = writeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  if (parsed.data.type === "memories") {
    const res = await personaMemoryWrite(persona.agentSessionId, { path: parsed.data.path, content: parsed.data.content });
    return NextResponse.json(res, { status: res.ok ? 201 : 400 });
  }
  const res = await personaStorageWrite(persona.agentSessionId, { path: parsed.data.path, content: parsed.data.content, storage: parsed.data.storage });
  return NextResponse.json(res, { status: res.ok ? 201 : 400 });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  const sp = new URL(request.url).searchParams;
  const type = sp.get("type") ?? "memories";
  const path = sp.get("path") ?? "";
  if (!path) return NextResponse.json({ error: "path required" }, { status: 400 });

  if (type === "memories") {
    const res = await personaMemoryDelete(persona.agentSessionId, { path });
    return NextResponse.json(res);
  }
  const storage = (sp.get("storage") ?? "temporary") as "temporary" | "permanent";
  const res = await personaStorageDelete(persona.agentSessionId, { path, storage });
  return NextResponse.json(res);
}
