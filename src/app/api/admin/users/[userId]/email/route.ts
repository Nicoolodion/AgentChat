import { NextResponse } from "next/server";
import { z } from "zod";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { clearUserEmail, setUserEmail } from "@/lib/admin-users";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";

const schema = z.object({
  address: z.string().email().max(254),
});

/**
 * PUT /api/admin/users/[userId]/email — admin-only assignment of a user's email.
 * The admin is the authority, so the address is stored already verified; the
 * agent then defaults `send_email` recipients to it. `DELETE` unlinks it.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { userId } = await params;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("A valid email address is required.", 400);

  const result = await setUserEmail(userId, parsed.data.address);
  if (!result.ok) return jsonError(result.error, result.status);

  logAdminAction("User email assigned", {
    admin: guard.auth.username,
    userId,
    address: result.address,
  });

  return NextResponse.json({
    ok: true,
    email: { address: result.address, verified: true },
  });
}

/** DELETE /api/admin/users/[userId]/email — admin-only unlink of a user's email. */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { userId } = await params;
  const result = await clearUserEmail(userId);
  if (!result.ok) return jsonError(result.error, result.status);

  logAdminAction("User email removed", { admin: guard.auth.username, userId });

  return NextResponse.json({ ok: true });
}
