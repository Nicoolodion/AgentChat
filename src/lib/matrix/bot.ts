/**
 * Matrix integration — bot client lifecycle (spec §6).
 *
 * Owns the long-running /sync loop: logs in / reuses the cached token, joins the
 * configured rooms, polls /sync with exponential backoff on disconnect, and
 * dispatches inbound owner messages to either the oversight command handler or
 * the runtime-mode router. Implements the MatrixOutput sink the rest of the
 * module shares (so the scheduler + agent-tool post through the same client).
 *
 * Self-gating: startMatrixBot() is a no-op when MATRIX_HOMESERVER_URL is unset.
 */
import { env } from "@/lib/env";
import * as client from "./client";
import { handleCommand, roleForRoom } from "./oversight";
import { getModeForRoom } from "./memory";
import { logAction, readPersonality } from "./memory";
import { routeMessage, type MatrixOutput } from "./modes";
import { resolveOwner } from "./modes";
import { getPersonaByRoom } from "./personas";
import { runPersonaMessage } from "./persona-run";
import { setOutputSink } from "./output-sink";
import { registerMatrixOutput } from "./matrix-tool";
import { startTaskScheduler, setSchedulerOutput } from "./scheduler";
import { ensureDir, matrixDir } from "./store";
import type { InboundMessage, RuntimeMode } from "./types";

let botRunning = false;
let syncAbort = false;

const ROOM_LOCKS = new Map<string, Promise<unknown>>();
const MAX_CONCURRENT = env.MATRIX_MAX_CONCURRENT_ROOMS;

/** Public entrypoint. Idempotent + self-gating. Called from instrumentation.ts. */
export async function startMatrixBot(): Promise<void> {
  if (botRunning) return;
  if (!env.MATRIX_HOMESERVER_URL) return;
  await ensureDir(matrixDir());

  try {
    const bot = new MatrixBot();
    await bot.start();
    botRunning = true;
  } catch (err) {
    console.error("[Matrix Bot] failed to start:", err);
    // Retry once after a short delay so a not-yet-ready Conduit doesn't kill the bot.
    setTimeout(() => {
      void startMatrixBot().catch((e) => console.error("[Matrix Bot] retry failed:", e));
    }, 15_000);
  }
}

export function isBotRunning(): boolean {
  return botRunning;
}

export async function stopMatrixBot(): Promise<void> {
  syncAbort = true;
  botRunning = false;
}

// ── Per-room serialization (spec §9.4: no interleaved runs in one room) ──

function withRoomLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const prev = ROOM_LOCKS.get(roomId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  ROOM_LOCKS.set(roomId, next);
  return prev
    .then(() => fn())
    .finally(() => {
      release();
      if (ROOM_LOCKS.get(roomId) === next) ROOM_LOCKS.delete(roomId);
    });
}

