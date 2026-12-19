/**
 * Matrix integration — runtime mode router (spec §7).
 *
 * Three modes:
 *  - chat:    fresh context per message, no tools, plain LLM completion (§7.1)
 *  - agent:   full ReAct agent (runAgentExecution), reasoning visible in the
 *             thoughts room (§7.2)
 *  - persona: agent + personality.md, hides reasoning from the user-facing
 *             room (raw trace goes to thoughts), more autonomous (§7.3)
 *
 * Both agent/persona reuse the existing chatinterface agent pipeline exactly
 * (a persistent Chat + AgentSession per Matrix room). This means:
 *  - conversation memory persists across messages (managed by the chat DB,
 *    not stuffed into prompts)
 *  - the memory system (memory.ts) is injected as extra context, on demand
 *  - tool calls, artifacts, titles all behave identically to the web agent
 * No second engine — this is the same orchestrator the web/mobile/email paths
 * use.
 */
import { prisma } from "@/lib/prisma";
import { isAdminUsername } from "@/lib/admin";
import { env } from "@/lib/env";
import { effectiveMatrixModel, reloadAppSettings } from "@/lib/app-settings";
import { normalizeDefaultModel, runModelCompletion } from "@/lib/providers";
import { buildDefaultSystemPrompt } from "@/lib/prompts";
import {
  appendMessageToChat,
  createChatForUser,
  getConversationForModel,
} from "@/lib/chat-store";
import { runAgentExecution } from "@/lib/agent/orchestrator";
import { claimAgentSessionForRun, agentSignals } from "@/lib/agent/runner-store";
import { createHostWorkspace } from "@/lib/agent/workspace";
import type { AgentSseEvent } from "@/lib/agent/types";
import { decodeKeyFromBase64, decryptString } from "@/lib/crypto";

import { readJsonFile, writeJsonFileAtomic, matrixDir, withLock } from "./store";
import {
  readPersonality,
  retrieveRelevant,
  recordConversation,
  logAction,
} from "./memory";
import type { InboundMessage, RuntimeMode } from "./types";

/** Output sink the bot wires up (decouples modes from the HTTP client). */
export interface MatrixOutput {
  send(roomId: string, text: string): Promise<void>;
  notice(roomId: string, text: string): Promise<void>;
  typing(roomId: string, on: boolean): Promise<void>;
  /** Configured thoughts/trace room id, if any. */
  thoughtsRoom(): string | null;
  /** Configured control room id, if any. */
  controlRoom(): string | null;
}

export type RouteResult = { content: string; reasoning?: string; trace?: string };

// ── Owner (chatinterface user) resolution ─────────────────────────────────

type OwnerCtx = { userId: string; username: string; userKey: Buffer };

let cachedOwner: OwnerCtx | null = null;

/**
 * Resolve the chatinterface user the bot acts on behalf of. Mirrors the headless
 * task launcher's key resolution (run-task.ts): guest mode uses the shared
 * APP_ENCRYPTION_KEY; auth mode derives the userKey from an active session or
 * mobile token for the configured owner username (no password needed at runtime).
 */
export async function resolveOwner(): Promise<OwnerCtx> {
  if (cachedOwner) return cachedOwner;
  const username = (
    env.MATRIX_OWNER_USERNAME ||
    (env.AUTH_REQUIRED ? "" : env.GUEST_USERNAME)
  ).trim().toLowerCase();
  if (!username) {
    throw new Error("MATRIX_OWNER_USERNAME is not configured (and guest mode is off)");
  }

  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) throw new Error(`Matrix owner chatinterface user "${username}" not found`);

  const userKey = await resolveUserKeyFor(user.id, username);
  cachedOwner = { userId: user.id, username: user.username, userKey };
  return cachedOwner;
}

