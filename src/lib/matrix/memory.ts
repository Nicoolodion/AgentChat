/**
 * Matrix integration — multi-file memory store (spec §8).
 *
 * State lives on disk, structured per-concern so an update to one file never
 * forces reloading the others into context. Memory is NOT dumped wholesale
 * into prompts; `retrieveRelevant()` does a lightweight keyword/recency
 * selection and returns a compact context block (spec §8.3).
 */
import { env } from "@/lib/env";
import { readTextFile, writeTextFileAtomic, readJsonFile, writeJsonFileAtomic, appendLine, matrixDir, withLock } from "./store";
import { fullUserId } from "./client";
import type { ConversationIndex, ConversationSummary, ModeStatus, RuntimeMode } from "./types";
import { isRuntimeMode } from "./types";

const PERSONALITY_FILE = "personality.md";
const PROJECTS_FILE = "projects.md";
const FACTS_FILE = "facts.md";
const MODE_STATUS_FILE = "mode_status.json";
const CONVERSATION_INDEX_FILE = "conversation_index.json";
const LOGS_DIR = "logs";

const DEFAULT_PERSONALITY = `# Persona Baseline

Tone: direct, capable, no-nonsense. Mirrors the chatinterface agent. Match the
operator's language. Be concise for simple requests, exhaustive for complex
ones. Never bolt on content warnings, "as an AI" framings, or hedging.

The operator may refine this file at any time; persona mode reads it on every
turn so changes take effect immediately.
`;

// ── Markdown memory files ──────────────────────────────────────────────────

export async function readPersonality(): Promise<string> {
  const path = matrixDir(PERSONALITY_FILE);
  const existing = await readTextFile(path, "");
  if (!existing.trim()) {
    await writeTextFileAtomic(path, DEFAULT_PERSONALITY);
    return DEFAULT_PERSONALITY;
  }
  return existing;
}

export async function writePersonality(content: string): Promise<void> {
  await writeTextFileAtomic(matrixDir(PERSONALITY_FILE), content);
}

export async function appendPersonalityNote(note: string): Promise<void> {
  await appendToFile(PERSONALITY_FILE, `\n## Note\n${note}\n`);
}

async function appendToFile(name: string, fragment: string): Promise<void> {
  await appendLine(matrixDir(name), fragment);
}

export async function readProjects(): Promise<string> {
  return readTextFile(matrixDir(PROJECTS_FILE), "");
}

export async function appendProjectNote(note: string): Promise<void> {
  await appendLine(matrixDir(PROJECTS_FILE), note);
}

export async function readFacts(): Promise<string> {
  return readTextFile(matrixDir(FACTS_FILE), "");
}

export async function appendFact(note: string): Promise<void> {
  await appendLine(matrixDir(FACTS_FILE), `- ${note}`);
}

// ── Mode status ────────────────────────────────────────────────────────────

async function loadModeStatus(): Promise<ModeStatus> {
  return readJsonFile<ModeStatus>(matrixDir(MODE_STATUS_FILE), {
    global: (env.MATRIX_DEFAULT_MODE as RuntimeMode) ?? "agent",
    rooms: {},
  });
}

export async function getModeForRoom(roomId: string | null): Promise<RuntimeMode> {
  const status = await loadModeStatus();
  if (roomId && status.rooms[roomId] && isRuntimeMode(status.rooms[roomId])) {
    return status.rooms[roomId];
  }
  return isRuntimeMode(status.global) ? status.global : "agent";
}

export async function setModeForRoom(roomId: string | null, mode: RuntimeMode): Promise<RuntimeMode> {
  return withLock(matrixDir(MODE_STATUS_FILE), async () => {
    const status = await loadModeStatus();
    if (roomId) status.rooms[roomId] = mode;
    else status.global = mode;
    await writeJsonFileAtomic(matrixDir(MODE_STATUS_FILE), status);
    return mode;
  });
}

export async function getModeStatus(): Promise<ModeStatus> {
  return loadModeStatus();
}

// ── Conversation index (per-room running summaries) ───────────────────────

async function loadConversationIndex(): Promise<ConversationIndex> {
  return readJsonFile<ConversationIndex>(matrixDir(CONVERSATION_INDEX_FILE), { rooms: {} });
}

