/**
 * Matrix integration — task store + scheduling primitives (spec §9).
 *
 * Tasks live in tasks.json under MATRIX_DATA_DIR. The scheduler (scheduler.ts)
 * polls this store and runs due tasks through the mode router. CRUD here is
 * all the matrix tool + oversight commands need. Cron is a 5-field expression
 * (min hour dom month dow) plus the special "immediate" and ISO-timestamp forms
 * from the spec.
 */
import { randomBytes } from "node:crypto";

import { env } from "@/lib/env";
import { readJsonFile, writeJsonFileAtomic, withLock, matrixDir } from "./store";
import type { MatrixTask, TaskRunRecord, TaskStatus, RuntimeMode } from "./types";
import { isRuntimeMode } from "./types";

const TASKS_FILE = "tasks.json";
type TaskStore = { tasks: MatrixTask[] };

async function load(): Promise<TaskStore> {
  const store = await readJsonFile<TaskStore>(matrixDir(TASKS_FILE), { tasks: [] });
  // Self-heal: ensure arrays/fields exist after a hand-edit.
  if (!Array.isArray(store.tasks)) store.tasks = [];
  return store;
}

async function save(store: TaskStore): Promise<void> {
  await writeJsonFileAtomic(matrixDir(TASKS_FILE), store);
}

export async function listTasks(): Promise<MatrixTask[]> {
  const store = await load();
  return [...store.tasks].sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
}

export async function getTask(id: string): Promise<MatrixTask | null> {
  const store = await load();
  return store.tasks.find((t) => t.id === id) ?? null;
}

export type CreateTaskInput = {
  name: string;
  description: string;
  schedule: string;
  mode?: RuntimeMode;
  owner?: "user" | "agent";
  notifyUser?: boolean;
  targetRoom?: string | null;
};

export async function createTask(input: CreateTaskInput): Promise<MatrixTask> {
  const mode: RuntimeMode = input.mode && isRuntimeMode(input.mode) ? input.mode : "agent";
  const now = new Date().toISOString();
  const schedule = (input.schedule ?? "immediate").trim() || "immediate";
  // Reject malformed schedules here so a bad expression cannot be stored as a
  // task that is listed but never runs (the admin API validated separately).
  if (!isValidSchedule(schedule)) {
    throw new Error(
      `Invalid schedule "${schedule}". Use "immediate", an ISO timestamp, or a 5-field cron expression.`,
    );
  }
  const task: MatrixTask = {
    id: `task-${randomBytes(6).toString("hex")}`,
    name: input.name.slice(0, 120) || "Untitled task",
    description: input.description,
    schedule,
    mode,
    owner: input.owner ?? "agent",
    createdAt: now,
    updatedAt: now,
    lastRunAt: null,
    nextRunAt: schedule === "immediate" ? now : computeNextRun(schedule, new Date())?.toISOString() ?? null,
    status: "pending",
    runCount: 0,
    history: [],
    notifyUser: input.notifyUser ?? false,
    targetRoom: input.targetRoom ?? null,
  };
  await withLock(TASKS_FILE, async () => {
    const store = await load();
    store.tasks.push(task);
    await save(store);
  });
  return task;
}

export async function updateTaskStatus(
  id: string,
  status: TaskStatus,
  patch: Partial<MatrixTask> = {},
): Promise<MatrixTask | null> {
  return withLock(TASKS_FILE, async () => {
    const store = await load();
    const task = store.tasks.find((t) => t.id === id);
    if (!task) return null;
    Object.assign(task, patch);
    task.status = status;
    task.updatedAt = new Date().toISOString();
    await save(store);
    return task;
  });
}

export async function pauseTask(id: string): Promise<MatrixTask | null> {
  return updateTaskStatus(id, "paused", { nextRunAt: null });
}

export async function resumeTask(id: string): Promise<MatrixTask | null> {
  return updateTaskStatus(id, "pending", {
    nextRunAt: computeNextRun(((await getTask(id))?.schedule ?? "immediate"), new Date())?.toISOString() ?? null,
  });
}

export async function deleteTask(id: string): Promise<boolean> {
  return withLock(TASKS_FILE, async () => {
    const store = await load();
    const before = store.tasks.length;
    store.tasks = store.tasks.filter((t) => t.id !== id);
    await save(store);
    return store.tasks.length < before;
  });
}

