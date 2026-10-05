/**
 * Matrix integration — Matrix-as-a-tool for the agent (spec §11).
 *
 * Exposes the bot's Matrix transport + task store to the agent ReAct loop so
 * the agent can message the user autonomously, create recurring jobs, or query
 * past activity from within any reasoning chain. Schemas are OpenAI
 * ChatCompletionTool[]; the executor is dispatched by the orchestrator when the
 * matrix tool is enabled (MATRIX_HOMESERVER_URL set).
 *
 * Wiring: tool-schemas.ts appends the matrix schemas via getAgentToolSchemas
 * only when the caller opts in (a Matrix-bot/persona run). Being *configured*
 * (MATRIX_HOMESERVER_URL set) is not enough: the shared Matrix store is global,
 * so advertising these tools to an arbitrary web/mobile/email agent run would
 * expose other rooms, their history, and the scheduled-task store. The
 * orchestrator routes the `matrix_*` cases to executeMatrixTool(), gated by the
 * same per-run opt-in.
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions/completions";

import { isConfigured } from "./client";
import {
  createTask,
  deleteTask,
  listTasks,
  pauseTask,
  resumeTask,
  getTask,
} from "./tasks";
import { setModeForRoom } from "./memory";
import type { MatrixOutput } from "./modes";
import { runAutonomous } from "./modes";

/**
 * Lazy-init singleton output sink. The bot registers itself as the output so
 * the agent's matrix tool calls post to real rooms. Until registered, tool
 * calls return a clear "matrix not ready" error instead of touching anything.
 */
let outputSink: MatrixOutput | null = null;

export function registerMatrixOutput(out: MatrixOutput): void {
  outputSink = out;
}

/** Whether the matrix tool should be advertised to the agent. */
export function matrixToolEnabled(): boolean {
  return isConfigured();
}

const SCHEMAS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "matrix_send_message",
      description:
        "Send a Matrix message to a room the bot has joined. Use to reach the operator unprompted (persona/autonomous mode) or post to a specific room. Does NOT run in the sandbox.",
      parameters: {
        type: "object",
        properties: {
          room_id: {
            type: "string",
            description: "Target room id (e.g. !abc:server). Omit to use the control/general room.",
          },
          text: { type: "string", description: "Message body (Markdown supported)." },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_list_rooms",
      description: "List Matrix rooms the bot has joined, with member ids.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_room_history",
      description: "Fetch recent messages from a Matrix room for context.",
      parameters: {
        type: "object",
        properties: {
          room_id: { type: "string", description: "Room id" },
          limit: { type: "number", description: "Max messages (default 20, max 50)" },
        },
        required: ["room_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_create_task",
      description:
        "Create a scheduled/autonomous task. Runs the given instruction through a runtime mode at the given time. Schedule is immediate, an ISO timestamp (one-time), or a 5-field cron expression (recurring).",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string", description: "Full instruction for the task" },
          schedule: { type: "string", description: "immediate | ISO timestamp | 5-field cron" },
          mode: { type: "string", enum: ["chat", "agent", "persona"] },
          notify_user: { type: "boolean", default: false },
          target_room: { type: "string", description: "Room id for output (optional)" },
        },
        required: ["name", "description", "schedule", "mode"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_list_tasks",
      description: "List scheduled tasks (all, or filtered by status).",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["pending", "running", "completed", "failed", "paused"] },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_task_control",
      description: "Pause, resume, or delete a task by id.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["pause", "resume", "delete", "detail"] },
          task_id: { type: "string" },
        },
        required: ["action", "task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "matrix_set_mode",
      description: "Set the runtime mode (chat/agent/persona) for a room.",
      parameters: {
        type: "object",
        properties: {
          room_id: { type: "string" },
          mode: { type: "string", enum: ["chat", "agent", "persona"] },
        },
        required: ["room_id", "mode"],
      },
    },
  },
];

/**
 * Return the matrix tool schemas only when BOTH the integration is configured
 * AND the current run explicitly opted in (a Matrix agent/persona run). The
 * opt-in is required so a normal web/mobile/email agent session can never see
 * the shared Matrix rooms or scheduled-task store.
 */
export function getMatrixToolSchemas(enabled = false): ChatCompletionTool[] {
  return enabled && matrixToolEnabled() ? SCHEMAS : [];
}

/** Documentation line appended to the agent system prompt when enabled. */
export const MATRIX_TOOL_PROMPT = `
### Matrix (private homeserver)
- matrix_send_message(room_id?, text) — message a room (omit room_id for the control room). Use to notify the operator unprompted.
- matrix_list_rooms() — joined rooms + members
- matrix_room_history(room_id, limit?) — recent messages for context
- matrix_create_task(name, description, schedule, mode, notify_user?, target_room?) — schedule autonomous/recurring work. schedule: "immediate" | ISO timestamp | 5-field cron (min hour dom month dow).
- matrix_list_tasks(status?) — scheduled tasks
- matrix_task_control(action, task_id) — pause | resume | delete | detail
- matrix_set_mode(room_id, mode) — switch a room between chat/agent/persona
`;

export type ToolExecResult = { ok: boolean; result?: unknown; error?: string };

/**
 * Execute a matrix tool call. Invoked by the orchestrator's executeSandboxTool
 * dispatch for any `matrix_*` tool name when matrixToolEnabled() is true.
 */
