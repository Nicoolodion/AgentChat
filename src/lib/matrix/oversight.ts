/**
 * Matrix integration — oversight slash commands (spec §10).
 *
 * Implemented as messages in the command/control room (and DMs). Each command
 * replies with a notice. Commands are parsed here; persistence is delegated to
 * the memory/tasks modules. The bot decides whether a message is a command
 * (starts with `/`) and routes to handleCommand() instead of a mode pipeline.
 */
import { env } from "@/lib/env";
import {
  createTask,
  deleteTask,
  describeSchedule,
  getTask,
  listTasks,
  pauseTask,
  resumeTask,
} from "./tasks";
import {
  getModeForRoom,
  getModeStatus,
  readFacts,
  readPersonality,
  readProjects,
  readRecentLogs,
  readTodayLog,
  setModeForRoom,
} from "./memory";
import type { InboundMessage, RuntimeMode } from "./types";
import { isRuntimeMode } from "./types";

export type CommandResult = { handled: boolean; reply?: string };

/** Parse + dispatch a slash command. Returns handled=false if not a command. */
export async function handleCommand(
  input: InboundMessage,
): Promise<CommandResult> {
  const body = input.body.trim();
  if (!body.startsWith("/")) return { handled: false };

  const [cmd, ...rest] = body.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  const lower = cmd.toLowerCase();

  switch (lower) {
    case "mode":
      return { handled: true, reply: await cmdMode(input, arg) };
    case "tasks":
      return { handled: true, reply: await cmdTasks(arg) };
    case "task":
      return { handled: true, reply: await cmdTask(rest) };
    case "memory":
      return { handled: true, reply: await cmdMemory(arg) };
    case "logs":
      return { handled: true, reply: await cmdLogs(arg) };
    case "status":
      return { handled: true, reply: await cmdStatus(input) };
    case "help":
      return { handled: true, reply: HELP_TEXT };
    case "room":
      return { handled: true, reply: await cmdRoomInfo(input) };
    default:
      return { handled: true, reply: `Unknown command: /${cmd}. Try /help.` };
  }
}

// ── /mode [chat|agent|persona] ─────────────────────────────────────────────

async function cmdMode(input: InboundMessage, arg: string): Promise<string> {
  if (!arg) {
    const current = await getModeForRoom(input.roomId);
    const status = await getModeStatus();
    return `Room mode: **${current}** (global default: ${status.global})\nSet with: /mode chat | agent | persona`;
  }
  if (!isRuntimeMode(arg)) {
    return `Invalid mode "${arg}". Choose: chat, agent, persona.`;
  }
  await setModeForRoom(input.roomId, arg as RuntimeMode);
  return `Mode for this room set to **${arg}**.`;
}

// ── /tasks [active|pending|all] ─────────────────────────────────────────────

async function cmdTasks(arg: string): Promise<string> {
  const tasks = await listTasks();
  if (!tasks.length) return "No tasks defined. Create one with: /task create <name> | <cron-or-iso-or-immediate> | <mode> | <description>";
  const filter = arg.toLowerCase();
  const filtered = tasks.filter((t) => {
    if (filter === "active") return t.status === "running" || t.status === "pending";
    if (filter === "pending") return t.status === "pending";
    if (filter === "paused") return t.status === "paused";
    if (filter === "failed") return t.status === "failed";
    return true;
  });
  const lines = filtered.map(
    (t) =>
      `- \`${t.id}\` **${t.name}** [${t.status}] ${describeSchedule(t.schedule)}` +
      ` mode=${t.mode} next=${t.nextRunAt ?? "—"}` +
      (t.runCount ? ` runs=${t.runCount}` : ""),
  );
  return `Tasks (${filtered.length}/${tasks.length}):\n${lines.join("\n")}`;
}

// ── /task <subcommand|id> ─────────────────────────────────────────────────

async function cmdTask(rest: string[]): Promise<string> {
  const [first, ...more] = rest;
  if (!first) return "Usage: /task <id> | /task create <name> | <schedule> | <mode> | <description> | /task pause|resume|delete <id>";

  if (first === "create") return cmdTaskCreate(more);
  const action = first.toLowerCase();
  if (["pause", "resume", "delete"].includes(action)) {
    const id = more[0];
    if (!id) return `Usage: /task ${action} <id>`;
    if (action === "pause") {
      const t = await pauseTask(id);
      return t ? `Paused \`${t.id}\` (${t.name}).` : `Task ${id} not found.`;
    }
    if (action === "resume") {
      const t = await resumeTask(id);
      return t ? `Resumed \`${t.id}\` (${t.name}); next ${t.nextRunAt ?? "immediate"}.` : `Task ${id} not found.`;
    }
    const ok = await deleteTask(id);
    return ok ? `Deleted task \`${id}\`.` : `Task ${id} not found.`;
  }

  // Treat first as a task id: detail view.
  const t = await getTask(first);
  if (!t) return `Task ${first} not found.`;
  const last = t.history.at(-1);
  return [
    `**${t.name}** (\`${t.id}\`)`,
    `Schedule: ${describeSchedule(t.schedule)}`,
    `Mode: ${t.mode} • Owner: ${t.owner} • Status: ${t.status}`,
    `Runs: ${t.runCount} • Last: ${t.lastRunAt ?? "never"} • Next: ${t.nextRunAt ?? "—"}`,
    `Notify user: ${t.notifyUser} • Target room: ${t.targetRoom ?? "control"}`,
    `Description: ${t.description}`,
    last
      ? `Last run: ${last.status} @ ${last.startedAt}` +
        `${last.error ? ` — err: ${last.error}` : ""}` +
        `${last.trace ? `\n\`\`\`\n${last.trace.slice(0, 1500)}\n\`\`\`` : ""}`
      : "(never run)",
  ].join("\n");
}

async function cmdTaskCreate(parts: string[]): Promise<string> {
  // Format: <name> | <schedule> | <mode> | <description>
  const joined = parts.join(" ");
  const segs = joined.split("|").map((s) => s.trim());
  if (segs.length < 4) {
    return "Usage: /task create <name> | <cron|iso|immediate> | <chat|agent|persona> | <description>";
  }
  const [name, schedule, modeRaw, description] = segs;
  const mode = isRuntimeMode(modeRaw) ? (modeRaw as RuntimeMode) : "agent";
  try {
    const t = await createTask({ name, description, schedule, mode, owner: "user", notifyUser: true });
    return `Created task \`${t.id}\` (${t.name}); next ${t.nextRunAt ?? "—"}.`;
  } catch (err) {
    return `Failed to create task: ${(err as Error).message}`;
  }
}