async function resolveUserKeyFor(userId: string, username: string): Promise<Buffer> {
  if (!env.AUTH_REQUIRED) {
    return decodeKeyFromBase64(env.APP_ENCRYPTION_KEY, "APP_ENCRYPTION_KEY");
  }
  const sessionKey = decodeKeyFromBase64(env.SESSION_ENCRYPTION_KEY, "SESSION_ENCRYPTION_KEY");
  const unwrap = async (cipher: string, label: string): Promise<Buffer> => {
    const base64 = decryptString(cipher, sessionKey);
    return decodeKeyFromBase64(base64, label);
  };
  // Prefer an active mobile token, then an active cookie session — both carry
  // the userKey wrapped under the shared session key (same pattern as run-task).
  const token = await prisma.userMobileToken.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: "desc" },
    select: { wrappedUserKeyCipher: true },
  });
  if (token) return unwrap(token.wrappedUserKeyCipher, "mobile wrapped user key");
  const session = await prisma.session.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { updatedAt: "desc" },
    select: { wrappedUserKey: true },
  });
  if (session) return unwrap(session.wrappedUserKey, "session wrapped user key");
  throw new Error(
    `Could not resolve userKey for matrix owner "${username}": no active session or mobile token. ` +
      `Log in once via the web app (or pair a mobile device) so a wrapped key exists.`,
  );
}

async function matrixModel(): Promise<string> {
  await reloadAppSettings();
  return normalizeDefaultModel(effectiveMatrixModel());
}

// ── Per-room chat/session mapping ─────────────────────────────────────────

type RoomMap = Record<string, { chatId: string; agentSessionId: string }>;

const ROOM_MAP_FILE = "rooms.json";

async function loadRoomMap(): Promise<RoomMap> {
  return readJsonFile<RoomMap>(matrixDir(ROOM_MAP_FILE), {});
}

/** Snapshot of room → chat/session mapping (rooms.json), for the admin UI. */
export async function getRoomMap(): Promise<RoomMap> {
  return loadRoomMap();
}

async function ensureRoomSession(
  roomId: string,
  roomName: string,
  owner: OwnerCtx,
): Promise<{ chatId: string; agentSessionId: string }> {
  const map = await loadRoomMap();
  const existing = map[roomId];
  if (existing) return existing;

  return withLock(ROOM_MAP_FILE, async () => {
    const fresh = await loadRoomMap();
    if (fresh[roomId]) return fresh[roomId];
    const model = await matrixModel();
    const chat = await createChatForUser({
      userId: owner.userId,
      userKey: owner.userKey,
      model,
      webSearchEnabled: true,
      title: `Matrix: ${roomName || roomId}`.slice(0, 80),
    });
    const session = await prisma.agentSession.create({
      data: { chatId: chat.id, userId: owner.userId, status: "idle", workspacePath: "" },
    });
    const workspacePath = await createHostWorkspace(session.id).catch(
      () => `${env.AGENT_WORKSPACE_DIR}/${session.id}`,
    );
    await prisma.agentSession.update({ where: { id: session.id }, data: { workspacePath } });

    fresh[roomId] = { chatId: chat.id, agentSessionId: session.id };
    await writeJsonFileAtomic(matrixDir(ROOM_MAP_FILE), fresh);
    return fresh[roomId];
  });
}

// ── Mode router ───────────────────────────────────────────────────────────

export async function routeMessage(
  input: InboundMessage,
  mode: RuntimeMode,
  out: MatrixOutput,
  opts: { autonomous?: boolean } = {},
): Promise<RouteResult> {
  await out.typing(input.roomId, true).catch(() => undefined);
  try {
    // Await the run: a bare `return runX(...)` would fire the finally block (and
    // clear the typing indicator) immediately, before the run finishes.
    return mode === "chat"
      ? await runChatMode(input, out)
      : await runAgentMode(input, mode, out, opts);
  } finally {
    await out.typing(input.roomId, false).catch(() => undefined);
  }
}

// ── Chat mode (§7.1) ──────────────────────────────────────────────────────

async function runChatMode(input: InboundMessage, out: MatrixOutput): Promise<RouteResult> {
  const memContext = await retrieveRelevant({
    message: input.body,
    roomId: input.roomId,
    personaMode: false,
  });
  const system = buildDefaultSystemPrompt({
    extraInstructions: memContext
      ? `# Relevant memory (private)\n${memContext}`
      : undefined,
  });

  const owner = await resolveOwner();
  const result = await runModelCompletion({
    model: await matrixModel(),
    messages: [
      { role: "system", content: system },
      { role: "user", content: input.body },
    ],
    // The configured Matrix owner is not necessarily an admin; admin-only
    // providers must not be reachable through the transport for a plain user.
    viewerIsAdmin: isAdminUsername(owner.username),
    // One Matrix room is one conversation for provider session affinity.
    providerSessionId: input.roomId,
  });

  await out.send(input.roomId, result.content || "(no response)");
  await recordConversation(input.roomId, {
    roomId: input.roomId,
    eventId: input.eventId,
    summary: `User: ${truncate(input.body, 200)} → ${truncate(result.content, 200)}`,
    createdAt: new Date().toISOString(),
  }).catch(() => undefined);
  return { content: result.content, reasoning: result.reasoning };
}

