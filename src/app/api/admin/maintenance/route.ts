import { NextResponse } from "next/server";
import { z } from "zod";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { cleanupExpiredSessions } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import { cleanupExpiredBuckets } from "@/lib/rate-limit";

const schema = z.object({
  action: z.enum(["cleanup"]),
});

/** POST /api/admin/maintenance — housekeeping (expired sessions/rate limits). */
export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  const guard = await requireAdminApi(request);
  if (!guard.ok) return guard.response;

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return jsonError("Unknown maintenance action.", 400);

  const [sessions, buckets] = await Promise.all([
    cleanupExpiredSessions(),
    cleanupExpiredBuckets(),
  ]);

  logAdminAction("Maintenance cleanup", {
    username: guard.auth.username,
    sessionsRemoved: sessions,
    bucketsRemoved: buckets,
  });

  return NextResponse.json({ ok: true, sessionsRemoved: sessions, bucketsRemoved: buckets });
}
