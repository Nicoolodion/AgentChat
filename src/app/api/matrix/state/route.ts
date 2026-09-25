/**
 * GET /api/matrix/state — bot readiness + persona list for the admin dashboard.
 * Cookie-authed.
 */
import { NextResponse } from "next/server";

import { requireAdminIdentity } from "@/lib/admin";
import { effectiveMatrixModel, getAppSettings, reloadAppSettings } from "@/lib/app-settings";
import { env } from "@/lib/env";
import { isBotRunning } from "@/lib/matrix/bot";
import { isConfigured, botUserId } from "@/lib/matrix/client";
import { listPersonas } from "@/lib/matrix/personas";
import { isSchedulerRunning } from "@/lib/matrix/scheduler";
import { listTasks } from "@/lib/matrix/tasks";

export async function GET(request: Request) {
  const guard = await requireAdminIdentity(request);
  if (!guard.ok) return guard.response;
  const auth = guard.auth;

  await reloadAppSettings();
  const configured = isConfigured();
  const personas = configured ? await listPersonas(auth.userId) : [];
  const tasks = configured ? await listTasks() : [];

  return NextResponse.json({
    enabled: configured,
    running: isBotRunning(),
    schedulerRunning: configured ? isSchedulerRunning() : false,
    serverName: env.MATRIX_SERVER_NAME ?? null,
    homeserverUrl: env.MATRIX_HOMESERVER_URL ?? null,
    model: getAppSettings().models.matrix || effectiveMatrixModel(),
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