/** Append a run record + advance nextRunAt (reschedules recurring tasks). */
export async function recordTaskRun(
  id: string,
  record: TaskRunRecord,
): Promise<MatrixTask | null> {
  return withLock(TASKS_FILE, async () => {
    const store = await load();
    const task = store.tasks.find((t) => t.id === id);
    if (!task) return null;
    task.history.push(record);
    if (task.history.length > 50) task.history = task.history.slice(-50);
    task.lastRunAt = record.startedAt;
    task.runCount += 1;
    task.updatedAt = new Date().toISOString();
    if (task.status === "paused") {
      // A user paused the task while this run was in flight. Do not let the
      // completion resurrect it: record the run, but stay paused/dormant.
      task.nextRunAt = null;
    } else if (record.status === "completed" || record.status === "failed") {
      task.status = record.status === "failed" ? "failed" : "pending";
      // Reschedule recurring tasks; one-time timestamps go dormant.
      const isRecurring = isRecurringSchedule(task.schedule);
      task.nextRunAt = isRecurring
        ? computeNextRun(task.schedule, new Date())?.toISOString() ?? null
        : null;
    } else {
      task.status = "running";
    }
    await save(store);
    return task;
  });
}

/** Mark a task running + claim it (prevents overlap, spec §9.4). */
export async function claimTask(id: string): Promise<boolean> {
  return withLock(TASKS_FILE, async () => {
    const store = await load();
    const task = store.tasks.find((t) => t.id === id);
    if (!task) return false;
    if (task.status === "running" || task.status === "paused") return false;
    task.status = "running";
    task.updatedAt = new Date().toISOString();
    await save(store);
    return true;
  });
}

/** Find tasks whose nextRunAt is due and not already running/paused.
 *
 *  `nextRunAt` is the single source of truth for "armed": one-shot tasks
 *  (immediate + ISO timestamps) have their nextRunAt cleared to null once they
 *  complete or fail, so they are never returned again. Recurring cron tasks are
 *  rescheduled to their next occurrence. */
export async function dueTasks(now = new Date()): Promise<MatrixTask[]> {
  const store = await load();
  const ts = now.getTime();
  return store.tasks.filter((t) => {
    if (t.status === "running" || t.status === "paused") return false;
    if (!t.nextRunAt) return false;
    return new Date(t.nextRunAt).getTime() <= ts;
  });
}

/** A 5-field cron expression is the only recurring schedule form. */
function isRecurringSchedule(schedule: string): boolean {
  return !/^\d{4}-\d{2}-\d{2}T/.test(schedule) && schedule !== "immediate";
}

/**
 * Reset tasks stuck in `running` because the process died mid-run. Without
 * this, `claimTask` would pin them forever (dueTasks skips running tasks).
 * Idempotent: only tasks still running past the bound are touched, so repeated
 * calls at startup and on every scheduler tick are safe. Recurring tasks go
 * back to `pending` with a fresh nextRunAt; one-shot tasks become `failed`
 * (their nextRunAt stays null, so they will not run again).
 */
export async function reclaimStuckTasks(maxAgeMs = 30 * 60 * 1000): Promise<number> {
  return withLock(TASKS_FILE, async () => {
    const store = await load();
    const now = Date.now();
    let reclaimed = 0;
    for (const task of store.tasks) {
      if (task.status !== "running") continue;
      // updatedAt is bumped by claimTask/recordTaskRun; fall back to the
      // run/creation timestamps for tasks written before those fields existed.
      const last = Date.parse(task.updatedAt || task.lastRunAt || task.createdAt);
      if (!Number.isNaN(last) && now - last <= maxAgeMs) continue;
      const recurring = isRecurringSchedule(task.schedule);
      task.status = recurring ? "pending" : "failed";
      task.nextRunAt = recurring
        ? computeNextRun(task.schedule, new Date())?.toISOString() ?? null
        : null;
      task.updatedAt = new Date().toISOString();
      task.history.push({
        startedAt: task.lastRunAt ?? task.updatedAt,
        finishedAt: new Date().toISOString(),
        status: "failed",
        output: null,
        error: `reclaimed after scheduler restart (stuck running > ${maxAgeMs}ms)`,
        trace: null,
      });
      if (task.history.length > 50) task.history = task.history.slice(-50);
      reclaimed += 1;
    }
    if (reclaimed) await save(store);
    return reclaimed;
  });
}

// ── Cron parsing (5-field: min hour dom month dow) ─────────────────────────

/**
 * Compute the next run time after `from` for a schedule expression. Supports:
 *  - "immediate" -> now
 *  - ISO 8601 timestamp -> that instant (one-time)
 *  - 5-field cron (min hour dom month dow), wildcard and comma lists; step
 *    values (star-slash-N) only on minutes/hours for simplicity (covers the
 *    spec's "every day at 12:30" example and most personal schedules).
 */
