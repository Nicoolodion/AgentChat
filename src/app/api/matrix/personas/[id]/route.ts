/** DELETE /api/matrix/personas/[id] — delete a persona. */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { deletePersona } from "@/lib/matrix/personas";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const ok = await deletePersona(id);
  if (!ok) return NextResponse.json({ error: "Persona not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
