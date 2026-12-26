import { NextResponse } from "next/server";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { revokeNativeDevice } from "@/lib/native/device-auth";

export const dynamic = "force-dynamic";

/** DELETE /api/admin/native/devices/:deviceId — admin revoke of any user's device. */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ deviceId: string }> },
) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const { deviceId } = await context.params;
  const device = await prisma.nativeDevice.findUnique({
    where: { id: deviceId },
    select: { id: true, userId: true, name: true },
  });
  if (!device) return jsonError("Device not found.", 404);

  await revokeNativeDevice({
    userId: device.userId,
    deviceId: device.id,
    reason: "admin_revoked",
  });
  logAdminAction("Native device revoked", {
    username: guard.auth.username,
    deviceId: device.id,
    ownerUserId: device.userId,
  });
  return NextResponse.json({ ok: true, deviceId: device.id });
}
