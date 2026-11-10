import { NextResponse } from "next/server";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { deleteAdminFilespace } from "@/lib/admin-filespace";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** DELETE /api/admin/filespace/[workspaceId] — erase a workspace and its ciphertext. */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { workspaceId } = await params;
  const result = await deleteAdminFilespace(workspaceId);
  if (!result.ok) return jsonError(result.error, result.status);

  logAdminAction("Filespace workspace deleted", {
    admin: guard.auth.username,
    workspaceId,
  });
  return NextResponse.json({ ok: true });
}
