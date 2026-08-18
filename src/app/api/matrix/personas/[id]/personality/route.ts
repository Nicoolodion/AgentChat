/**
 * GET  /api/matrix/personas/[id]/personality — read personality.md
 * PUT  /api/matrix/personas/[id]/personality — write personality.md
 * Cookie-authed + CSRF on PUT.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { getPersona, readPersonaPersonality, writePersonaPersonality } from "@/lib/matrix/personas";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const persona = await getPersona(auth.userId, id);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });

  return NextResponse.json({ content: await readPersonaPersonality(persona.normalized) });
}

const schema = z.object({ content: z.string().max(50_000) });

export async function PUT(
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

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  await writePersonaPersonality(persona.normalized, parsed.data.content);
  return NextResponse.json({ ok: true });
}
