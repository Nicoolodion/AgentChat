/**
 * GET /api/matrix/state — bot readiness + persona list for the admin dashboard.
 * Cookie-authed.
 */
import { NextResponse } from "next/server";

import { resolveAuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { isBotRunning } from "@/lib/matrix/bot";
import { isConfigured, botUserId } from "@/lib/matrix/client";
import { listPersonas } from "@/lib/matrix/personas";
import { isSchedulerRunning } from "@/lib/matrix/scheduler";
import { listTasks } from "@/lib/matrix/tasks";

export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const configured = isConfigured();
  const personas = configured ? await listPersonas(auth.userId) : [];
  const tasks = configured ? await listTasks() : [];

  return NextResponse.json({
    enabled: configured,
    running: isBotRunning(),
    schedulerRunning: configured ? isSchedulerRunning() : false,
    serverName: env.MATRIX_SERVER_NAME ?? null,
    homeserverUrl: env.MATRIX_HOMESERVER_URL ?? null,
    model: env.MATRIX_MODEL ?? null,
    botUserId: configured ? await botUserId().catch(() => null) : null,
    personas,
    tasks,
    taskStats: {
      total: tasks.length,
      pending: tasks.filter((t) => t.status === "pending").length,
      running: tasks.filter((t) => t.status === "running").length,
      paused: tasks.filter((t) => t.status === "paused").length,
      failed: tasks.filter((t) => t.status === "failed").length,
    },
  });
}
