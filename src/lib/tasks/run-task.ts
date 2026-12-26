import { prisma } from "@/lib/prisma";
import { isAdminUsername } from "@/lib/admin";
import { env } from "@/lib/env";
import { effectiveTaskTitleModel, getAppSettings, getNativeSettings, reloadAppSettings } from "@/lib/app-settings";
import {
  completeNativeCloudTask,
  failNativeCloudTask,
  startNativeCloudTask,
  stopNativeCloudTask,
} from "@/lib/native/cloud-tasks";

import { decryptString } from "@/lib/crypto";
import {
  appendMessageToChat,
  getConversationForModel,
} from "@/lib/chat-store";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import {
  createAgentTurnEventCollector,
  maybeAutoGenerateChatTitle,
} from "@/lib/agent/agent-turn-service";
import type { AgentSseEvent } from "@/lib/agent/types";
import { agentSignals, claimAgentSessionForRun } from "@/lib/agent/runner-store";
import { endLiveRun } from "@/lib/agent/live-state";

import type { TaskSource } from "./types";

/**
 * Status for an attempted notification dispatch after a task completes.
 * The notify module (Phase B) is optional — if it isn't loaded yet this
 * stays a no-op so Phase A ships standalone.
 */
export type NotifyResult = {
  emailed: boolean;
  pushed: boolean;
};

type NotifyDispatcher = (input: {
  taskId: string;
  userId: string;
  userKey: Buffer;
  source: TaskSource;
  emailAddress: string | null;
  answeredFromDesktop: boolean;
  chatId: string | null;
}) => Promise<NotifyResult>;

// Injected by the notify module at module load (Phase B). Kept as a runtime
// hook so Phase A compiles + runs without the mail/push deps wired in.
let notifyDispatcher: NotifyDispatcher | null = null;

export function setNotifyDispatcher(fn: NotifyDispatcher): void {
  notifyDispatcher = fn;
}

const noopSendEvent = (_event: AgentSseEvent): void => {
  void _event;
  // Headless: events are persisted to the DB regardless (tool calls,
  // artifacts, session status). The SSE stream was only the live UI bridge.
};

/**
 * runTask — headless launcher. Mirrors /api/agent/sessions/[id]/execute's
 * ReadableStream.start() body, but with a noop sendEvent (no SSE client).
 *
 * Lifecycle:
 *   queued → running → {done | error | suppressed}
 *
 * After resolve:
 *   - if answeredFromDesktop === true → skip email+push, mark suppressed.
 *   - else → notifyDispatcher (email + ntfy push) if registered.
 */
