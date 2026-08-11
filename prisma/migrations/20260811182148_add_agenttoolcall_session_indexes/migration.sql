-- CreateIndex
CREATE INDEX "AgentToolCall_sessionId_createdAt_idx" ON "AgentToolCall"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentToolCall_sessionId_status_idx" ON "AgentToolCall"("sessionId", "status");
