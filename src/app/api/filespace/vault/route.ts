import { NextResponse } from "next/server";

import {
  enforceFilespaceRateLimit,
  requireFilespaceAuth,
} from "@/lib/filespace/access";
import { filespaceErrorResponse, readFilespaceJson } from "@/lib/filespace/http";
import {
  assertCipherEnvelope,
  assertIterations,
  assertPublicKey,
  assertSalt,
} from "@/lib/filespace/validate";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { requireCsrfHeader } from "@/lib/csrf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "read");

    const [vault, pendingInvites] = await Promise.all([
      prisma.filespaceVault.findUnique({ where: { userId: auth.userId } }),
      prisma.filespaceInvite.count({
        where: {
          invitedUserId: auth.userId,
          expiresAt: { gt: new Date() },
        },
      }),
    ]);

    return NextResponse.json({
      enabled: true,
      user: { id: auth.userId, username: auth.username, isGuest: auth.isGuest },
      hasVault: vault !== null,
      pendingInvites,
      limits: {
        maxFileBytes: env.FILESPACE_MAX_FILE_BYTES,
        maxWorkspaceBytes: env.FILESPACE_MAX_WORKSPACE_BYTES,
      },
      vault: vault
        ? {
            publicKey: vault.publicKey,
            encryptedPrivateKey: vault.encryptedPrivateKey,
            kdfSalt: vault.kdfSalt,
            kdfIterations: vault.kdfIterations,
            createdAt: vault.createdAt.toISOString(),
          }
        : null,
    });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const body = await readFilespaceJson(request);

    const publicKey = assertPublicKey(body.publicKey, "Public key");
    const encryptedPrivateKey = assertCipherEnvelope(
      body.encryptedPrivateKey,
      "Encrypted private key",
      32 * 1024,
    );
    const kdfSalt = assertSalt(body.kdfSalt, "KDF salt");
    const kdfIterations = assertIterations(body.kdfIterations);

    const existing = await prisma.filespaceVault.findUnique({
      where: { userId: auth.userId },
      select: { userId: true },
    });
    if (existing) {
      return NextResponse.json(
        { error: "A filespace vault already exists for this account." },
        { status: 409 },
      );
    }

    await prisma.filespaceVault.create({
      data: {
        userId: auth.userId,
        publicKey,
        encryptedPrivateKey,
        kdfSalt,
        kdfIterations,
      },
    });

    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  const csrfError = requireCsrfHeader(request);
  if (csrfError) return csrfError;

  try {
    const auth = await requireFilespaceAuth(request);
    await enforceFilespaceRateLimit(auth.userId, "write");
    const body = await readFilespaceJson(request);

    const encryptedPrivateKey = assertCipherEnvelope(
      body.encryptedPrivateKey,
      "Encrypted private key",
      32 * 1024,
    );
    const kdfSalt = assertSalt(body.kdfSalt, "KDF salt");
    const kdfIterations = assertIterations(body.kdfIterations);

    const existing = await prisma.filespaceVault.findUnique({
      where: { userId: auth.userId },
      select: { userId: true },
    });
    if (!existing) {
      return NextResponse.json({ error: "No filespace vault found." }, { status: 404 });
    }

    await prisma.filespaceVault.update({
      where: { userId: auth.userId },
      data: { encryptedPrivateKey, kdfSalt, kdfIterations },
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    return filespaceErrorResponse(error);
  }
}
