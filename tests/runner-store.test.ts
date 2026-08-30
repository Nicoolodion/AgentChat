import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAgentSessionUpdateMany = vi.fn();
const mockAgentSessionFindUnique = vi.fn();
const mockAgentSessionFindMany = vi.fn();
const mockAgentToolCallUpdateMany = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    agentSession: {
      updateMany: (...args: unknown[]) => mockAgentSessionUpdateMany(...args),
      findUnique: (...args: unknown[]) => mockAgentSessionFindUnique(...args),
      findMany: (...args: unknown[]) => mockAgentSessionFindMany(...args),
    },
    agentToolCall: {
      updateMany: (...args: unknown[]) => mockAgentToolCallUpdateMany(...args),
    },
  },
}));

import {
  agentSignals,
  claimAgentSessionForRun,
  consumeGracefulStop,
  clearGracefulStop,
  requestGracefulStop,
  resetStuckSessions,
} from "@/lib/agent/runner-store";

describe("graceful-stop flag helpers", () => {
  beforeEach(() => {
    clearGracefulStop("s1");
  });

  it("sets and consumes the flag once", () => {
    requestGracefulStop("s1");
    expect(consumeGracefulStop("s1")).toBe(true);
    expect(consumeGracefulStop("s1")).toBe(false);
  });

  it("consume returns false when never requested", () => {
    expect(consumeGracefulStop("s1")).toBe(false);
  });

  it("clear removes the flag", () => {
    requestGracefulStop("s1");
    clearGracefulStop("s1");
    expect(consumeGracefulStop("s1")).toBe(false);
  });
});

describe("claimAgentSessionForRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("claims an idle/error/completed session via atomic updateMany", async () => {
    mockAgentSessionUpdateMany.mockResolvedValueOnce({ count: 1 });
    const r = await claimAgentSessionForRun("sess-1");
    expect(r).toEqual({ claimed: true });
    // Must transition ONLY from claimable states.
    const where = mockAgentSessionUpdateMany.mock.calls[0]![0]!.where;
    expect(where.id).toBe("sess-1");
    expect(where.status).toEqual({ in: ["idle", "error", "completed"] });
  });

  it("returns already_running when the atomic claim loses", async () => {
    mockAgentSessionUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockAgentSessionFindUnique.mockResolvedValueOnce({ id: "sess-1" });
    const r = await claimAgentSessionForRun("sess-1");
    expect(r).toEqual({ claimed: false, reason: "already_running" });
  });

  it("returns not_found when the row does not exist", async () => {
    mockAgentSessionUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockAgentSessionFindUnique.mockResolvedValueOnce(null);
    const r = await claimAgentSessionForRun("nope");
    expect(r).toEqual({ claimed: false, reason: "not_found" });
  });

  it("fails closed (not_found) when the DB throws", async () => {
    mockAgentSessionUpdateMany.mockRejectedValueOnce(new Error("db down"));
    const r = await claimAgentSessionForRun("sess-1");
    expect(r).toEqual({ claimed: false, reason: "not_found" });
  });
});

describe("resetStuckSessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentSignals.clear();
  });

  it("marks stuck sessions error and reconciles in-memory + tool rows", async () => {
    mockAgentSessionFindMany
      .mockResolvedValueOnce([{ id: "stuck-1" }]) // stuck thinking/executing
      .mockResolvedValueOnce([]); // no overdue
    mockAgentSessionUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockAgentToolCallUpdateMany.mockResolvedValueOnce({ count: 0 });

    agentSignals.set("stuck-1", new AbortController());
    const n = await resetStuckSessions();

    expect(n).toBe(1);
    // The stale in-memory controller is dropped so the session can be relaunched.
    expect(agentSignals.has("stuck-1")).toBe(false);
    expect(mockAgentToolCallUpdateMany).toHaveBeenCalledWith({
      where: { sessionId: { in: ["stuck-1"] }, status: "running" },
      data: { status: "error" },
    });
  });

  it("returns 0 when nothing is stuck", async () => {
    mockAgentSessionFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const n = await resetStuckSessions();
    expect(n).toBe(0);
    expect(mockAgentSessionUpdateMany).not.toHaveBeenCalled();
  });

  it("includes overdue (runDeadlineAt passed) sessions", async () => {
    mockAgentSessionFindMany
      .mockResolvedValueOnce([{ id: "stuck-1" }])
      .mockResolvedValueOnce([{ id: "overdue-1" }]);
    mockAgentSessionUpdateMany.mockResolvedValueOnce({ count: 2 });
    mockAgentToolCallUpdateMany.mockResolvedValueOnce({ count: 0 });

    const n = await resetStuckSessions();
    expect(n).toBe(2);
    const where = mockAgentSessionUpdateMany.mock.calls[0]![0]!.where;
    expect(where.id.in.sort()).toEqual(["overdue-1", "stuck-1"]);
  });
});
