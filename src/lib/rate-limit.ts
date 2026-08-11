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
    data: { count: 1, resetAt },
  });

  if (reset.count > 0) {
    const reincremented = await prisma.rateLimitBucket.updateMany({
      where: { key, count: { lt: maxRequests }, resetAt: { gt: now } },
      data: { count: { increment: 1 } },
    });
    if (reincremented.count > 0 || reset.count > 0) {
      return { ok: true, retryAfterSeconds: 0 };
    }
  }

  // Absent bucket (no expired row to reset): last-resort create. upsert is
  // acceptable here because the row truly doesn't exist yet.
  const existing = await prisma.rateLimitBucket.findUnique({ where: { key } });
  if (!existing) {
    await prisma.rateLimitBucket.upsert({
      where: { key },
      create: { key, count: 1, resetAt },
      update: { count: 1, resetAt },
    });
    return { ok: true, retryAfterSeconds: 0 };
  }

  const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt.getTime() - Date.now()) / 1000));
  return { ok: false, retryAfterSeconds };
}

export async function cleanupExpiredBuckets(): Promise<number> {
  const result = await prisma.rateLimitBucket.deleteMany({
    where: { resetAt: { lte: new Date() } },
  });
  return result.count;
}