// ── Agent / Persona mode (§7.2 / §7.3) ───────────────────────────────────

async function runAgentMode(
  input: InboundMessage,
  mode: RuntimeMode,
  out: MatrixOutput,
  opts: { autonomous?: boolean },
): Promise<RouteResult> {
  const owner = await resolveOwner();
  const { chatId, agentSessionId } = await ensureRoomSession(
    input.roomId,
    input.roomName,
    owner,
  );
  const memContext = await retrieveRelevant({
    message: input.body,
    roomId: input.roomId,
    personaMode: mode === "persona",
  });

  // Custom-agent-style instructions layered onto the base agent prompt: persona
  // baseline + retrieved memory (never the whole memory corpus). runAgentExecution
  // already takes customAgentInstructions and folds them into the system prompt.
  let customAgentInstructions = "";
  if (mode === "persona") {
    const personality = (await readPersonality()).trim();
    if (personality) customAgentInstructions += `# Persona\n${personality}\n\n`;
    customAgentInstructions +=
      `You are running in PERSONA mode over a Matrix chat with the operator. ` +
      `Post only polished final messages to the user room; raw reasoning/tool ` +
      `traces are forwarded to the thoughts room automatically — you do not need ` +
      `to relay them. Be more autonomous: decide to run tasks, fetch data, and ` +
      `schedule follow-ups when it serves the operator.${opts.autonomous ? " This run is autonomous (scheduled task)." : ""}\n\n`;
  }
  if (memContext) customAgentInstructions += `# Relevant memory (private)\n${memContext}`;

  const claim = await claimAgentSessionForRun(agentSessionId);
  if (!claim.claimed) {
    await out.notice(
      input.roomId,
      "A run is already in progress in this room — please wait for it to finish.",
    );
    return { content: "(busy)" };
  }

  // History BEFORE persisting the new user message, otherwise the orchestrator
  // appends the same user turn a second time.
  let priorConversation: Awaited<ReturnType<typeof getConversationForModel>>;
  try {
    priorConversation = await getConversationForModel({
      userId: owner.userId,
      chatId,
      userKey: owner.userKey,
      maxMessages: 30,
    });
    await appendMessageToChat({ chatId, role: "user", content: input.body, userKey: owner.userKey });
  } catch (setupErr) {
    // Never leave the session claimed (thinking) with no orchestrator.
    await prisma.agentSession
      .update({ where: { id: agentSessionId }, data: { status: "idle" } })
      .catch(() => undefined);
    throw setupErr;
  }

  const ac = new AbortController();
  agentSignals.set(agentSessionId, ac);

  // Persona: hide reasoning/tool output from the user room; agent: mirror the
  // thoughts live into the thoughts room. Raw trace is collected for oversight.
  const traceLines: string[] = [];
  const hideReasoning = mode === "persona";
  const sendEvent = (event: AgentSseEvent): void => {
    switch (event.type) {
      case "status": {
        traceLines.push(`[status] ${event.data.status}${event.data.step ? ` — ${event.data.step}` : ""}`);
        break;
      }
      case "reasoning": {
        if (event.data.text) {
          traceLines.push(`[reasoning] ${truncate(event.data.text, 500)}`);
          if (!hideReasoning) {
            // Agent mode surfaces reasoning inline (mirrors the web timeline).
          }
        }
        break;
      }
      case "tool_start":
        traceLines.push(`[tool] ${event.data.toolName}(${summarizeArgs(event.data.arguments)})`);
        break;
      case "tool_done":
        traceLines.push(`[tool done] ${event.data.toolName} ${event.data.ok ? "ok" : "err: " + (event.data.error ?? "")} (${event.data.durationMs}ms)`);
        break;
      case "artifact":
        traceLines.push(`[artifact] ${event.data.artifact.fileName}`);
        break;
      case "content":
        if (!hideReasoning && event.data.text) traceLines.push(`[content] ${truncate(event.data.text, 300)}`);
        break;
      case "error":
        traceLines.push(`[error] ${event.data.message}`);
        break;
    }
  };

  try {
    const completion = await runAgentExecution({
      sessionId: agentSessionId,
      providerSessionId: chatId,
      userMessage: input.body,
      priorConversation,
      model: await matrixModel(),
      viewerIsAdmin: isAdminUsername(owner.username),
      sendEvent,
      signal: ac.signal,
      customAgentInstructions,
      // Matrix agent/persona runs are the only place the Matrix transport tools
      // are legitimate. Ordinary agent sessions must never receive them.
      matrixToolsEnabled: true,
    });

    await appendMessageToChat({
      chatId,
      role: "assistant",
      content: completion.content,
      reasoning: completion.reasoning,
      userKey: owner.userKey,
      usagePromptTokens: completion.usagePromptTokens,
      usageCompletionTokens: completion.usageCompletionTokens,
      usageTotalTokens: completion.usageTotalTokens,
      usageCachedTokens: completion.usageCachedTokens,
      energyJoules: completion.energyJoules,
      energyKwh: completion.energyKwh,
      energyDurationSeconds: completion.energyDurationSeconds,
      providerModel: completion.providerModel,
      ttftMs: completion.ttftMs,
      avgTokensPerSecond: completion.avgTokensPerSecond,
    });

    const finalText = completion.content || "(no response)";
    await out.send(input.roomId, finalText);

    // Persona dumps the full trace to the thoughts room; agent does too (the
    // user room in agent mode gets the polished final only).
    const thoughtsRoom = out.thoughtsRoom();
    const trace = traceLines.join("\n");
    if (thoughtsRoom && trace) {
      await out
        .send(thoughtsRoom, `### ${input.roomName} — ${new Date().toISOString()}\n\`\`\`\n${trace}\n\`\`\``)
        .catch(() => undefined);
    }

    await recordConversation(input.roomId, {
      roomId: input.roomId,
      eventId: input.eventId,
      summary: `User: ${truncate(input.body, 200)} → ${truncate(finalText, 200)}`,
      createdAt: new Date().toISOString(),
    }).catch(() => undefined);
    await logAction(`[${mode}] ${input.roomName}: ${truncate(input.body, 80)}`).catch(() => undefined);

    return { content: finalText, reasoning: completion.reasoning, trace };
  } catch (error) {
    const aborted = (error as Error)?.name === "AbortError";
    const msg = aborted ? "Stopped." : (error as Error)?.message ?? "Agent run failed";
    await appendMessageToChat({ chatId, role: "assistant", content: msg, userKey: owner.userKey });
    await out.notice(input.roomId, msg);
    await logAction(`[error][${mode}] ${input.roomName}: ${msg}`).catch(() => undefined);
    return { content: msg, trace: traceLines.join("\n") };
  } finally {
    agentSignals.delete(agentSessionId);
  }
}