class Semaphore {
  private running = 0;
  private waiters: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<void> {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.running++;
  }
  release(): void {
    this.running--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

// ── Bot ────────────────────────────────────────────────────────────────────

class MatrixBot implements MatrixOutput {
  private concurrency = new Semaphore(MAX_CONCURRENT);

  async start(): Promise<void> {
    // Verify credentials resolve (logs in by password if no token is cached).
    const who = await client.botUserId().catch(async () => {
      // Trigger an explicit token resolution (logs in if needed).
      return env.MATRIX_BOT_USER_ID ?? `@${env.MATRIX_BOT_USERNAME ?? "agent"}:${env.MATRIX_SERVER_NAME ?? "matrix"}`;
    });
    // Resolve the owner chatinterface user eagerly so a misconfig surfaces now.
    await resolveOwner().catch((err) => {
      console.warn("[Matrix Bot] owner not resolvable yet — agent/persona runs will fail until fixed:", (err as Error).message);
    });
    // Seed the personality file so persona mode has a baseline on first run.
    await readPersonality().catch(() => undefined);

    // Register this bot as the shared output sink for scheduler + agent tool.
    setOutputSink(this);
    registerMatrixOutput(this);
    setSchedulerOutput(this);
    startTaskScheduler();

    // Fixup: invite owner to persona rooms + clean up stale tasks.
    void this.fixupPersonas().catch(() => undefined);

    console.log(`[Matrix Bot] started as ${who} (server ${env.MATRIX_SERVER_NAME ?? "(derived)"})`);
    void this.syncLoop();
  }

  /** The control room id from the room map (role=control), else null. */
  controlRoom(): string | null {
    const map = parseRoomMap();
    for (const id of Object.keys(map)) if (map[id].role === "control") return id;
    return null;
  }

  thoughtsRoom(): string | null {
    const map = parseRoomMap();
    for (const id of Object.keys(map)) if (map[id].role === "thoughts") return id;
    return null;
  }

  async send(roomId: string, text: string): Promise<void> {
    await client.sendText(roomId, text);
  }

  async notice(roomId: string, text: string): Promise<void> {
    await client.sendNotice(roomId, text);
  }

  async typing(roomId: string, on: boolean): Promise<void> {
    await client.sendTyping(roomId, on);
  }

  /**
   * Startup fixup: invite the owner to all persona rooms (handles personas
   * created before the invite fix), and delete stale "immediate" tasks that
   * have no target room (leftover from the old admin UI).
   */
  private async fixupPersonas(): Promise<void> {
    const ownerUserId = env.MATRIX_OWNER_USER_ID;
    if (ownerUserId) {
      const { listPersonas } = await import("./personas");
      const personas = await listPersonas();
      for (const persona of personas) {
        if (!persona.roomId) continue;
        await client.inviteUser(persona.roomId, ownerUserId).catch((e: unknown) => {
          // M_FORBIDDEN = already invited/member; ignore those.
          const err = e as { errcode?: string };
          if (err?.errcode === "M_FORBIDDEN" || String(e).includes("already")) return;
          console.error(`[Matrix Bot] invite ${ownerUserId} to ${persona.roomId} failed:`, e);
        });
      }
    }
    // Delete stale "immediate" tasks with no target room.
    const { listTasks, deleteTask } = await import("./tasks");
    const tasks = await listTasks();
    for (const task of tasks) {
      // Only prune tasks that were NEVER armed (nextRunAt null). A pending
      // immediate task has nextRunAt set and is about to run; deleting it here
      // would silently drop the operator's request across a restart.
      if (task.schedule === "immediate" && !task.targetRoom && task.nextRunAt === null) {
        await deleteTask(task.id).catch(() => undefined);
        await logAction(`startup: deleted stale task ${task.id} (${task.name})`).catch(() => undefined);
      }
    }
  }

  // ── Sync loop with exponential backoff ─────────────────────────────────

  private async syncLoop(): Promise<void> {
    let backoffMs = 1000;
    syncAbort = false;
    while (!syncAbort) {
      try {
        const result = await client.syncOnce(9000);
        backoffMs = 1000; // reset on success

        for (const invite of result.invites) {
          await client.joinRoom(invite).catch((err) => {
            console.warn(`[Matrix Bot] join ${invite} failed:`, (err as Error).message);
          });
          await logAction(`joined room ${invite}`).catch(() => undefined);
        }

        for (const room of result.rooms) {
          for (const ev of room.events) {
            // Never react to our own messages.
            const self = await client.botUserId().catch(() => "");
            if (ev.sender === self) continue;
            if (!client.isOwner(ev.sender)) continue;
            void this.dispatch(room.roomId, room.name ?? room.roomId, ev);
          }
        }
      } catch (err) {
        if (syncAbort) break;
        console.warn(`[Matrix Bot] sync error (retry in ${backoffMs}ms):`, (err as Error).message);
        // A revoked/rotated token would otherwise retry forever: drop the cache
        // so the next attempt logs in again from username/password.
        const errcode = (err as { errcode?: string }).errcode;
        if (errcode === "M_UNKNOWN_TOKEN" || errcode === "M_MISSING_TOKEN") {
          const { invalidateToken } = await import("./client");
          await invalidateToken().catch(() => undefined);
        }
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 60_000);
        if (backoffMs >= 30_000) client.resetSync();
      }
    }
  }

  /** Dispatch one inbound owner message: command vs runtime mode. */
  private async dispatch(roomId: string, roomName: string, ev: { eventId: string; sender: string; body: string; ts: number }): Promise<void> {
    const inbound: InboundMessage = {
      roomId,
      eventId: ev.eventId,
      sender: ev.sender,
      body: ev.body,
      roomName,
      ts: ev.ts,
    };

    // Serialize per-room so a 2nd message can't start a 2nd agent run before the 1st finishes.
    await withRoomLock(roomId, async () => {
      await this.concurrency.acquire();
      try {
        // Slash commands are handled immediately, independent of mode.
        const cmdResult = await handleCommand(inbound).catch((err) => {
          return { handled: false, reply: `/command error: ${(err as Error).message}` } as const;
        });
        if (cmdResult.handled) {
          if (cmdResult.reply) await this.notice(roomId, cmdResult.reply).catch(() => undefined);
          return;
        }

        // A persona's dedicated room talks to that persona (its own personality,
        // chat/session and memory), not the generic agent runtime.
        const persona = await getPersonaByRoom(roomId).catch(() => null);
        if (persona) {
          await this.typing(roomId, true).catch(() => undefined);
          try {
            const result = await runPersonaMessage(persona, inbound.body, { postToMatrix: true });
            if (result.error && result.error !== "busy") {
              await this.notice(roomId, `Error: ${result.error}`).catch(() => undefined);
            }
          } finally {
            await this.typing(roomId, false).catch(() => undefined);
          }
          return;
        }

        const mode: RuntimeMode = await getModeForRoom(roomId);
        await routeMessage(inbound, mode, this).catch(async (err) => {
          await this
            .notice(roomId, `Error: ${(err as Error).message}`)
            .catch(() => undefined);
        });
      } finally {
        this.concurrency.release();
      }
    });
  }
}

function parseRoomMap(): Record<string, { role: "general" | "control" | "thoughts" }> {
  const out: Record<string, { role: "general" | "control" | "thoughts" }> = {};
  const raw = env.MATRIX_ROOM_MAP;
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
      role: role === "control" || role === "thoughts" ? role : "general",
    };
  }
  return out;
}

export { roleForRoom };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
