/**
 * Hidden staging workspaces for Mixed-mode cloud tools.
 *
 * A local desktop chat maps lazily to a hidden server-side Chat
 * (`nativeStaging=true`, `clientOrigin="native_staging"`) with its own
 * AgentSession and sandbox workspace via NativeChatLink (unique per
 * device + localChatId). Hidden chats are excluded from every web/native chat
 * list and user-facing message/agent route.
 */
import { NativeApiError } from "@native-protocol";
import { normalizeDefaultModel } from "@/lib/providers";
import { getAppSettings, getNativeSettings } from "@/lib/app-settings";
import { encryptString } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import {
  createHostWorkspace,
  deleteHostWorkspace,
} from "@/lib/agent/workspace";
import { sandboxCreateWorkspace, sandboxHealthCheck } from "@/lib/agent/sandbox";

export type StagingWorkspace = {
  linkId: string;
  chatId: string;
  sessionId: string;
  workspacePath: string;
  createdAt: string;
};

const locks = new Map<string, Promise<unknown>>();

/** Serialize operations on one staging key within this process. */
export async function withStagingLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const guard = run.finally(() => {
    if (locks.get(key) === guard) locks.delete(key);
  });
  locks.set(key, guard);
  return run;
}

function stagingModel(): string {
  // The staging session is not used for model runs; store the normalized
  // default purely for completeness on the hidden chat row.
  return normalizeDefaultModel(getAppSettings().models.default) || "";
}

/** Create the hidden chat + agent session + workspace (caller holds the lock). */
async function createStagingWorkspace(input: {
  userId: string;
  deviceId: string;
  localChatId: string;
  userKey: Buffer;
}): Promise<StagingWorkspace> {
  const chat = await prisma.chat.create({
    data: {
      userId: input.userId,
      encryptedTitle: encryptString(`Cloud staging (${input.localChatId.slice(0, 8)})`, input.userKey),
      model: stagingModel(),
      webSearchEnabled: false,
      agentModeLocked: true,
      nativeStaging: true,
      clientOrigin: "native_staging",
      ownerKind: "cloud",
    },
  });

  try {
    const session = await prisma.agentSession.create({
      data: {
        chatId: chat.id,
        userId: input.userId,
        status: "idle",
        workspacePath: "",
      },
    });
    const workspacePath = await createHostWorkspace(session.id).catch(() => "");
    await prisma.agentSession.update({
      where: { id: session.id },
      data: { workspacePath },
    });

    const link = await prisma.nativeChatLink.create({
      data: {
        userId: input.userId,
        deviceId: input.deviceId,
        localChatId: input.localChatId,
        chatId: chat.id,
        kind: "staging",
      },
    });

    const healthy = await sandboxHealthCheck().catch(() => false);
    if (healthy) {
      await sandboxCreateWorkspace(session.id).catch(() => undefined);
    }

    return {
      linkId: link.id,
      chatId: chat.id,
      sessionId: session.id,
      workspacePath,
      createdAt: link.createdAt.toISOString(),
    };
  } catch (error) {
    // Clean up the orphan chat if linking failed (e.g. unique race).
    await prisma.chat.delete({ where: { id: chat.id } }).catch(() => undefined);
    throw error;
  }
}

/**
 * Resolve (and lazily create) the hidden staging workspace for a device-local
 * chat. Touches the hidden chat's updatedAt so stale cleanup only removes
 * workspaces that have gone unused.
 */
