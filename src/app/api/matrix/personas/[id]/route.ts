/**
 * GET    /api/matrix/personas/[id] — (not implemented, use /session)
 * PATCH  /api/matrix/personas/[id] — update persona name/model
 * DELETE /api/matrix/personas/[id] — delete a persona
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { deletePersona, updatePersona } from "@/lib/matrix/personas";

const patchSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  model: z.string().min(1).max(150).optional(),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  const persona = await updatePersona(auth.userId, id, parsed.data);
  if (!persona) return NextResponse.json({ error: "Persona not found" }, { status: 404 });
  return NextResponse.json({ persona });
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
  const ok = await deletePersona(auth.userId, id);
  if (!ok) return NextResponse.json({ error: "Persona not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
