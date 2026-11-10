import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
  requireWorkspaceMember,
} from "@/lib/filespace/access";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");
    const { workspaceId } = await context.params;
    await requireWorkspaceMember(workspaceId, auth.userId);

    const { searchParams } = new URL(request.url);
    const requested = Number.parseInt(searchParams.get("limit") ?? "80", 10);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 1), 200)
      : 80;

    const events = await prisma.filespaceEvent.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    const actorIds = Array.from(new Set(events.map((event) => event.actorId)));
    const actors = await prisma.user.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, username: true },
    });
    const names = new Map(actors.map((actor) => [actor.id, actor.username]));

    return NextResponse.json({
      events: events.map((event) => ({
        id: event.id,
        type: event.type,
        actorId: event.actorId,
        actorName: names.get(event.actorId) ?? "unknown",
        entryId: event.entryId,
        encryptedMessage: event.encryptedMessage,
        createdAt: event.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
