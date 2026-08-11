/**
 * Shared registry to track active agent execution runs so they can be stopped.
 */

export const agentSignals = new Map<string, AbortController>();
export const activeAgents = agentSignals;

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
    agentSignals.delete(id);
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
