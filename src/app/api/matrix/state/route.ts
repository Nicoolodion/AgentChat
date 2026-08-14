/**
 * GET /api/matrix/state — oversight snapshot for an optional web UI
 * (spec §10). Cookie-authed (session) only; this mirrors /api/tasks's auth
 * pattern. Returns the current mode status, task list, and bot readiness.
 *
 * The primary oversight surface is the Matrix slash-command set in the
 * command/control room; this endpoint is a read-only mirror so a future admin
 * page under chat.nicoolodion.com/admin/* can show the same state.
 */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { isBotRunning } from "@/lib/matrix/bot";
import { listTasks } from "@/lib/matrix/tasks";
import { getModeStatus } from "@/lib/matrix/memory";
import { isConfigured } from "@/lib/matrix/client";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const configured = isConfigured();
  return NextResponse.json({
    enabled: configured,
    running: isBotRunning(),
    serverName: env.MATRIX_SERVER_NAME ?? null,
    homeserverUrl: env.MATRIX_HOMESERVER_URL ?? null,
    defaultMode: env.MATRIX_DEFAULT_MODE,
    schedulerIntervalSeconds: env.MATRIX_SCHEDULER_INTERVAL_SECONDS,
    modeStatus: await getModeStatus(),
    tasks: await listTasks(),
  });
}
