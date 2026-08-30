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
  let dbError: string | null = null;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    dbOk = false;
    dbError = err instanceof Error ? err.message : String(err);
  }

  return NextResponse.json(
    {
      status: dbOk ? "ok" : "degraded",
      db: dbOk ? "ok" : "error",
      dbError,
      agentEnabled: env.AGENT_ENABLED,
      ts: new Date().toISOString(),
    },
    { status: dbOk ? 200 : 503 },
  );
}
