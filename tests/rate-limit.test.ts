import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock prisma before importing the module under test.
const mockUpdateMany = vi.fn();
const mockFindUnique = vi.fn();
const mockUpsert = vi.fn();
const mockDeleteMany = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimitBucket: {
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      upsert: (...args: unknown[]) => mockUpsert(...args),
      deleteMany: (...args: unknown[]) => mockDeleteMany(...args),
    },
  },
}));

import { cleanupExpiredBuckets, enforceRateLimit } from "@/lib/rate-limit";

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
    mockFindUnique.mockResolvedValueOnce({ key: "key-3", count: MAX, resetAt: future });
    const r = await enforceRateLimit("key-3", MAX, WINDOW);
    expect(r.ok).toBe(false);
    expect(r.retryAfterSeconds).toBeGreaterThan(0);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("creates a fresh bucket via upsert when no row exists", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // full/expired path
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }); // nothing expired to claim
    mockFindUnique.mockResolvedValueOnce(null); // truly absent
    const r = await enforceRateLimit("key-new", MAX, WINDOW);
    expect(r.ok).toBe(true);
    expect(mockUpsert).toHaveBeenCalledTimes(1);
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