export async function runTask(taskId: string): Promise<void> {
  await reloadAppSettings();
  const task = await prisma.mobileTask.findUnique({
    where: { id: taskId },
    include: {
      agentSession: true,
      user: { select: { username: true } },
    },
  });
  if (!task) return;

  const session = task.agentSession;
  if (!session) {
    await prisma.mobileTask.update({
      where: { id: taskId },
      data: { status: "error", errorMessage: "Agent session not found", completedAt: new Date() },
    });
    return;
  }

  // ── Atomic session claim (shared across all launch entrypoints) ────────
  // Exactly one concurrent caller can transition idle/error/completed→thinking.
  // This supersedes the old `agentSignals.has` guard: two intersecting launches
  // (desktop + email reply) could both pass that check before either set
  // `thinking`. On a lost claim we mark the task `error` (not stranded
  // `queued`) and do NOT call runAgentExecution (would double-run).
  const claim = await claimAgentSessionForRun(session.id);
  if (!claim.claimed) {
    await prisma.mobileTask.update({
      where: { id: taskId },
      data: {
        status: "error",
        errorMessage: claim.reason === "not_found" ? "Session not found" : "session already active",
        completedAt: new Date(),
      },
    });
    return;
  }

  // Reload the userKey. The MobileTask row carries userId; the caller is
  // responsible for having passed a valid userKey. For the email-inbound path
  // we re-derive it via the same wrapped-key mechanism.
  // Since runTask is fire-and-forget, the caller MUST supply a resolver that
  // produces the userKey. We resolve it lazily here via a registry hook set
  // by the route that enqueues the task, so the key never serializes.

  const isNative = task.source === "native";
  let resolvedKeyBuffer: Buffer | null = null;
  let runTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    // The opening try wraps key resolution + prompt decryption too, so any
    // failure below marks the task `error` (with an errorMessage) and clears
    // the signal in the `finally`, instead of being stranded in `queued`.
    const userKey = await resolveUserKey(task.userId);
    resolvedKeyBuffer = userKey;
    if (!userKey) {
      // The claim already moved the session to `thinking`; release it so the
      // session is claimable again instead of stranded (best-effort).
      await prisma.agentSession
        .updateMany({ where: { id: session.id, status: "thinking" }, data: { status: "idle" } })
        .catch(() => undefined);
      await prisma.mobileTask.update({
        where: { id: taskId },
        data: { status: "error", errorMessage: "Could not resolve userKey", completedAt: new Date() },
      });
      return;
    }

    const prompt = decryptString(task.prompt, userKey);

    const claimed = await prisma.mobileTask.updateMany({
      where: { id: taskId, status: "queued" },
      data: { status: "running", startedAt: new Date() },
    });
    if (claimed.count === 0) {
      // Another caller already consumed the queued task; release the claim so
      // this session doesn't stay stuck in `thinking` (best-effort).
      await prisma.agentSession
        .updateMany({ where: { id: session.id, status: "thinking" }, data: { status: "idle" } })
        .catch(() => undefined);
      return;
    }

    // History BEFORE persisting the new user message, otherwise the orchestrator
    // appends the same turn again and the model sees it twice.
    const priorConversation = await getConversationForModel({
      userId: task.userId,
      chatId: session.chatId,
      userKey,
      maxMessages: 30,
    });

    await appendMessageToChat({
      chatId: session.chatId,
      role: "user",
      content: prompt,
      userKey,
    });

    const nativeSettings = isNative ? getNativeSettings() : null;
    if (isNative) {
      await startNativeCloudTask(taskId);
    }

    const ac = new AbortController();
    agentSignals.set(session.id, ac);

    const maxRunSeconds = nativeSettings?.cloudTasks.maxRunSeconds;
    if (isNative && maxRunSeconds && maxRunSeconds > 0) {
      // Hard safety abort slightly past the orchestrator's deadline so a stuck
      // provider stream can never keep a cloud task alive indefinitely.
      runTimer = setTimeout(() => ac.abort(), (maxRunSeconds + 60) * 1000);
      runTimer.unref?.();
    }

    const collector = createAgentTurnEventCollector();
    const wrappedSendEvent = (event: AgentSseEvent) => {
      collector.handle(event);
      noopSendEvent(event);
    };

    const completion = await runAgentExecution({
      sessionId: session.id,
      providerSessionId: session.chatId,
      userMessage: prompt,
      priorConversation,
      model: task.model ?? getAppSettings().models.default,
      sendEvent: wrappedSendEvent,
      signal: ac.signal,
      taskSource: task.source as TaskSource,
      viewerIsAdmin: isAdminUsername(task.user?.username),
      ...(maxRunSeconds ? { maxRunSeconds } : {}),
    });

    // A cancel that lands between LLM turns makes the orchestrator return
    // normally (it does not throw AbortError). Do not mark the task done or fire
    // the completion email/push in that case.
    if (ac.signal.aborted) {
      await prisma.mobileTask.update({
        where: { id: taskId },
        data: { status: "suppressed", completedAt: new Date() },
      });
      if (isNative) {
        await stopNativeCloudTask({ mobileTaskId: taskId, userKey, reason: "aborted" }).catch(
          () => undefined,
        );
      }
      return;
    }

    collector.flush();
    const toolCalls = collector.getToolCalls();
    const contentSegments = completion.contentSegments ?? collector.getContentSegments();
    const reasoningSegments = completion.reasoningSegments ?? collector.getReasoningSegments();
    await appendMessageToChat({
      chatId: session.chatId,
      role: "assistant",
      content: completion.content,
      reasoning: completion.reasoning,
      reasoningSegments: reasoningSegments.length ? reasoningSegments : undefined,
      contentSegments: contentSegments.length ? contentSegments : undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      userKey,
      usagePromptTokens: completion.usagePromptTokens,
      usageCompletionTokens: completion.usageCompletionTokens,
      usageTotalTokens: completion.usageTotalTokens,
      usageCachedTokens: completion.usageCachedTokens,
      energyJoules: completion.energyJoules,
      energyKwh: completion.energyKwh,
      energyDurationSeconds: completion.energyDurationSeconds,
      providerModel: completion.providerModel,
      ttftMs: completion.ttftMs,
      avgTokensPerSecond: completion.avgTokensPerSecond,
    });

    // Async title generation (mirrors the desktop chat-send path) so the
    // email subject + sidebar entry are meaningful instead of "New chat".
    if (priorConversation.filter((m) => m.role === "user").length === 0) {
      await maybeAutoGenerateChatTitle({
        userId: task.userId,
        chatId: session.chatId,
        userKey,
        userMessage: prompt,
        assistantMessage: completion.content,
        chatModel: task.model ?? getAppSettings().models.default,
        titleModel: effectiveTaskTitleModel(),
        force: true,
        providerSessionId: session.chatId,
        viewerIsAdmin: isAdminUsername(task.user?.username),
      }).catch(() => undefined);
    }

    const markedDone = await prisma.mobileTask.update({
      where: { id: taskId },
      data: { status: "done", completedAt: new Date() },
      select: { answeredFromDesktop: true },
    });

    // Native cloud tasks deliver a durable event to the desktop device's
    // inbox instead of email/ntfy — never dispatch the mobile notifier.
    if (isNative) {
      await completeNativeCloudTask({
        mobileTaskId: taskId,
        userKey,
        content: completion.content,
        agentSessionId: session.id,
      }).catch(() => undefined);
      return;
    }

    // Notify (email + push), unless the user already answered from desktop.
    if (markedDone.answeredFromDesktop) {
      await prisma.mobileTask.update({
        where: { id: taskId },
        data: { status: "suppressed" },
      });
      return;
    }

    if (notifyDispatcher) {
      try {
        await notifyDispatcher({
          taskId,
          userId: task.userId,
          userKey,
          source: task.source as TaskSource,
          emailAddress: task.emailAddress,
          answeredFromDesktop: false,
          chatId: task.chatId,
        });
      } catch (notifyErr) {
        console.error("[Task Notify Error]", notifyErr);
        // Notification failure does not un-done the task.
      }
    }
  } catch (error) {
    const aborted = (error as Error)?.name === "AbortError";
    const errMsg = aborted
      ? "Stopped by user"
      : error instanceof Error
        ? error.message
        : "Agent execution failed";
    await prisma.mobileTask.update({
      where: { id: taskId },
      data: {
        status: aborted ? "suppressed" : "error",
        errorMessage: aborted ? null : errMsg,
        completedAt: new Date(),
      },
    });
    if (!aborted) console.error("[Task Run Error]", error);
    if (isNative) {
      const keyForEvent =
        resolvedKeyBuffer ?? (await resolveUserKey(task.userId).catch(() => null));
      if (keyForEvent) {
        if (aborted) {
          await stopNativeCloudTask({ mobileTaskId: taskId, userKey: keyForEvent, reason: "aborted" }).catch(
            () => undefined,
          );
        } else {
          await failNativeCloudTask({ mobileTaskId: taskId, userKey: keyForEvent, errorMessage: errMsg }).catch(
            () => undefined,
          );
        }
      }
    }
    // A failed run must not leave the session claimed (thinking/executing), or
    // continuation replies stay blocked until the 15-minute sweeper.
    await prisma.agentSession
      .updateMany({
        where: { id: session.id, status: { in: ["thinking", "executing"] } },
        data: { status: aborted ? "idle" : "error", errorMessage: aborted ? null : errMsg },
      })
      .catch(() => undefined);
  } finally {
    if (runTimer) clearTimeout(runTimer);
    agentSignals.delete(session.id);
    endLiveRun(session.id);
  }
}