export async function executeMatrixTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolExecResult> {
  if (!matrixToolEnabled()) {
    return { ok: false, error: "Matrix integration is not enabled on the server." };
  }
  try {
    switch (toolName) {
      case "matrix_send_message":
        return await tSendMessage(args);
      case "matrix_list_rooms":
        return await tListRooms();
      case "matrix_room_history":
        return await tRoomHistory(args);
      case "matrix_create_task":
        return await tCreateTask(args);
      case "matrix_list_tasks":
        return await tListTasks(args);
      case "matrix_task_control":
        return await tTaskControl(args);
      case "matrix_set_mode":
        return await tSetMode(args);
      default:
        return { ok: false, error: `Unknown matrix tool: ${toolName}` };
    }
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? "matrix tool failed" };
  }
}

async function ensureOutput(): Promise<MatrixOutput> {
  if (!outputSink) {
    throw new Error(
      "Matrix output sink not registered (bot is not running). Start the matrix bot service.",
    );
  }
  return outputSink;
}

async function tSendMessage(args: Record<string, unknown>): Promise<ToolExecResult> {
  const out = await ensureOutput();
  const text = String(args.text ?? "").trim();
  if (!text) return { ok: false, error: "text is required" };
  const roomId = String(args.room_id ?? "").trim() || out.controlRoom();
  if (!roomId) {
    return { ok: false, error: "No room_id given and no control room is configured." };
  }
  await out.send(roomId, text);
  return { ok: true, result: { sent: true, room_id: roomId } };
}

async function tListRooms(): Promise<ToolExecResult> {
  const { listRooms } = await import("./client");
  const rooms = await listRooms();
  return { ok: true, result: { rooms: rooms.map((r) => ({ room_id: r.roomId, name: r.name, members: r.members })) } };
}

async function tRoomHistory(args: Record<string, unknown>): Promise<ToolExecResult> {
  const { getRoomHistory } = await import("./client");
  const roomId = String(args.room_id ?? "").trim();
  if (!roomId) return { ok: false, error: "room_id is required" };
  const limit = Math.min(Math.max(Number(args.limit ?? 20), 1), 50);
  const events = await getRoomHistory(roomId, limit);
  return { ok: true, result: { events } };
}

async function tCreateTask(args: Record<string, unknown>): Promise<ToolExecResult> {
  const name = String(args.name ?? "").trim();
  const description = String(args.description ?? "").trim();
  const schedule = String(args.schedule ?? "immediate").trim();
  const mode = String(args.mode ?? "agent");
  if (!name || !description) return { ok: false, error: "name and description are required" };
  const task = await createTask({
    name,
    description,
    schedule,
    mode: (["chat", "agent", "persona"].includes(mode) ? mode : "agent") as "chat" | "agent" | "persona",
    owner: "agent",
    notifyUser: Boolean(args.notify_user),
    targetRoom: args.target_room ? String(args.target_room) : null,
  });
  // Immediate tasks run on the next scheduler tick (claimTask in scheduler).
  return { ok: true, result: { id: task.id, next_run_at: task.nextRunAt, status: task.status } };
}

async function tListTasks(args: Record<string, unknown>): Promise<ToolExecResult> {
  const status = String(args.status ?? "");
  const tasks = await listTasks();
  const filtered = status ? tasks.filter((t) => t.status === status) : tasks;
  return {
    ok: true,
    result: {
      tasks: filtered.map((t) => ({
        id: t.id,
        name: t.name,
        schedule: t.schedule,
        mode: t.mode,
        status: t.status,
        next_run_at: t.nextRunAt,
        run_count: t.runCount,
      })),
    },
  };
}

async function tTaskControl(args: Record<string, unknown>): Promise<ToolExecResult> {
  const action = String(args.action ?? "");
  const id = String(args.task_id ?? "");
  if (!id) return { ok: false, error: "task_id is required" };
  if (action === "pause") {
    const t = await pauseTask(id);
    return t ? { ok: true, result: { id: t.id, status: t.status } } : { ok: false, error: "not found" };
  }
  if (action === "resume") {
    const t = await resumeTask(id);
    return t ? { ok: true, result: { id: t.id, status: t.status, next_run_at: t.nextRunAt } } : { ok: false, error: "not found" };
  }
  if (action === "delete") {
    const ok = await deleteTask(id);
    return ok ? { ok: true, result: { deleted: id } } : { ok: false, error: "not found" };
  }
  if (action === "detail") {
    const t = await getTask(id);
    return t ? { ok: true, result: t } : { ok: false, error: "not found" };
  }
  return { ok: false, error: `unknown action: ${action}` };
}

async function tSetMode(args: Record<string, unknown>): Promise<ToolExecResult> {
  const roomId = String(args.room_id ?? "");
  const mode = String(args.mode ?? "");
  if (!roomId) return { ok: false, error: "room_id is required" };
  if (!["chat", "agent", "persona"].includes(mode)) return { ok: false, error: "invalid mode" };
  await setModeForRoom(roomId, mode as "chat" | "agent" | "persona");
  return { ok: true, result: { room_id: roomId, mode } };
}

/**
 * Run a scheduled task instruction through the mode router (called by the
 * scheduler). Lives in the tool module so the scheduler has a single entrypoint
 * that matches the agent-tool semantics.
 */
export async function runScheduledTask(input: {
  instruction: string;
  mode: "chat" | "agent" | "persona";
  targetRoom?: string | null;
}): Promise<{ content: string; trace?: string }> {
  const out = await ensureOutput();
  return runAutonomous(input.instruction, input.mode, out, input.targetRoom ?? null);
}