function truncate(text: string, n: number): string {
  if (!text) return "";
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

function summarizeArgs(args: Record<string, unknown>): string {
  try {
    const json = JSON.stringify(args);
    return truncate(json, 160);
  } catch {
    return "";
  }
}

/** Post an autonomous task's result (used by scheduler.ts via routeMessage). */
export async function runAutonomous(
  instruction: string,
  mode: RuntimeMode,
  out: MatrixOutput,
  targetRoom?: string | null,
): Promise<RouteResult> {
  const room = targetRoom ?? out.controlRoom();
  const synthetic: InboundMessage = {
    roomId: room ?? "autonomous",
    eventId: `sched-${Date.now()}`,
    sender: await import("./client").then((m) => m.botUserId()),
    body: instruction,
    roomName: "scheduler",
    ts: Date.now(),
  };
  // Ensure the recipient room exists on the chat side even if synthetic.
  if (!room) {
    // No control room + no target room: log only, no Matrix side effects.
    await logAction(`[autonomous][no-room] ${truncate(instruction, 120)}`);
    return { content: "(no target room)" };
  }
  // Honor the task's mode: "chat" is a fresh-context, no-tools completion, not
  // a full agent session (the create-task API advertises that distinction).
  if (mode === "chat") {
    return runChatMode(synthetic, out);
  }
  return runAgentMode(synthetic, mode, out, { autonomous: true });
}

/** Force-clear the cached owner (for tests / token-rotation flows). */
export function resetOwnerCache(): void {
  cachedOwner = null;
}
