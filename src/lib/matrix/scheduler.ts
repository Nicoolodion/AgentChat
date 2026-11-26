/**
 * Matrix integration — task scheduler (spec §9.4).
 *
 * A single in-process loop (started by instrumentation.ts alongside the bot)
 * that polls tasks.json every MATRIX_SCHEDULER_INTERVAL_SECONDS, claims due
 * tasks, runs them through the mode router, and records the outcome. Overlap is
 * prevented by claimTask() (a running task is never claimed again). Self-gating:
 * if matrix is not configured the loop never starts.
 */
import { env } from "@/lib/env";
import { claimTask, dueTasks, reclaimStuckTasks, recordTaskRun } from "./tasks";
import { runScheduledTask } from "./matrix-tool";
import { registerMatrixOutput } from "./matrix-tool";
import type { MatrixOutput } from "./modes";
import { getModeForRoom, logAction } from "./memory";
import { sweepTemporaryFiles } from "./personas";
import type { MatrixTask } from "./types";

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let running = false;
let lastTempSweepMs = 0;
const TEMP_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function isSchedulerRunning(): boolean {
  return schedulerTimer !== null;
}

/** Inject the bot's output sink so scheduled runs can post to rooms. */
export function setSchedulerOutput(out: MatrixOutput): void {
  registerMatrixOutput(out);
}

/** Start the scheduler loop. Safe to call once per process. */
export function startTaskScheduler(): void {
  if (schedulerTimer) return;
  if (!env.MATRIX_HOMESERVER_URL) return; // self-gating
  const intervalMs = env.MATRIX_SCHEDULER_INTERVAL_SECONDS * 1000;
  schedulerTimer = setInterval(() => {
    void tick().catch((err) => {
      console.error("[Matrix Scheduler] tick error:", err);
    });
  }, intervalMs);
  // Don't keep the process alive on its own (matches instrumentation patterns).
  if (schedulerTimer.unref) schedulerTimer.unref();
  // Kick off an immediate tick so "immediate" tasks run without waiting.
  void tick().catch(() => undefined);
  console.log(
    `[Matrix Scheduler] started (interval=${env.MATRIX_SCHEDULER_INTERVAL_SECONDS}s)`,
  );
}

export function stopTaskScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

async function tick(): Promise<void> {
  if (running) return; // re-entrancy guard: a long tick never overlaps the next.
  running = true;
  try {
    // Recover tasks pinned in `running` by a previous process death, then
    // compute the due set. The first tick runs at startup, so this also covers
    // the startup sweep.
    const reclaimed = await reclaimStuckTasks();
    if (reclaimed > 0) {
      console.warn(`[Matrix Scheduler] reclaimed ${reclaimed} stuck task(s)`);
    }
    // Persona temporary/ storage promises a 14-day TTL; sweep at most once a day.
    if (Date.now() - lastTempSweepMs > TEMP_SWEEP_INTERVAL_MS) {
      lastTempSweepMs = Date.now();
      const removed = await sweepTemporaryFiles().catch(() => 0);
      if (removed > 0) {
        await logAction(`swept ${removed} expired temporary persona file(s)`).catch(() => undefined);
      }
    }
    const due = await dueTasks();
    for (const task of due) {
      await runOne(task).catch((err) => {
        console.error(`[Matrix Scheduler] task ${task.id} failed:`, err);
      });
    }
  } finally {
    running = false;
  }
}

async function runOne(task: MatrixTask): Promise<void> {
  const claimed = await claimTask(task.id);
  if (!claimed) return; // already running or paused

  const startedAt = new Date().toISOString();
  // Resolve the mode: task.mode, falling back to the control room's configured mode.
  const mode =
    (task.mode as "chat" | "agent" | "persona") ||
    (await getModeForRoom(task.targetRoom ?? null));

  try {
    const result = await runScheduledTask({
      instruction: task.description,
      mode,
      targetRoom: task.targetRoom,
    });
    await recordTaskRun(task.id, {
      startedAt,
      finishedAt: new Date().toISOString(),
      status: "completed",
      output: result.content,
      error: null,
      trace: result.trace ?? null,
    });

    // Optional: notify the user in the control/general room.
    if (task.notifyUser) {
      const { sendScheduledNotice } = await import("./notify");
      await sendScheduledNotice(task, result.content).catch(() => undefined);
    }
  } catch (err) {
    const errorMsg = (err as Error)?.message ?? "scheduled task failed";
    await recordTaskRun(task.id, {
      startedAt,
      finishedAt: new Date().toISOString(),
      status: "failed",
      output: null,
      error: errorMsg,
      trace: null,
    });
  }
}
