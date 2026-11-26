import { prisma } from "@/lib/prisma";

export async function enforceRateLimit(
  key: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<{ ok: boolean; retryAfterSeconds: number }> {
  const now = new Date();
  const resetAt = new Date(Date.now() + windowSeconds * 1000);

  // Fast path: atomic conditional increment. Only increments when the bucket
  // still has capacity and the window hasn't elapsed.
  const incremented = await prisma.rateLimitBucket.updateMany({
    where: { key, count: { lt: maxRequests }, resetAt: { gt: now } },
    data: { count: { increment: 1 } },
  });

  if (incremented.count > 0) {
    return { ok: true, retryAfterSeconds: 0 };
  }

  // Reset path: atomically claim an EXPIRED bucket (only one concurrent
  // requester can win this reset) then re-run the conditional increment.
  // This avoids the previous findUnique + upsert check-then-act TOCTOU where
  // concurrent requests at window rollover each passed the cap.
  const reset = await prisma.rateLimitBucket.updateMany({
    where: { key, resetAt: { lte: now } },
    // Reset to 0: the current request is charged by the reincrement below.
    // Writing 1 here double-counted it (and made maxRequests === 1 always fail).
    data: { count: 0, resetAt },
  });

  if (reset.count > 0) {
    const reincremented = await prisma.rateLimitBucket.updateMany({
      where: { key, count: { lt: maxRequests }, resetAt: { gt: now } },
      data: { count: { increment: 1 } },
    });
    if (reincremented.count > 0) {
      return { ok: true, retryAfterSeconds: 0 };
    }
    // Someone else already claimed the reset (or the cap is below the claimed
    // count): reject using the freshly written resetAt.
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
    return { ok: false, retryAfterSeconds };
  }

  // Absent bucket (no expired row to reset): create it atomically. If a
  // concurrent first request wins the race, our create is rejected by the
  // unique constraint; re-run the conditional increment instead of resetting
  // the winner's count (an upsert with `update: { count: 1 }` would under-count
  // every concurrent first request).
  try {
    await prisma.rateLimitBucket.create({ data: { key, count: 1, resetAt } });
    return { ok: true, retryAfterSeconds: 0 };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }

  const incrementedAfterCreate = await prisma.rateLimitBucket.updateMany({
    where: { key, count: { lt: maxRequests }, resetAt: { gt: now } },
    data: { count: { increment: 1 } },
  });
  if (incrementedAfterCreate.count > 0) {
    return { ok: true, retryAfterSeconds: 0 };
  }

  const existing = await prisma.rateLimitBucket.findUnique({ where: { key } });
  const retryAfterSeconds = existing
    ? Math.max(1, Math.ceil((existing.resetAt.getTime() - Date.now()) / 1000))
    : windowSeconds;
  return { ok: false, retryAfterSeconds };
}

/** Prisma unique-constraint violation (P2002) raised when a concurrent request
 *  created the bucket first. */
function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

/** Clear a bucket after a successful attempt so legitimate users are not
 *  punished by the failures that preceded their success. */
export async function resetRateLimit(key: string): Promise<void> {
  await prisma.rateLimitBucket.deleteMany({ where: { key } });
}

export async function cleanupExpiredBuckets(): Promise<number> {
  const result = await prisma.rateLimitBucket.deleteMany({
    where: { resetAt: { lte: new Date() } },
  });
  return result.count;
}
