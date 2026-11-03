import { beforeEach, describe, expect, it, vi } from "vitest";

const mockEnforce = vi.fn();
const mockReset = vi.fn();

vi.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: (...args: unknown[]) => mockEnforce(...args),
  resetRateLimit: (...args: unknown[]) => mockReset(...args),
}));

import { enforceAuthRateLimit, resetAuthRateLimit } from "@/lib/auth-rate-limit";

describe("enforceAuthRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnforce.mockResolvedValue({ ok: true, retryAfterSeconds: 0 });
    mockReset.mockResolvedValue(undefined);
  });

  it("checks the per-IP and per-account buckets", async () => {
    const result = await enforceAuthRateLimit("login", "1.2.3.4", "Alice");
    expect(result.ok).toBe(true);
    expect(mockEnforce).toHaveBeenCalledTimes(2);
    expect(mockEnforce.mock.calls[0][0]).toBe("auth:login:ip:1.2.3.4");
    expect(mockEnforce.mock.calls[1][0]).toMatch(/^auth:login:account:/);
  });

  it("returns an exhausted IP bucket without checking the account bucket", async () => {
    mockEnforce.mockResolvedValueOnce({ ok: false, retryAfterSeconds: 42 });
    const result = await enforceAuthRateLimit("login", "1.2.3.4", "alice");
    expect(result).toEqual({ ok: false, retryAfterSeconds: 42 });
    expect(mockEnforce).toHaveBeenCalledTimes(1);
  });

  it("maps username casing and whitespace to the same account bucket", async () => {
    await enforceAuthRateLimit("login", "1.1.1.1", " Alice ");
    await enforceAuthRateLimit("login", "2.2.2.2", "alice");
    expect(mockEnforce.mock.calls[1][0]).toBe(mockEnforce.mock.calls[3][0]);
  });

  it("skips the account bucket when no username is available", async () => {
    await enforceAuthRateLimit("register", "1.2.3.4");
    expect(mockEnforce).toHaveBeenCalledTimes(1);
  });
});

describe("resetAuthRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReset.mockResolvedValue(undefined);
  });

  it("clears both buckets after a successful attempt", async () => {
    await resetAuthRateLimit("login", "1.2.3.4", "Alice");
    expect(mockReset).toHaveBeenCalledTimes(2);
  });

  it("clears only the IP bucket when no username is available", async () => {
    await resetAuthRateLimit("register", "1.2.3.4");
    expect(mockReset).toHaveBeenCalledTimes(1);
    expect(mockReset).toHaveBeenCalledWith("auth:register:ip:1.2.3.4");
  });
});
