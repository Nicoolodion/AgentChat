import { NextResponse } from "next/server";
import { z } from "zod";

import { readSessionTokenFromRequest, resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { hashToken } from "@/lib/keys";
import { prisma } from "@/lib/prisma";
import { revokeNativeDevice } from "@/lib/native/device-auth";

export const dynamic = "force-dynamic";

const deleteSchema = z.object({
  kind: z.enum(["device", "session"]),
  id: z.string().min(1).max(100),
});

/**
 * GET /api/devices — cookie-authed list of the user's native devices (and
 * active browser sessions) for the "Connected devices" modal.
 */
export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const sessionToken = readSessionTokenFromRequest(request);
  const currentTokenHash = sessionToken ? hashToken(sessionToken) : null;

  const [devices, sessions] = await Promise.all([
    prisma.nativeDevice.findMany({
      where: { userId: auth.userId },
      orderBy: { lastSeenAt: "desc" },
      take: 100,
    }),
    prisma.session.findMany({
      where: { userId: auth.userId, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);

  const now = Date.now();
  const activeTokens = await prisma.nativeToken.groupBy({
    by: ["deviceId"],
    where: { userId: auth.userId, revokedAt: null, accessExpiresAt: { gt: new Date(now) } },
    _count: { _all: true },
  });
  const activeByDevice = new Map(activeTokens.map((c) => [c.deviceId, c._count._all]));

  return NextResponse.json({
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      appVersion: d.appVersion,
      installId: d.installId,
      createdAt: d.createdAt.toISOString(),
      lastSeenAt: d.lastSeenAt.toISOString(),
      activeTokens: activeByDevice.get(d.id) ?? 0,
      revokedAt: d.revokedAt ? d.revokedAt.toISOString() : null,
    })),
    sessions: sessions.map((s) => ({
      id: s.id,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      current: currentTokenHash !== null && s.tokenHash === currentTokenHash,
    })),
  });
}

/** DELETE /api/devices — revoke one of the user's native devices or browser sessions. */
export async function DELETE(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (parsed.data.kind === "device") {
    const ok = await revokeNativeDevice({
      userId: auth.userId,
      deviceId: parsed.data.id,
      reason: "user_revoked",
    });
    if (!ok) return NextResponse.json({ error: "Device not found." }, { status: 404 });
    return NextResponse.json({ ok: true });
  }

  const deleted = await prisma.session.deleteMany({
    where: { id: parsed.data.id, userId: auth.userId },
  });
  if (deleted.count === 0) {
    return NextResponse.json({ error: "Session not found." }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
