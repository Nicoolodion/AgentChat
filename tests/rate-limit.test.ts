import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock prisma before importing the module under test.
const mockUpdateMany = vi.fn();
const mockFindUnique = vi.fn();
const mockCreate = vi.fn();
const mockDeleteMany = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimitBucket: {
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      create: (...args: unknown[]) => mockCreate(...args),
      deleteMany: (...args: unknown[]) => mockDeleteMany(...args),
    },
  },
}));

import { cleanupExpiredBuckets, enforceRateLimit, resetRateLimit } from "@/lib/rate-limit";

const MAX = 5;
const WINDOW = 60;

describe("enforceRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows a request when the bucket has capacity (atomic increment wins)", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    const r = await enforceRateLimit("key-1", MAX, WINDOW);
    expect(r.ok).toBe(true);
    // Fast path: the first updateMany must be the conditional increment.
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("claims an expired bucket and re-increments atomically", async () => {
    // Fast path misses (bucket full or expired), reset claims the expired row.
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // conditional inc -> 0
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }); // reset claims expired row
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }); // re-increment after reset
    const r = await enforceRateLimit("key-2", MAX, WINDOW);
    expect(r.ok).toBe(true);
    expect(mockUpdateMany).toHaveBeenCalledTimes(3);
  });

  it("rejects when the bucket is exhausted and not expired", async () => {
    const future = new Date(Date.now() + 30_000);
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // full
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // not expired -> no reset
    mockCreate.mockRejectedValueOnce({ code: "P2002" }); // row exists (unique key)
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // post-create increment still full
    mockFindUnique.mockResolvedValueOnce({ key: "key-3", count: MAX, resetAt: future });
    const r = await enforceRateLimit("key-3", MAX, WINDOW);
    expect(r.ok).toBe(false);
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("rejects on the reset path when the re-increment does not fit the cap", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // fast-path increment misses
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }); // reset claims an expired row
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // re-increment cannot fit (max=1)
    const r = await enforceRateLimit("key-reset-full", 1, WINDOW);
    expect(r.ok).toBe(false);
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("creates a fresh bucket atomically when no row exists", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // full/expired path
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // nothing expired to claim
    mockCreate.mockResolvedValueOnce({ key: "key-new", count: 1 });
    const r = await enforceRateLimit("key-new", MAX, WINDOW);
    expect(r.ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith({
      data: { key: "key-new", count: 1, resetAt: expect.any(Date) },
    });
  });

  it("does not reset the count when a concurrent create wins the race", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // full/expired path
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // nothing expired to claim
    mockCreate.mockRejectedValueOnce({ code: "P2002" }); // concurrent request created it
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }); // conditional re-increment wins
    const r = await enforceRateLimit("key-race", MAX, WINDOW);
    expect(r.ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    // Never an upsert with `update: { count: 1 }` that would under-count.
    expect(mockUpdateMany).toHaveBeenLastCalledWith({
      where: { key: "key-race", count: { lt: MAX }, resetAt: { gt: expect.any(Date) } },
      data: { count: { increment: 1 } },
    });
  });
});

describe("resetRateLimit", () => {
  it("deletes the bucket for the given key", async () => {
    mockDeleteMany.mockResolvedValueOnce({ count: 1 });
    await resetRateLimit("key-reset");
    expect(mockDeleteMany).toHaveBeenCalledWith({ where: { key: "key-reset" } });
  });
});

describe("cleanupExpiredBuckets", () => {
  it("deletes expired buckets and returns the count", async () => {
    mockDeleteMany.mockResolvedValueOnce({ count: 7 });
    const n = await cleanupExpiredBuckets();
    expect(n).toBe(7);
    expect(mockDeleteMany).toHaveBeenCalledWith({
      where: { resetAt: { lte: expect.any(Date) } },
    });
  });
});
