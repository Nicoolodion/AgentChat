/**
 * Matrix integration — shared types.
 *
 * Implements the runtime-mode + task/memory architecture from the Agent Matrix
 * implementation spec: three selectable modes (chat / agent / persona), a
 * file-based multi-file memory system, a cron/task scheduler, and oversight
 * slash-commands. See `Agent_matrix_implementation_spec.md`.
 */

/** Runtime modes for a conversation (spec §7). */
export type RuntimeMode = "chat" | "agent" | "persona";

export const RUNTIME_MODES: readonly RuntimeMode[] = ["chat", "agent", "persona"] as const;

export function isRuntimeMode(value: string): value is RuntimeMode {
  return (RUNTIME_MODES as readonly string[]).includes(value);
}

/** Logical role a room plays (spec §5). */
export type RoomRole = "general" | "control" | "thoughts";

export const ROOM_ROLES: readonly RoomRole[] = ["general", "control", "thoughts"] as const;

export function isRoomRole(value: string): value is RoomRole {
  return (ROOM_ROLES as readonly string[]).includes(value);
}

/** Status of a scheduled/autonomous task (spec §9.2). */
export type TaskStatus = "pending" | "running" | "completed" | "failed" | "paused";

export const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "running",
  "completed",
  "failed",
  "paused",
] as const;

/** Who may own a task. `Agent` is the bot/agent; `User` is the human operator. */
export type TaskOwner = "user" | "agent";

/** A task in the file-based task store (spec §9.2). */
export type MatrixTask = {
  id: string;
  name: string;
  description: string;
  /** "immediate" | ISO timestamp | 5-field cron expression (spec §9.1). */
  schedule: string;
  mode: RuntimeMode;
  owner: TaskOwner;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  status: TaskStatus;
  runCount: number;
  history: TaskRunRecord[];
  notifyUser: boolean;
  targetRoom: string | null;
};

export type TaskRunRecord = {
  startedAt: string;
  finishedAt: string;
  status: Exclude<TaskStatus, "paused">;
  output: string | null;
  error: string | null;
  /** Truncated reasoning/tool trace for oversight (spec §10.2). */
  trace: string | null;
};

/** Per-room + global mode state (spec §8.2 mode_status.json). */
export type ModeStatus = {
  global: RuntimeMode;
  rooms: Record<string, RuntimeMode>;
};

/** Conversation recall index for quick context (spec §8.2). */
export type ConversationSummary = {
  roomId: string;
  eventId: string;
  summary: string;
  createdAt: string;
};

export type ConversationIndex = {
  rooms: Record<string, ConversationSummary[]>;
};

/** A resolved room with its role + display name. */
export type ResolvedRoom = {
  roomId: string;
  role: RoomRole;
  name: string;
};

/** Normalized inbound message handed to the mode router. */
export type InboundMessage = {
  roomId: string;
  eventId: string;
  sender: string;
  body: string;
  /** Room display name (best-effort) for memory/logging. */
  roomName: string;
  ts: number;
};
