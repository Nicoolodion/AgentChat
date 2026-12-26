import { NextResponse } from "next/server";
import { z } from "zod";

import { logAdminAction, requireAdminApi } from "@/lib/admin";
import { cleanupExpiredSessions } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { jsonError } from "@/lib/http";
import { cleanupNativeTokens } from "@/lib/native/device-auth";
import { cleanupExpiredNativeEvents } from "@/lib/native/events";
import { cleanupExpiredHandoffs } from "@/lib/native/handoffs";
import { cleanupExpiredNativeTasks } from "@/lib/native/cloud-tasks";
import { cleanupStaleNativeStaging } from "@/lib/native/staging";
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

  const [sessions, buckets, nativeEvents, nativeTokens, nativeHandoffs, nativeStaging, nativeTasks] =
    await Promise.all([
      cleanupExpiredSessions(),
      cleanupExpiredBuckets(),
      cleanupExpiredNativeEvents().catch(() => 0),
      cleanupNativeTokens().catch(() => 0),
      cleanupExpiredHandoffs().catch(() => 0),
      cleanupStaleNativeStaging().catch(() => 0),
      cleanupExpiredNativeTasks().catch(() => 0),
    ]);

  logAdminAction("Maintenance cleanup", {
    username: guard.auth.username,
    sessionsRemoved: sessions,
    bucketsRemoved: buckets,
    nativeEventsRemoved: nativeEvents,
    nativeTokensRemoved: nativeTokens,
    nativeHandoffsRemoved: nativeHandoffs,
    nativeStagingRemoved: nativeStaging,
    nativeTasksRemoved: nativeTasks,
  });

  return NextResponse.json({
    ok: true,
    sessionsRemoved: sessions,
    bucketsRemoved: buckets,
    nativeEventsRemoved: nativeEvents,
    nativeTokensRemoved: nativeTokens,
    nativeHandoffsRemoved: nativeHandoffs,
    nativeStagingRemoved: nativeStaging,
    nativeTasksRemoved: nativeTasks,
  });
}
