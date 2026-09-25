import { NextResponse } from "next/server";
import { z } from "zod";

import {
  clearAdminUnlockCookie,
  logAdminAction,
  requireAdminIdentity,
  verifyAdminPassword,
  writeAdminUnlockCookie,
} from "@/lib/admin";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError, requestIp } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforceRateLimit } from "@/lib/rate-limit";

const schema = z.object({
  password: z.string().min(1).max(256),
});

const UNLOCK_MAX_ATTEMPTS = 10;
const UNLOCK_WINDOW_SECONDS = 15 * 60;

/**
 * POST /api/admin/unlock — verify the admin password and issue the
 * short-lived unlock cookie. Admin identity is required first, and attempts
 * are rate-limited per IP.
 */
export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;

  const ip = requestIp(request);
  const rateLimit = await enforceRateLimit(
    `admin-unlock:${ip}`,
    UNLOCK_MAX_ATTEMPTS,
    UNLOCK_WINDOW_SECONDS,
  );
  if (!rateLimit.ok) {
    return NextResponse.json(
      { error: `Too many attempts. Retry in ${rateLimit.retryAfterSeconds}s.` },
      { status: 429 },
    );
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("Password required.", 400);

  const ok = await verifyAdminPassword(parsed.data.password);
  if (!ok) {
    log.warn("[Admin] Unlock failed", { ip, username: guard.auth.username });
    return jsonError("Invalid admin password.", 401);
  }

  const response = NextResponse.json({ ok: true, unlocked: true });
  writeAdminUnlockCookie(response, guard.auth.userId);
  logAdminAction("Panel unlocked", { username: guard.auth.username });
  return response;
}

/** DELETE /api/admin/unlock — lock the panel (clears the unlock cookie). */
export async function DELETE(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;

  const response = NextResponse.json({ ok: true, unlocked: false });
  clearAdminUnlockCookie(response);
  logAdminAction("Panel locked", { username: guard.auth.username });
  return response;
}
