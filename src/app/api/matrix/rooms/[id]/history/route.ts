/** GET /api/matrix/rooms/[id]/history?limit=N — recent message history (thoughts). */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { getRoomHistory } from "@/lib/matrix/client";
import { isConfigured } from "@/lib/matrix/client";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isConfigured()) return NextResponse.json({ error: "Matrix not configured" }, { status: 503 });

  const { id } = await params;
  const limit = Math.min(Math.max(Number(new URL(request.url).searchParams.get("limit") ?? "30"), 1), 100);
  const events = await getRoomHistory(id, limit);
  return NextResponse.json({ events });
}
