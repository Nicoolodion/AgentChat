import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { filespaceErrorResponse } from "@/lib/filespace/http";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/filespace/users?q=<exact username>
 * Exact-username lookup for invites. There is deliberately no directory/list
 * mode: an account can only be found by typing its exact username, so the
 * endpoint cannot be used to enumerate every user on the instance.
 */
export async function GET(request: Request) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "invite");

    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("q") ?? "").trim().slice(0, 64);
    if (!query) return NextResponse.json({ users: [] });

    const user = await prisma.user.findFirst({
      where: {
        id: { not: auth.userId },
        isSystem: false,
        username: query,
      },
      select: {
        id: true,
        username: true,
        filespaceVault: { select: { publicKey: true } },
      },
    });

    return NextResponse.json({
      users: user
        ? [
            {
              id: user.id,
              username: user.username,
              hasVault: user.filespaceVault !== null,
              publicKey: user.filespaceVault?.publicKey ?? null,
            },
          ]
        : [],
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
