import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as Tasks from "@/lib/matrix/tasks";

let tasks: typeof Tasks;
let dir: string;

beforeAll(async () => {
  // Point the file-backed task store at a throwaway directory before env.ts is
  // first parsed (this module only imports tasks.ts dynamically, below).
  dir = await mkdtemp(join(tmpdir(), "matrix-tasks-"));
  process.env.MATRIX_DATA_DIR = dir;
  tasks = await import("@/lib/matrix/tasks");
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function runRecord(status: "completed" | "failed") {
  const now = new Date().toISOString();
  return { startedAt: now, finishedAt: now, status, output: null, error: null, trace: null };
}

describe("matrix cron parsing safety", () => {
  it("returns null (does not hang) for a zero step", () => {
    expect(tasks.computeNextRun("*/0 * * * *", new Date())).toBeNull();
  });

  it("returns null for an inverted range", () => {
    expect(tasks.computeNextRun("10-5 * * * *", new Date())).toBeNull();
  });

  it("still resolves valid step expressions", () => {
    const from = new Date("2026-06-15T10:07:00Z");
    expect(tasks.computeNextRun("*/15 * * * *", from)?.getUTCMinutes()).toBe(15);
  });

  it("isValidSchedule rejects malformed expressions", () => {
    expect(tasks.isValidSchedule("*/0 * * * *")).toBe(false);
    expect(tasks.isValidSchedule("10-5 * * * *")).toBe(false);
    expect(tasks.isValidSchedule("30 12 *")).toBe(false);
    expect(tasks.isValidSchedule("not a cron")).toBe(false);
  });

  it("isValidSchedule accepts supported forms", () => {
    expect(tasks.isValidSchedule("immediate")).toBe(true);
    expect(tasks.isValidSchedule("*/5 * * * *")).toBe(true);
    expect(tasks.isValidSchedule("2026-12-24T12:30:00Z")).toBe(true);
  });
});

describe("immediate tasks are one-shot", () => {
  it("runs once, then leaves the due set after completing", async () => {
    const task = await tasks.createTask({ name: "once", description: "do it", schedule: "immediate" });
    expect((await tasks.dueTasks()).some((t) => t.id === task.id)).toBe(true);

    expect(await tasks.claimTask(task.id)).toBe(true);
    await tasks.recordTaskRun(task.id, runRecord("completed"));

    const after = await tasks.getTask(task.id);
    expect(after?.nextRunAt).toBeNull();
    expect((await tasks.dueTasks()).some((t) => t.id === task.id)).toBe(false);
  });

  it("does not retry a failed immediate task", async () => {
    const task = await tasks.createTask({ name: "fail-once", description: "boom", schedule: "immediate" });
    expect(await tasks.claimTask(task.id)).toBe(true);
    await tasks.recordTaskRun(task.id, runRecord("failed"));

    const after = await tasks.getTask(task.id);
    expect(after?.status).toBe("failed");
    expect(after?.nextRunAt).toBeNull();
    expect((await tasks.dueTasks()).some((t) => t.id === task.id)).toBe(false);
  });
});

describe("reclaimStuckTasks", () => {
  it("re-arms a stuck recurring task", async () => {
    const task = await tasks.createTask({ name: "cron", description: "tick", schedule: "*/5 * * * *" });
    expect(await tasks.claimTask(task.id)).toBe(true);
    expect((await tasks.getTask(task.id))?.status).toBe("running");

    const reclaimed = await tasks.reclaimStuckTasks(-1);
    expect(reclaimed).toBe(1);
    const after = await tasks.getTask(task.id);
    expect(after?.status).toBe("pending");
    expect(after?.nextRunAt).not.toBeNull();
  });

  it("fails a stuck one-shot task and never reruns it", async () => {
    const task = await tasks.createTask({ name: "stuck-once", description: "once", schedule: "immediate" });
    expect(await tasks.claimTask(task.id)).toBe(true);

    expect(await tasks.reclaimStuckTasks(-1)).toBe(1);
    const after = await tasks.getTask(task.id);
    expect(after?.status).toBe("failed");
    expect(after?.nextRunAt).toBeNull();
    expect((await tasks.dueTasks()).some((t) => t.id === task.id)).toBe(false);
  });

  it("is idempotent", async () => {
    await tasks.claimTask((await tasks.createTask({ name: "x", description: "x", schedule: "immediate" })).id);
    expect(await tasks.reclaimStuckTasks(-1)).toBeGreaterThan(0);
    expect(await tasks.reclaimStuckTasks(-1)).toBe(0);
  });
});
