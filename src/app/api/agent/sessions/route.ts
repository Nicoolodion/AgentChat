import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { requireCsrfHeader } from "@/lib/csrf";
import { getChatByIdForUser } from "@/lib/chat-store";
import { chatWriteBlockJson, getChatWriteBlock } from "@/lib/native/ownership";
import { decryptString } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import { sandboxCreateWorkspace, sandboxHealthCheck } from "@/lib/agent/sandbox";
import { createHostWorkspace, deleteHostWorkspace } from "@/lib/agent/workspace";
import { toClientSession } from "@/lib/agent/session-view";

const createSchema = z.object({
  chatId: z.string().min(1).max(100),
});

const ACTIVE_STATUSES = ["thinking", "executing"];

/**
 * GET /api/agent/sessions?active=true
 * Returns the user's actively-running agent sessions (joined to their chat so
 * the sidebar can badge them). Lightweight enough to poll every few seconds.
 */
export async function GET(request: Request) {
  const auth = await resolveAuthContext(request);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const onlyActive = url.searchParams.get("active") === "true";

  if (!onlyActive) {
    return NextResponse.json({ sessions: [] });
  }

  const rows = await prisma.agentSession.findMany({
    where: {
      userId: auth.userId,
      status: { in: ACTIVE_STATUSES },
      chat: { nativeStaging: false },
    },
    include: { chat: { select: { id: true, encryptedTitle: true } } },
    orderBy: { updatedAt: "desc" },
  });

  const sessions = rows.map((s) => {
    let title = "Chat";
    try {
      if (s.chat) title = decryptString(s.chat.encryptedTitle, auth.userKey);
    } catch {
      // fall back to generic title
    }
    return {
      id: s.id,
      chatId: s.chatId,
      status: s.status,
      title,
      updatedAt: s.updatedAt.toISOString(),
    };
  });

  return NextResponse.json({ sessions });
}

/**
 * POST /api/agent/sessions
 * Creates a new agent session for a chat.
 *
 * Workspace layout on the host (mirrored inside the sandbox):
 *   data/agent-workspaces/{sessionId}/
 *     upload/    ← user files copied here
 *     output/    ← agent artifacts
 *     temp/      ← scratch space
 */
export async function POST(request: Request) {
  try {
    const csrfError = requireCsrfHeader(request);
    if (csrfError) return csrfError;

    const auth = await resolveAuthContext(request);
    if (!auth) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const { chatId } = parsed.data;

    const chat = await getChatByIdForUser(auth.userId, chatId);
    if (!chat) {
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    }

    const ownershipBlock = await getChatWriteBlock(chat);
    if (ownershipBlock) return chatWriteBlockJson(ownershipBlock);

    // If chat mode is locked to agent, reactivate an existing session instead of deleting it
    const existing = await prisma.agentSession.findUnique({
      where: { chatId },
    });

    // A session that is currently running must never be reset to idle: that
    // would let a second concurrent run claim it and lose the live run's status.
    if (existing && ACTIVE_STATUSES.includes(existing.status)) {
      return NextResponse.json({ session: toClientSession(existing) }, { status: 200 });
    }

    if (existing && chat.agentModeLocked === true) {
      // Reactivate — preserves tool calls and artifacts history
      const reactivated = await prisma.agentSession.update({
        where: { id: existing.id },
        data: {
          status: "idle",
          errorMessage: null,
          completedAt: null,
        },
      });
      return NextResponse.json({ session: toClientSession(reactivated) }, { status: 200 });
    }

    if (existing && !["completed", "error"].includes(existing.status)) {
      return NextResponse.json({ session: toClientSession(existing) }, { status: 200 });
    }

    if (existing) {
      // Remove the old workspace directory too; otherwise it lingers on disk
      // forever (cleanupOldWorkspaces only walks surviving session rows).
      await deleteHostWorkspace(existing.id).catch(() => undefined);
      await prisma.agentSession.delete({ where: { id: existing.id } });
    }

    // Create the agent session first so the host workspace can be keyed by
    // the session id — matching every read path (notify, send_email,
    // artifacts route, file-explorer) that resolves under
    // data/agent-workspaces/{sessionId}/.
    const session = await prisma.agentSession.create({
      data: {
        chatId,
        userId: auth.userId,
        status: "idle",
        workspacePath: "",
      },
    });

    // Create the workspace on the host filesystem, keyed by session id.
    // The docker-compose binds ../data/agent-workspaces:/workspace,
    // so the sandbox sees the exact same files.
    const workspacePath = await createHostWorkspace(session.id);
    const updated = await prisma.agentSession.update({
      where: { id: session.id },
      data: { workspacePath },
    });

    // Also tell the sandbox to create its dirs (idempotent if already present)
    const sandboxHealthy = await sandboxHealthCheck().catch(() => false);
    if (sandboxHealthy) {
      await sandboxCreateWorkspace(session.id).catch(() => {
        // Non-critical for creation — will retry later
      });
    }

    return NextResponse.json({ session: toClientSession(updated) }, { status: 201 });
  } catch (error) {
    console.error("[Agent Session Create Error]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
