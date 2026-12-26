/** Native inference quotas, concurrency slots and usage accounting. */
import { NativeApiError } from "@native-protocol";
import { getNativeSettings } from "@/lib/app-settings";
import { prisma } from "@/lib/prisma";

import { NATIVE_RATE_LIMITS, consumeNativeRateLimit } from "./rate-limit";

export function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function nextUtcMidnight(date: Date = new Date()): string {
  const next = new Date(date);
  next.setUTCHours(24, 0, 0, 0);
  return next.toISOString();
}

const activeByUser = new Map<string, number>();

export function getActiveInferenceCount(userId: string): number {
  return activeByUser.get(userId) ?? 0;
}

export function acquireInferenceSlot(userId: string): () => void {
  const max = getNativeSettings().inference.maxConcurrentRequests;
  const current = activeByUser.get(userId) ?? 0;
  if (max > 0 && current >= max) {
    throw new NativeApiError(
      "rate_limited",
      `Too many concurrent inference requests (limit ${max}).`,
      429,
      { details: { scope: "concurrency", max }, retryAfterSeconds: 2 },
    );
  }
  activeByUser.set(userId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activeByUser.get(userId) ?? 1) - 1;
    if (next <= 0) activeByUser.delete(userId);
    else activeByUser.set(userId, next);
  };
}

export function resetInferenceSlotsForTests(): void {
  activeByUser.clear();
}

/**
 * Per-device request rate limit + daily per-user token budget. Throws
 * NativeApiError (429) before any provider call when the request is refused.
 */
export async function checkInferenceQuota(input: {
  userId: string;
  deviceId: string;
  windowSeconds?: number;
}): Promise<void> {
  const settings = getNativeSettings();
  const rpm = settings.inference.requestsPerMinutePerDevice;
  if (rpm > 0) {
    const base = NATIVE_RATE_LIMITS.cloudToolPerDevice;
    await consumeNativeRateLimit(
      `inference:device:${input.deviceId}`,
      rpm,
      input.windowSeconds ?? base.windowSeconds,
    );
  }

  const budget = settings.inference.dailyTokenBudgetPerUser;
  if (budget > 0) {
    const dayKey = utcDayKey();
    const row = await prisma.nativeUsageDaily.findUnique({
      where: { userId_dayKey: { userId: input.userId, dayKey } },
    });
    const used = (row?.promptTokens ?? 0) + (row?.completionTokens ?? 0);
    if (used >= budget) {
      throw new NativeApiError(
        "quota_exceeded",
        `Daily token budget reached (${used}/${budget}). Try again after midnight UTC.`,
        429,
        {
          details: { budget, used, dayKey, resetsAt: nextUtcMidnight() },
          retryAfterSeconds: 60,
        },
      );
    }
  }
}

export async function recordNativeUsage(input: {
  userId: string;
  deviceId: string;
  model: string;
  kind: "chat" | "title" | "agent";
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  latencyMs?: number;
}): Promise<void> {
  const promptTokens = Math.max(0, Math.floor(input.promptTokens ?? 0));
  const completionTokens = Math.max(0, Math.floor(input.completionTokens ?? 0));
  const cachedTokens = Math.max(0, Math.floor(input.cachedTokens ?? 0));
  const dayKey = utcDayKey();

  await prisma.nativeUsageDaily.upsert({
    where: { userId_dayKey: { userId: input.userId, dayKey } },
    create: {
      userId: input.userId,
      dayKey,
      promptTokens,
      completionTokens,
      requestCount: 1,
    },
    update: {
      promptTokens: { increment: promptTokens },
      completionTokens: { increment: completionTokens },
      requestCount: { increment: 1 },
    },
  });

  await prisma.nativeUsageEvent.create({
    data: {
      userId: input.userId,
      deviceId: input.deviceId,
      model: input.model,
      kind: input.kind,
      promptTokens,
      completionTokens,
      cachedTokens,
      latencyMs: input.latencyMs !== undefined ? Math.max(0, Math.floor(input.latencyMs)) : null,
    },
  });
}
