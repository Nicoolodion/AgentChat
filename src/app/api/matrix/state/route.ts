/**
 * GET /api/matrix/state — oversight snapshot for the admin UI (spec §10).
 * Cookie-authed (session) only. Returns bot readiness, joined rooms with
 * their roles + runtime modes, the room→chat/session map, the full task list,
 * conversation index, and a personality excerpt. Mutation happens through the
 * sibling /api/matrix/* routes.
 */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { isBotRunning } from "@/lib/matrix/bot";
import { isConfigured, listRooms, botUserId } from "@/lib/matrix/client";
import { listTasks } from "@/lib/matrix/tasks";
import {
  getConversationIndex,
  getModeStatus,
  readPersonality,
} from "@/lib/matrix/memory";
import { getRoomMap } from "@/lib/matrix/modes";
import { parseRoomMap } from "@/lib/matrix/oversight";
import { isSchedulerRunning } from "@/lib/matrix/scheduler";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const configured = isConfigured();

  // Rooms (joined on the homeserver). Only fetched when configured; the bot may
  // not be running yet so we tolerate failures here.
  let rooms: Awaited<ReturnType<typeof listRooms>> = [];
  if (configured) {
    try {
      rooms = await listRooms();
    } catch {
      rooms = [];
    }
  }

  const roleMap = parseRoomMap();
  const modeStatus = await getModeStatus();
  const sessions = await getRoomMap();
  const tasks = await listTasks();
  const convIndex = await getConversationIndex();

  // Annotate each joined room with its role, mode, session, and conversation
  // summary count so the UI can render everything in one pass.
  const roomsView = rooms.map((r) => ({
    roomId: r.roomId,
    name: r.name,
    members: r.members,
    role: roleMap[r.roomId]?.role ?? "general",
    mode: modeStatus.rooms[r.roomId] ?? modeStatus.global,
    session: sessions[r.roomId] ?? null,
    conversationCount: convIndex.rooms[r.roomId]?.length ?? 0,
  }));

  // Rooms present in the session map or mode map but no longer joined (e.g.
  // left/kicked) are surfaced too so the operator can clean up.
  const knownRoomIds = new Set(rooms.map((r) => r.roomId));
  const orphaned = Object.keys(sessions)
    .filter((id) => !knownRoomIds.has(id))
    .map((roomId) => ({
      roomId,
      name: roomId,
      members: [] as string[],
      role: roleMap[roomId]?.role ?? "general",
      mode: modeStatus.rooms[roomId] ?? modeStatus.global,
      session: sessions[roomId],
      conversationCount: convIndex.rooms[roomId]?.length ?? 0,
    }));

  const taskStats = {
    total: tasks.length,
    pending: tasks.filter((t) => t.status === "pending").length,
    running: tasks.filter((t) => t.status === "running").length,
    paused: tasks.filter((t) => t.status === "paused").length,
    failed: tasks.filter((t) => t.status === "failed").length,
  };

  const personality = configured ? await readPersonality().catch(() => "") : "";
  const personalityExcerpt = personality.slice(0, 280);

  return NextResponse.json({
    enabled: configured,
    running: isBotRunning(),
    schedulerRunning: configured ? isSchedulerRunning() : false,
    serverName: env.MATRIX_SERVER_NAME ?? null,
    homeserverUrl: env.MATRIX_HOMESERVER_URL ?? null,
    defaultMode: env.MATRIX_DEFAULT_MODE,
    model: env.MATRIX_MODEL ?? null,
    schedulerIntervalSeconds: env.MATRIX_SCHEDULER_INTERVAL_SECONDS,
    maxConcurrentRooms: env.MATRIX_MAX_CONCURRENT_ROOMS,
    botUserId: configured ? await botUserId().catch(() => null) : null,
    ownerId: env.MATRIX_OWNER_USER_ID ?? null,
    ownerUsername: env.MATRIX_OWNER_USERNAME ?? null,
    modeStatus,
    rooms: [...roomsView, ...orphaned],
    tasks,
    taskStats,
    conversationIndex: convIndex,
    personalityExcerpt,
  });
}
