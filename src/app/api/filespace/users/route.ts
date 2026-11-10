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
 * GET /api/filespace/users?q=...
 * Directory of other accounts that can be invited to a workspace. Only the
 * public half of a vault is exposed (by design); private keys never leave the
 * browser even for the owner's own account.
 */
export async function GET(request: Request) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");

    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 40);

    const users = await prisma.user.findMany({
      where: {
        id: { not: auth.userId },
        isSystem: false,
        ...(query ? { username: { contains: query } } : {}),
      },
      orderBy: { username: "asc" },
      take: 30,
      select: {
        id: true,
        username: true,
        filespaceVault: { select: { publicKey: true } },
      },
    });

    return NextResponse.json({
      users: users.map((user) => ({
        id: user.id,
        username: user.username,
        hasVault: user.filespaceVault !== null,
        publicKey: user.filespaceVault?.publicKey ?? null,
      })),
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