export function computeNextRun(schedule: string, from: Date): Date | null {
  const expr = schedule.trim();
  if (!expr || expr === "immediate") return new Date(from.getTime());
  // ISO timestamp (one-time).
  if (/^\d{4}-\d{2}-\d{2}T/.test(expr)) {
    const t = new Date(expr);
    return isNaN(t.getTime()) ? null : new Date(t.getTime());
  }
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monthF, dowF] = fields;
  return nextCronOccurrence(from, { min: minF, hour: hourF, dom: domF, month: monthF, dow: dowF });
}

/**
 * Validate a schedule expression without resolving it against a clock. Used at
 * the API boundary so a malformed expression (notably star-slash-0) is
 * rejected up front instead of being stored and forever returning null.
 */
export function isValidSchedule(schedule: string): boolean {
  const expr = schedule.trim();
  if (!expr || expr === "immediate") return true;
  if (/^\d{4}-\d{2}-\d{2}T/.test(expr)) return !isNaN(new Date(expr).getTime());
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monthF, dowF] = fields;
  return (
    parseField(minF, 0, 59).length > 0 &&
    parseField(hourF, 0, 23).length > 0 &&
    parseField(domF, 1, 31).length > 0 &&
    parseField(monthF, 1, 12).length > 0 &&
    parseField(dowF, 0, 6).length > 0
  );
}

type CronField = { min: string; hour: string; dom: string; month: string; dow: string };

function parseField(field: string, min: number, max: number): number[] {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const stepMatch = part.match(/^\*\/(\d+)$/);
    if (stepMatch) {
      const step = Number(stepMatch[1]);
      // Guard against `*/0` (and non-integer steps): without this the loop
      // never advances and hangs the event loop.
      if (!Number.isInteger(step) || step < 1) continue;
      for (let v = min; v <= max; v += step) out.add(v);
      continue;
    }
    if (part === "*") {
      for (let v = min; v <= max; v++) out.add(v);
      continue;
    }
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const lo = Number(rangeMatch[1]);
      const hi = Number(rangeMatch[2]);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi) continue;
      for (let v = lo; v <= hi; v++) out.add(v);
      continue;
    }
    const v = Number(part);
    if (!Number.isInteger(v) || v < min || v > max) continue;
    out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** Next minute-aligned datetime matching the cron (searches up to ~1 year). UTC
 *  is used throughout so schedules are timezone-independent: `30 12 * * *` means
 *  12:30 UTC regardless of the host's TZ. The operator's local timezone can be
 *  folded into the expression when they create the task. */
function nextCronOccurrence(from: Date, f: CronField): Date | null {
  const mins = parseField(f.min, 0, 59);
  const hours = parseField(f.hour, 0, 23);
  const doms = parseField(f.dom, 1, 31);
  const months = parseField(f.month, 1, 12);
  const dows = parseField(f.dow, 0, 6); // 0 = Sunday
  if (!mins.length || !hours.length || !doms.length || !months.length || !dows.length) return null;

  const start = new Date(from);
  start.setUTCSeconds(0, 0);
  // Begin from the next minute (a due task should not re-fire in the same minute).
  start.setUTCMinutes(start.getUTCMinutes() + 1);

  for (let i = 0; i < 525600 /* ~1 year of minutes */; i++) {
    const m = start.getUTCMinutes();
    const h = start.getUTCHours();
    const dom = start.getUTCDate();
    const mon = start.getUTCMonth() + 1;
    const dow = start.getUTCDay();
    if (mins.includes(m) && hours.includes(h) && doms.includes(dom) && months.includes(mon) && dows.includes(dow)) {
      return new Date(start.getTime());
    }
    start.setUTCMinutes(start.getUTCMinutes() + 1);
  }
  return null;
}

/** Human label for a schedule (used by oversight /tasks). */
export function describeSchedule(schedule: string): string {
  if (!schedule || schedule === "immediate") return "immediate";
  if (/^\d{4}-\d{2}-\d{2}T/.test(schedule)) return `once @ ${new Date(schedule).toISOString()}`;
  return `cron: ${schedule}`;
}

/** Inject a task-mode default sourced from env (no-op if already set). */
export function defaultTaskMode(): RuntimeMode {
  return (env.MATRIX_DEFAULT_MODE as RuntimeMode) ?? "agent";
}
