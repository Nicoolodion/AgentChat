/**
 * Matrix integration — file-based persistence helpers.
 *
 * All runtime state the matrix module owns lives under MATRIX_DATA_DIR so it
 * persists across container restarts and stays out of the LLM context window
 * unless explicitly loaded (spec §8). The chatinterface app process owns this
 * directory exclusively (the bot + scheduler run in-process), so a simple
 * write-temp-then-rename is sufficient for atomicity. JSON is the on-disk
 * format for the structured stores; markdown is used verbatim for the memory
 * files the operator/agent can read+edit.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { env } from "@/lib/env";

/** Resolve the matrix data directory (created lazily). */
export function matrixDir(...segments: string[]): string {
  const base = env.MATRIX_DATA_DIR || "data/matrix";
  return segments.length === 0 ? base : join(base, ...segments);
}

/** Ensure a directory exists. Returns the path for chaining. */
export async function ensureDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  return path;
}

/** Read a file as UTF-8, returning fallback if it does not exist. */
export async function readTextFile(path: string, fallback = ""): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
}

/**
 * Atomically write a UTF-8 file (temp file + rename). Prevents torn writes if
 * the process is killed mid-flush — critical for tasks.json which the
 * scheduler polls concurrently.
 */
export async function writeTextFileAtomic(path: string, content: string): Promise<void> {
  await ensureDir(dirname(path));
  // Unique temp name: a fixed `<file>.tmp-<pid>` is shared by concurrent writers
  // in the same process, so two saves could interleave/truncate each other.
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

/** Read + parse JSON, returning fallback on missing/corrupt file. */
export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    const raw = await readTextFile(path);
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    // Corrupt JSON: keep the bad file aside via the fallback so the store can
    // self-heal on the next write rather than crashing the scheduler loop.
    console.error(`[Matrix] Corrupt JSON at ${path}, using fallback:`, err);
    return fallback;
  }
}

/** Atomically write JSON (pretty-printed for operator readability + git). */
export async function writeJsonFileAtomic<T>(path: string, value: T): Promise<void> {
  await writeTextFileAtomic(path, JSON.stringify(value, null, 2) + "\n");
}

/** A simple file lock (best-effort) to serialize mutating store writes. */
type FileLock = { release: () => Promise<void> };

const lockHolders = new Map<string, Promise<unknown>>();

/**
 * Serialize access to a store. The matrix module runs a single bot + scheduler
 * in-process, so a per-key in-process mutex is correct and cheap; the temp
 * write above keeps cross-process safety for the rare manual-edit case.
 */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = lockHolders.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  lockHolders.set(key, next);
  await prev;
  const lock: FileLock = { release: async () => release() };
  try {
    return await fn();
  } finally {
    await lock.release();
    // Only clear if we are still the active holder (no later writer queued up).
    if (lockHolders.get(key) === next) lockHolders.delete(key);
  }
}

/** Append a line to a log file (used by daily logs/, spec §8.2). */
export async function appendLine(path: string, line: string): Promise<void> {
  await ensureDir(dirname(path));
  const { appendFile } = await import("node:fs/promises");
  await appendFile(path, line.endsWith("\n") ? line : `${line}\n`, "utf8").catch((err) => {
    console.error(`[Matrix] appendLine(${path}) failed:`, err);
  });
}