// ── /memory [personality|projects|facts|index] ─────────────────────────────

async function cmdMemory(arg: string): Promise<string> {
  const which = arg.toLowerCase() || "personality";
  let content = "";
  if (which === "personality") content = await readPersonality();
  else if (which === "projects") content = await readProjects();
  else if (which === "facts") content = await readFacts();
  else if (which === "index") {
    return "Conversation index is per-room; summaries are injected automatically. See /status for room mode.";
  } else {
    return "Usage: /memory personality|projects|facts";
  }
  const trimmed = content.trim();
  if (!trimmed) return `(${which} memory is empty)`;
  return `### ${which}\n${truncate(trimmed, 1800)}`;
}

// ── /logs [today|recent|<n>] ──────────────────────────────────────────────

async function cmdLogs(arg: string): Promise<string> {
  if (arg === "recent") return truncate(await readRecentLogs(3), 1800);
  const n = Number(arg);
  if (!Number.isNaN(n) && n > 0) return truncate(await readRecentLogs(Math.min(n, 7)), 1800);
  return truncate(await readTodayLog(), 1800);
}

// ── /status ───────────────────────────────────────────────────────────────

async function cmdStatus(input: InboundMessage): Promise<string> {
  const mode = await getModeForRoom(input.roomId);
  const status = await getModeStatus();
  const tasks = await listTasks();
  const due = tasks.filter((t) => t.status === "pending").length;
  return [
    `**Matrix agent status**`,
    `configured: ${env.MATRIX_HOMESERVER_URL ? "yes" : "no"} • server: ${env.MATRIX_SERVER_NAME ?? "(derived)"}`,
    `this room mode: **${mode}** (global: ${status.global})`,
    `rooms tracked: ${Object.keys(status.rooms).length}`,
    `tasks: ${tasks.length} total • ${due} pending`,
  ].join("\n");
}

// ── /room — show this room's identity + role ──────────────────────────────

async function cmdRoomInfo(input: InboundMessage): Promise<string> {
  const rooms = parseRoomMap();
  const entry = rooms[input.roomId];
  return `Room: \`${input.roomId}\`\nName: ${input.roomName}\nRole: ${entry?.role ?? "general"}`;
}

/** Parse MATRIX_ROOM_MAP "roomId:role,..." into a lookup. */
export function parseRoomMap(
  rawMap: string | undefined = env.MATRIX_ROOM_MAP,
): Record<string, { role: import("./types").RoomRole }> {
  const out: Record<string, { role: import("./types").RoomRole }> = {};
  const raw = rawMap;
  if (!raw) return out;
  for (const pair of raw.split(",")) {
    // Room IDs/aliases contain a colon ("!opaque:server"), so split on the LAST
    // one: "<roomId>:<role>".
    const trimmed = pair.trim();
    const sep = trimmed.lastIndexOf(":");
    if (sep <= 0) continue;
    const roomId = trimmed.slice(0, sep).trim();
    const role = trimmed.slice(sep + 1).trim();
    if (!roomId) continue;
    out[roomId] = {
      role: role === "control" || role === "thoughts" ? (role as import("./types").RoomRole) : "general",
    };
  }
  return out;
}

export function roleForRoom(roomId: string, isDm: boolean): import("./types").RoomRole {
  const map = parseRoomMap();
  if (map[roomId]?.role) return map[roomId].role;
  return isDm ? "general" : "general";
}

function truncate(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

const HELP_TEXT = `**Matrix agent commands** (command/control room or DM)

\`/mode [chat|agent|persona]\` — show or set this room's runtime mode
\`/status\` — bot + task + memory overview
\`/tasks [active|pending|paused|failed]\` — list tasks
\`/task <id>\` — task detail (schedule, history, last trace)
\`/task create <name> | <cron|iso|immediate> | <mode> | <description>\`
\`/task pause|resume|delete <id>\`
\`/memory [personality|projects|facts]\` — inspect a memory file
\`/logs [today|recent|<n>]\` — recent action logs
\`/room\` — this room's identity + role
\`/help\` — this message

Cron is 5-field (min hour dom month dow), e.g. \`30 12 * * *\` = daily 12:30.`;
