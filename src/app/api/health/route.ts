import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

/**
 * Public health probe for orchestrators (compose healthcheck, deploy script,
 * reverse-proxy up checks). Returns 200 with DB status when healthy, 503 when
 * the database is unreachable. Deliberately unauthenticated — it only reports
 * liveness, never data.
 */
export async function GET() {
  let dbOk = true;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    dbOk = false;
    // Driver messages can contain connection strings, file paths, or schema
    // details. Keep them in the server log, never in a public response.
    console.error("[Health] database check failed", err);
  }

  return NextResponse.json(
    {
      status: dbOk ? "ok" : "degraded",
      db: dbOk ? "ok" : "error",
      agentEnabled: env.AGENT_ENABLED,
      ts: new Date().toISOString(),
    },
    { status: dbOk ? 200 : 503 },
  );
}
