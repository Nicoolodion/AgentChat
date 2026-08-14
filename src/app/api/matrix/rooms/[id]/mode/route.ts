/** POST /api/matrix/rooms/[id]/mode — set a room's runtime mode. */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { logAction, setModeForRoom } from "@/lib/matrix/memory";
import type { RuntimeMode } from "@/lib/matrix/types";
import { isRuntimeMode } from "@/lib/matrix/types";

const schema = z.object({ mode: z.enum(["chat", "agent", "persona"]) });

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });

  const mode: RuntimeMode = isRuntimeMode(parsed.data.mode) ? parsed.data.mode : "agent";
  const result = await setModeForRoom(id, mode);
  await logAction(`[room] set mode=${mode} for ${id} via admin UI`).catch(() => undefined);
  return NextResponse.json({ roomId: id, mode: result });
}