export async function resolveStagingWorkspace(input: {
  userId: string;
  deviceId: string;
  localChatId: string;
  userKey: Buffer;
}): Promise<StagingWorkspace> {
  if (!input.localChatId || input.localChatId.length > 200) {
    throw new NativeApiError("invalid_request", "localChatId is required.", 400);
  }
  const key = `${input.deviceId}:${input.localChatId}`;

  const existing = await prisma.nativeChatLink.findUnique({
    where: {
      deviceId_localChatId_kind: {
        deviceId: input.deviceId,
        localChatId: input.localChatId,
        kind: "staging",
      },
    },
    include: { chat: { include: { agentSession: true } } },
  });

  if (
    existing &&
    existing.userId === input.userId &&
    existing.chat.nativeStaging &&
    existing.chat.agentSession
  ) {
    await prisma.chat
      .update({ where: { id: existing.chatId }, data: { updatedAt: new Date() } })
      .catch(() => undefined);
    const session = existing.chat.agentSession;
    return {
      linkId: existing.id,
      chatId: existing.chatId,
      sessionId: session.id,
      workspacePath: session.workspacePath,
      createdAt: existing.createdAt.toISOString(),
    };
  }

  return withStagingLock(key, async () => {
    const again = await prisma.nativeChatLink.findUnique({
      where: {
        deviceId_localChatId_kind: {
          deviceId: input.deviceId,
          localChatId: input.localChatId,
          kind: "staging",
        },
      },
      include: { chat: { include: { agentSession: true } } },
    });
    if (again && again.userId === input.userId && again.chat.nativeStaging) {
      let session = again.chat.agentSession;
      if (!session) {
        session = await prisma.agentSession.create({
          data: {
            chatId: again.chatId,
            userId: input.userId,
            status: "idle",
            workspacePath: "",
          },
        });
        const workspacePath = await createHostWorkspace(session.id).catch(() => "");
        session = await prisma.agentSession.update({
          where: { id: session.id },
          data: { workspacePath },
        });
      }
      await prisma.chat
        .update({ where: { id: again.chatId }, data: { updatedAt: new Date() } })
        .catch(() => undefined);
      return {
        linkId: again.id,
        chatId: again.chatId,
        sessionId: session.id,
        workspacePath: session.workspacePath,
        createdAt: again.createdAt.toISOString(),
      };
    }
    return createStagingWorkspace(input);
  });
}

/** Look up an existing staging workspace without creating one. */
export async function findStagingWorkspace(input: {
  userId: string;
  deviceId: string;
  localChatId: string;
}): Promise<StagingWorkspace | null> {
  const link = await prisma.nativeChatLink.findUnique({
    where: {
      deviceId_localChatId_kind: {
        deviceId: input.deviceId,
        localChatId: input.localChatId,
        kind: "staging",
      },
    },
    include: { chat: { include: { agentSession: true } } },
  });
  if (
    !link ||
    link.userId !== input.userId ||
    !link.chat.nativeStaging ||
    !link.chat.agentSession
  ) {
    return null;
  }
  return {
    linkId: link.id,
    chatId: link.chatId,
    sessionId: link.chat.agentSession.id,
    workspacePath: link.chat.agentSession.workspacePath,
    createdAt: link.createdAt.toISOString(),
  };
}

/** Delete the hidden staging chat/workspace for one local chat (idempotent). */
export async function releaseStagingWorkspace(input: {
  userId: string;
  deviceId: string;
  localChatId: string;
}): Promise<boolean> {
  const link = await prisma.nativeChatLink.findUnique({
    where: {
      deviceId_localChatId_kind: {
        deviceId: input.deviceId,
        localChatId: input.localChatId,
        kind: "staging",
      },
    },
    include: { chat: { include: { agentSession: true } } },
  });
  if (!link || link.userId !== input.userId) return false;
  const sessionId = link.chat.agentSession?.id;
  if (sessionId) {
    await deleteHostWorkspace(sessionId).catch(() => undefined);
  }
  await prisma.chat.delete({ where: { id: link.chatId } }).catch(() => undefined);
  return true;
}

/** Test hook to reset in-process staging locks. */
export function resetStagingLocksForTests(): void {
  locks.clear();
}

/**
 * Admin maintenance: remove hidden staging workspaces unused for N days.
 * A staging workspace is "stale" when its hidden chat's updatedAt is old.
 */
export async function cleanupStaleNativeStaging(olderThanDays = 14): Promise<number> {
  const settings = getNativeSettings();
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  const stale = await prisma.chat.findMany({
    where: {
      nativeStaging: true,
      clientOrigin: "native_staging",
      updatedAt: { lt: cutoff },
    },
    select: { id: true, agentSession: { select: { id: true } } },
    take: 200,
  });
  let removed = 0;
  for (const chat of stale) {
    if (chat.agentSession) {
      await deleteHostWorkspace(chat.agentSession.id).catch(() => undefined);
    }
    await prisma.chat.delete({ where: { id: chat.id } }).catch(() => undefined);
    removed++;
  }
  void settings;
  return removed;
}