/**
 * Resolve a user's encryption key from the encryption layer, without requiring
 * the password. The mobile bearer path stored a session-wrapped copy on the
 * UserMobileToken row; the desktop path can pass it directly. To avoid storing
 * raw keys anywhere, we resolve via a per-user key cache populated by the
 * enqueuing route. Falls back to the guest key when AUTH_REQUIRED=false.
 */
type KeyResolver = (userId: string) => Promise<Buffer | null>;
let userKeyResolver: KeyResolver | null = null;

export function setUserKeyResolver(fn: KeyResolver): void {
  userKeyResolver = fn;
}

async function resolveUserKey(userId: string): Promise<Buffer | null> {
  // Guest/local mode: APP_ENCRYPTION_KEY is the shared user key.
  if (!env.AUTH_REQUIRED) {
    const { decodeKeyFromBase64 } = await import("@/lib/crypto");
    return decodeKeyFromBase64(env.APP_ENCRYPTION_KEY, "APP_ENCRYPTION_KEY");
  }
  const { decodeKeyFromBase64, decryptString } = await import("@/lib/crypto");
  const sessionKey = decodeKeyFromBase64(env.SESSION_ENCRYPTION_KEY, "SESSION_ENCRYPTION_KEY");

  const unwrap = async (cipher: string, label: string): Promise<Buffer> => {
    const userKeyBase64 = decryptString(cipher, sessionKey);
    return decodeKeyFromBase64(userKeyBase64, label);
  };

  // Mobile/email path: resolve from the most recent active mobile token.
  const token = await prisma.userMobileToken.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: "desc" },
    select: { wrappedUserKeyCipher: true },
  });
  if (token) return unwrap(token.wrappedUserKeyCipher, "mobile wrapped user key");

  // Desktop /m path: resolve from the most recent active cookie session. The
  // desktop /m page is cookie-authed and a user can run tasks without ever
  // pairing a phone — the Session row carries the same session-wrapped key.
  const session = await prisma.session.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { updatedAt: "desc" },
    select: { wrappedUserKey: true },
  });
  if (session) return unwrap(session.wrappedUserKey, "session wrapped user key");

  return userKeyResolver ? userKeyResolver(userId) : null;
}
