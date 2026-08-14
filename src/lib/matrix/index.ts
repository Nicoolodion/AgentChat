/**
 * Matrix / Conduit integration (Agent Matrix spec).
 *
 * Public entrypoint: `startMatrixBot()` (wired in instrumentation.ts). It boots
 * the bot client + task scheduler and registers the matrix agent tool. All
 * self-gating: a no-op when MATRIX_HOMESERVER_URL is unset, so deployments that
 * don't use Matrix pay zero cost.
 *
 * Module map:
 *  - client.ts      — Matrix CS API HTTP client (login, sync, send, history)
 *  - store.ts        — atomic file persistence under MATRIX_DATA_DIR
 *  - memory.ts       — multi-file memory + retrieval (personality/projects/facts/logs…)
 *  - tasks.ts        — task store + cron scheduling primitives
 *  - scheduler.ts    — periodic due-task runner
 *  - oversight.ts    — slash commands (/mode /tasks /task /memory …)
 *  - modes.ts        — runtime mode router (chat/agent/persona) reusing the agent pipeline
 *  - matrix-tool.ts  — Matrix-as-a-tool for the agent ReAct loop
 *  - bot.ts          — bot lifecycle + /sync loop (startMatrixBot)
 *  - notify.ts       — scheduled-task user notifications
 *  - output-sink.ts  — shared MatrixOutput accessor
 */
export { startMatrixBot, stopMatrixBot, isBotRunning } from "./bot";
export { isConfigured, botUserId, fullUserId, isOwner } from "./client";
export { getMatrixToolSchemas, matrixToolEnabled, executeMatrixTool, MATRIX_TOOL_PROMPT } from "./matrix-tool";
export { startTaskScheduler, stopTaskScheduler, isSchedulerRunning } from "./scheduler";
export { listTasks, createTask, getTask, pauseTask, resumeTask, deleteTask } from "./tasks";
export type { MatrixTask, RuntimeMode, RoomRole, TaskStatus, ModeStatus } from "./types";
export type { MatrixOutput } from "./modes";
export { resolveOwner, routeMessage } from "./modes";
export * as memory from "./memory";
