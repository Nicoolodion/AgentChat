/**
 * GET  /api/matrix/personas/[id]/personality — read personality.md
 * PUT  /api/matrix/personas/[id]/personality — write personality.md
 * Cookie-authed + CSRF on PUT.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { getPersona, readPersonaPersonality, writePersonaPersonality } from "@/lib/matrix/personas";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  const auth = guard.auth;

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
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  const auth = guard.auth;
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
