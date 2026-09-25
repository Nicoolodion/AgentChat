/**
 * Daily action-log reader for the admin UI.
 *   GET /api/matrix/logs?type=today|recent&days=N  → { content }
 * Cookie-authed.
 */
import { NextResponse } from "next/server";

import { requireAdminIdentity } from "@/lib/admin";
import { isConfigured } from "@/lib/matrix/client";
import { readRecentLogs, readTodayLog } from "@/lib/matrix/memory";

export async function GET(request: Request) {
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const sp = new URL(request.url).searchParams;
  const type = sp.get("type") ?? "today";
  if (type === "recent") {
    const days = Math.min(Math.max(Number(sp.get("days") ?? "3"), 1), 14);
    return NextResponse.json({ content: await readRecentLogs(days) });
  }
  return NextResponse.json({ content: await readTodayLog() });
}
