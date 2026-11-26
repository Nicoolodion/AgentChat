/**
 * Shared registry to track active agent execution runs so they can be stopped.
 */

import { endLiveRun } from "./live-state";

export const agentSignals = new Map<string, AbortController>();
export const activeAgents = agentSignals;

/**
 * Graceful-stop flags, keyed by session id. When set, the orchestrator stops
 * after the currently-executing tool completes (at the next tool boundary)
 * instead of hard-aborting mid-tool. Cleared by the orchestrator when the run
 * finishes.
 */
export const agentGracefulStops = new Map<string, boolean>();

/** Request a graceful stop (finish the in-flight tool, then stop). */
export function requestGracefulStop(sessionId: string): void {
  agentGracefulStops.set(sessionId, true);
}

/** Check + clear a graceful-stop request for a session. */
export function consumeGracefulStop(sessionId: string): boolean {
  if (agentGracefulStops.get(sessionId)) {
    agentGracefulStops.delete(sessionId);
    return true;
  }
  return false;
}

export function clearGracefulStop(sessionId: string): void {
  agentGracefulStops.delete(sessionId);
}

/**
 * Atomically claim an agent session for execution by transitioning its status
 * from a "claimable" state (idle/error/completed) to "thinking". Returns true
 * iff this caller won the claim (exactly one concurrent caller can).
 *
 * This is the single shared mutual-exclusion point for all three agent-launch
 * entrypoints (messages route, execute route, run-task). Each must call this
 * BEFORE invoking runAgentExecution, so two intersecting launches can't both
 * pass their guards and double-run the same session. The orchestrator still
 * re-asserts `thinking` itself, but by then the row is already claimed.
 *
 * If the session is already thinking/executing (live), `agentSessionAlreadyRun`
 * is returned so the caller can surface a 409 instead of clobbering it.
 */
export type SessionClaimResult =
  | { claimed: true }
  | { claimed: false; reason: "already_running" | "not_found" };

export async function claimAgentSessionForRun(
  sessionId: string,
): Promise<SessionClaimResult> {
  const { prisma } = await import("@/lib/prisma");
  try {
    const result = await prisma.agentSession.updateMany({
      where: { id: sessionId, status: { in: ["idle", "error", "completed"] } },
      data: { status: "thinking", errorMessage: null, completedAt: null },
    });
    if (result.count > 0) return { claimed: true };
    // Count was 0: either already running, or the row doesn't exist.
    const existing = await prisma.agentSession.findUnique({
      where: { id: sessionId },
      select: { id: true },
    });
    if (!existing) return { claimed: false, reason: "not_found" };
    return { claimed: false, reason: "already_running" };
  } catch {
    return { claimed: false, reason: "not_found" };
  }
}

export async function resetStuckSessions(): Promise<number> {
  const { prisma } = await import("@/lib/prisma");
  const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
  const stuckSessions = await prisma.agentSession.findMany({
    where: {
      status: { in: ["thinking", "executing"] },
      updatedAt: { lt: fifteenMinutesAgo },
    },
    select: { id: true },
  });
  const ids = stuckSessions.map((s) => s.id);
  // Also reclaim sessions that blew past their wall-clock deadline (the
  // orchestrator may have died before enforcing it in-loop).
  const overdue = await prisma.agentSession.findMany({
    where: {
      status: { in: ["thinking", "executing"] },
      runDeadlineAt: { not: null, lt: new Date() },
      updatedAt: { gte: fifteenMinutesAgo },
    },
    select: { id: true },
  });
  for (const s of overdue) {
    if (!ids.includes(s.id)) ids.push(s.id);
  }
  if (ids.length === 0) {
    return 0;
  }
  const result = await prisma.agentSession.updateMany({
    where: {
      id: { in: ids },
    },
    data: {
      status: "error",
      errorMessage: "Session interrupted by server restart",
      completedAt: new Date(),
    },
  });
  for (const id of ids) {
    // Abort any controller we still hold, otherwise the orphaned orchestrator
    // keeps running and can later flip the row back to "completed".
    agentSignals.get(id)?.abort();
    agentSignals.delete(id);
    agentGracefulStops.delete(id);
    endLiveRun(id);
  }
  await prisma.agentToolCall.updateMany({
    where: {
      sessionId: { in: ids },
      status: "running",
    },
    data: { status: "error" },
  });
  return result.count;
}
