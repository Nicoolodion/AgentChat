/**
 *   POST /api/matrix/rooms          — create a new Matrix room + set its mode
 *   POST /api/matrix/rooms/[id]/mode — set a room's runtime mode
 *   GET  /api/matrix/rooms/[id]/history — recent message history (thoughts)
 * Cookie-authed.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { createRoom } from "@/lib/matrix/client";
import { setModeForRoom, logAction } from "@/lib/matrix/memory";
import type { RuntimeMode } from "@/lib/matrix/types";
import { isRuntimeMode } from "@/lib/matrix/types";

const createSchema = z.object({
  name: z.string().min(1).max(200),
  topic: z.string().max(500).optional(),
  mode: z.enum(["chat", "agent", "persona"]).optional(),
});

/** POST /api/matrix/rooms — create a room (a "persona" when mode=persona). */
export async function POST(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body", issues: parsed.error.issues }, { status: 400 });
  const d = parsed.data;

  const roomId = await createRoom({
    name: d.name,
    topic: d.topic,
    preset: "trusted_private_chat",
  });
  const mode: RuntimeMode = d.mode && isRuntimeMode(d.mode) ? d.mode : "persona";
  await setModeForRoom(roomId, mode);
  await logAction(`[room] created ${roomId} (${d.name}) mode=${mode} via admin UI`).catch(() => undefined);
  return NextResponse.json({ roomId, name: d.name, mode }, { status: 201 });
}
