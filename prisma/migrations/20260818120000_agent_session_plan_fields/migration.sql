-- Agent session plan/step/deadline fields
-- Persist the agent's working plan snapshot + last step label so a page
-- refresh or server restart can reconstruct in-flight progress, plus the
-- wall-clock run deadline for the run-budget guard.

ALTER TABLE "AgentSession" ADD COLUMN "planSnapshot" TEXT;
ALTER TABLE "AgentSession" ADD COLUMN "lastStep" TEXT;
ALTER TABLE "AgentSession" ADD COLUMN "runDeadlineAt" DATETIME;
