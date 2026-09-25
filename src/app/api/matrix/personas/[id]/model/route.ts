/** PUT /api/matrix/personas/[id]/model — update the persona's model. */
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdminIdentity } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { getPersona, updatePersonaModel } from "@/lib/matrix/personas";

const schema = z.object({ model: z.string().min(1).max(150) });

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

  await updatePersonaModel(auth.userId, id, parsed.data.model);
  return NextResponse.json({ ok: true });
}