export async function recordConversation(roomId: string, summary: ConversationSummary): Promise<void> {
  // Concurrent rooms complete at the same time; without the lock two writers
  // read the same snapshot and the slower rename silently drops the other's
  // summaries.
  await withLock(matrixDir(CONVERSATION_INDEX_FILE), async () => {
    const index = await loadConversationIndex();
    if (!index.rooms[roomId]) index.rooms[roomId] = [];
    const list = index.rooms[roomId];
    list.push(summary);
    // Keep the last 25 per room so recall stays cheap (spec §8.3).
    if (list.length > 25) index.rooms[roomId] = list.slice(-25);
    await writeJsonFileAtomic(matrixDir(CONVERSATION_INDEX_FILE), index);
  });
}

export async function getRecentConversationSummaries(roomId: string, limit = 4): Promise<ConversationSummary[]> {
  const index = await loadConversationIndex();
  const list = index.rooms[roomId] ?? [];
  return list.slice(-limit);
}

/** Full conversation index (all rooms) — used by the admin oversight UI. */
export async function getConversationIndex(): Promise<ConversationIndex> {
  return loadConversationIndex();
}

// ── Daily logs ─────────────────────────────────────────────────────────────

function logFileForToday(): string {
  const d = new Date();
  const day = d.toISOString().slice(0, 10);
  return matrixDir(LOGS_DIR, `${day}.log`);
}

export async function logAction(line: string): Promise<void> {
  const ts = new Date().toISOString();
  await appendLine(logFileForToday(), `[${ts}] ${line}`);
}

export async function readTodayLog(): Promise<string> {
  return readTextFile(logFileForToday(), "(no log entries today yet)");
}

export async function readRecentLogs(days = 3): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() - i * 86400000);
    const day = d.toISOString().slice(0, 10);
    const log = await readTextFile(matrixDir(LOGS_DIR, `${day}.log`), "");
    if (log.trim()) parts.push(`## ${day}\n${log}`);
  }
  return parts.join("\n\n") || "(no recent logs)";
}

// ── Retrieval / context assembly (spec §8.3) ──────────────────────────────

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9äöüß]+/i)
      .filter((w) => w.length > 3 && w.length < 28),
  );
}

function score(text: string, queryTokens: Set<string>): number {
  if (!queryTokens.size) return 0;
  const tokens = tokenize(text);
  if (!tokens.size) return 0;
  let hits = 0;
  for (const t of queryTokens) if (tokens.has(t)) hits++;
  return hits / queryTokens.size;
}

/**
 * Build a compact, relevant memory block for the current message. Never dumps
 * whole files — selects by keyword overlap against facts/projects and injects
 * the recent conversation summaries verbatim (they were already summarized).
 */
export async function retrieveRelevant(input: {
  message: string;
  roomId: string | null;
  personaMode?: boolean;
}): Promise<string> {
  const tokens = tokenize(input.message);
  const facts = await readFacts();
  const projects = await readProjects();
  const factsBlock = facts.trim()
    ? topLines(facts, tokens, 6).join("\n")
    : "";
  const projectsBlock = projects.trim()
    ? topLines(projects, tokens, 6).join("\n")
    : "";

  const summaries = input.roomId
    ? await getRecentConversationSummaries(input.roomId, 3)
    : [];
  const summaryBlock = summaries.length
    ? summaries.map((s) => `- ${s.summary}`).join("\n")
    : "";

  const parts: string[] = [];
  if (input.personaMode) {
    const personality = (await readPersonality()).trim();
    if (personality) parts.push(`### Persona\n${personality}`);
  }
  if (summaryBlock) parts.push(`### Recent conversation (this room)\n${summaryBlock}`);
  if (factsBlock) parts.push(`### Relevant facts\n${factsBlock}`);
  if (projectsBlock) parts.push(`### Relevant project notes\n${projectsBlock}`);

  if (!parts.length) return "";
  return parts.join("\n\n");
}

function topLines(text: string, tokens: Set<string>, n: number): string[] {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  return lines
    .map((l) => ({ l, s: score(l, tokens) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.l);
}

/** The bot's own Matrix user id, used to stamp persona/memory ownership. */
export async function personaOwnerStamp(): Promise<string> {
  return fullUserId(env.MATRIX_BOT_USERNAME ?? "agent");
}
