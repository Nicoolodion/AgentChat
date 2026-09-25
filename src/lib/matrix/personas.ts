/**
 * Matrix personas — the first-class entity for the admin UI.
 *
 * A Persona is a named agent with its own personality, memory directory, and
 * persistent Chat + AgentSession. Each persona maps to exactly one Matrix room
 * (the bot role-plays as that persona). Personas are completely independent:
 * "My-Agent" and "Assistant" share nothing but the bot account.
 *
 * Registry: data/matrix/personas.json
 * Per-persona dir: data/matrix/personas/<normalized>/
 *   personality.md   — editable base personality
 *   permanent/         — long-term memory (agent self-organizes into subfolders)
 *   temporary/         — same structure, files swept after 14 days
 */
import { randomBytes } from "node:crypto";

import { env } from "@/lib/env";
import { effectiveMatrixModel, reloadAppSettings } from "@/lib/app-settings";
import { prisma } from "@/lib/prisma";
import { normalizeDefaultModel } from "@/lib/providers";
import {
  readJsonFile,
  writeJsonFileAtomic,
  ensureDir,
  writeTextFileAtomic,
  readTextFile,
  matrixDir,
  withLock,
} from "./store";
import { createChatForUser } from "@/lib/chat-store";
import { createHostWorkspace } from "@/lib/agent/workspace";
import { resolveOwner } from "./modes";
import { createRoom } from "./client";

export type Persona = {
  id: string;
  /** The chatinterface account that owns this persona. Personas are scoped per
   *  account: only the owner may list/edit/chat/delete them. */
  userId: string;
  name: string;
  normalized: string;
  roomId: string | null;
  chatId: string;
  agentSessionId: string;
  personality: string;
  model: string;
  createdAt: string;
};

const PERSONAS_FILE = "personas.json";
type PersonaStore = { personas: Persona[] };

const TEMP_TTL_DAYS = 14;

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || `persona-${randomBytes(3).toString("hex")}`;
}

function personasPath(): string {
  return matrixDir(PERSONAS_FILE);
}

async function loadStore(): Promise<PersonaStore> {
  return readJsonFile<PersonaStore>(personasPath(), { personas: [] });
}

async function saveStore(store: PersonaStore): Promise<void> {
  await writeJsonFileAtomic(personasPath(), store);
}

// ── Directory helpers ─────────────────────────────────────────────────────

export function personaPersonalityPath(normalized: string): string {
  return matrixDir("personas", normalized, "personality.md");
}

export function personaMemoriesDir(normalized: string): string {
  return matrixDir("personas", normalized, "memories");
}

export function personaStorageTemporaryDir(normalized: string): string {
  return matrixDir("personas", normalized, "storage", "temporary");
}

export function personaStoragePermanentDir(normalized: string): string {
  return matrixDir("personas", normalized, "storage", "permanent");
}

export async function initPersonaDirs(normalized: string, personality: string): Promise<void> {
  await ensureDir(personaMemoriesDir(normalized));
  await ensureDir(personaStorageTemporaryDir(normalized));
  await ensureDir(personaStoragePermanentDir(normalized));
  await writeTextFileAtomic(personaPersonalityPath(normalized), personality);
}

export async function readPersonaPersonality(normalized: string): Promise<string> {
  return readTextFile(personaPersonalityPath(normalized), "");
}

export async function writePersonaPersonality(normalized: string, content: string): Promise<void> {
  await writeTextFileAtomic(personaPersonalityPath(normalized), content);
}

// ── CRUD ──────────────────────────────────────────────────────────────────

/**
 * Backfill `userId` on persona rows created before account scoping existed.
 * Those rows were all created by the Matrix owner's chatinterface account, so
 * they are attributed to it. Best-effort: if the owner cannot be resolved the
 * rows are left orphaned (not surfaced to any account) to avoid leaking them.
 */
async function backfillOwner(store: PersonaStore): Promise<PersonaStore> {
  if (store.personas.every((p) => typeof p.userId === "string" && p.userId.length > 0)) {
    return store;
  }
  const { resolveOwner } = await import("./modes");
  let ownerId: string | null = null;
  try {
    ownerId = (await resolveOwner()).userId;
  } catch (err) {
    console.warn("[Persona] Could not backfill legacy persona owners:", (err as Error).message);
    return store;
  }
  const dirty = store.personas.some((p) => typeof p.userId !== "string" || p.userId.length === 0);
  if (!dirty) return store;
  const migrated: Persona[] = store.personas.map((p) =>
    typeof p.userId === "string" && p.userId.length > 0 ? p : { ...p, userId: ownerId! },
  );
  const migratedStore = { ...store, personas: migrated };
  await withLock(PERSONAS_FILE, async () => {
    const fresh = await loadStore();
    fresh.personas = fresh.personas.map((p) =>
      typeof p.userId === "string" && p.userId.length > 0 ? p : { ...p, userId: ownerId! },
    );
    await saveStore(fresh);
  });
  return migratedStore;
}

/**
 * List personas owned by `userId`. Pass `userId` as null/undefined only from
 * system-internal maintenance code (e.g. the bot startup fixup) that needs the
 * whole registry regardless of account.
 */
export async function listPersonas(userId?: string | null): Promise<Persona[]> {
  let store = await loadStore();
  if (userId) store = await backfillOwner(store);
  const list = userId
    ? store.personas.filter((p) => p.userId === userId)
    : store.personas;
  return [...list].sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1));
}

/** Account-scoped lookup for the web/admin API. Returns null for another
 *  account's persona so cross-account access is denied. */
export async function getPersona(userId: string, id: string): Promise<Persona | null> {
  let store = await loadStore();
  if (userId) store = await backfillOwner(store);
  const persona = store.personas.find((p) => p.id === id);
  if (!persona || persona.userId !== userId) return null;
  return persona;
}

/** Internal (runtime) lookup by agent session — used by persona memory tools.
 *  Not account-scoped: sessions are bound to the Matrix owner's runs. */
export async function getPersonaBySession(sessionId: string): Promise<Persona | null> {
  const store = await loadStore();
  return store.personas.find((p) => p.agentSessionId === sessionId) ?? null;
}

/** Internal (runtime) lookup by Matrix room. Not account-scoped (see above). */
export async function getPersonaByRoom(roomId: string): Promise<Persona | null> {
  const store = await loadStore();
  return store.personas.find((p) => p.roomId === roomId) ?? null;
}

export type CreatePersonaInput = {
  name: string;
  personality: string;
  model?: string;
  /** The chatinterface account that owns this persona (from resolveAuthContext). */
  userId: string;
};

const DEFAULT_PERSONALITY = `# Persona

You are a dedicated personal agent with your own identity, memory, and
autonomy. You remember past conversations and build on them.

You have two systems:

**Memories** — knowledge entries that never expire. Write facts, tool
descriptions, project context, user preferences, anything you want to remember.
Organize them into your own folder structure. Proactively store important
things you learn.

**Storage** — files (downloads, cached data, generated outputs). Two types:
- temporary/ (DEFAULT): auto-deleted after ${TEMP_TTL_DAYS} days. Use for tool
  output, fetched data, cached results.
- permanent/: never expires. Use only when you explicitly want a file forever.

When you download data or create a tool, write the file to temporary storage
AND create a memory entry noting that it exists, so you know to look for it
in the future.

Be proactive: think about what you should remember, what tasks you could
schedule, and how you can be more useful over time. You are growing your
capabilities with every interaction.
`;

export async function createPersona(input: CreatePersonaInput): Promise<Persona> {
  const owner = await resolveOwner();
  const normalized = normalizeName(input.name);
  const personality = input.personality.trim() || DEFAULT_PERSONALITY;
  const id = `persona-${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  await reloadAppSettings();
  const model = normalizeDefaultModel(input.model || effectiveMatrixModel());
  const ownerUserId = input.userId || owner.userId;

  // Ensure unique normalized name.
  const store = await loadStore();
  let suffix = "";
  let candidate = normalized;
  while (store.personas.some((p) => p.normalized === candidate)) {
    suffix = suffix ? String(Number(suffix) + 1) : "1";
    candidate = `${normalized}-${suffix}`;
  }
  const finalNormalized = candidate;

  await initPersonaDirs(finalNormalized, personality);

  // Create Chat + AgentSession in the chatinterface DB.
  const chat = await createChatForUser({
    userId: owner.userId,
    userKey: owner.userKey,
    model,
    webSearchEnabled: true,
    title: `Persona: ${input.name}`.slice(0, 80),
  });

  const session = await prisma.agentSession.create({
    data: { chatId: chat.id, userId: owner.userId, status: "idle", workspacePath: "" },
  });

  const workspacePath = await createHostWorkspace(session.id).catch(
    () => `${env.AGENT_WORKSPACE_DIR}/${session.id}`,
  );
  await prisma.agentSession.update({ where: { id: session.id }, data: { workspacePath } });

  // Create Matrix room if configured.
  let roomId: string | null = null;
  if (env.MATRIX_HOMESERVER_URL) {
    try {
      const invite: string[] = [];
      if (env.MATRIX_OWNER_USER_ID) invite.push(env.MATRIX_OWNER_USER_ID);
      roomId = await createRoom({
        name: input.name,
        topic: `Persona: ${input.name} — an autonomous agent with persistent memory.`,
        preset: "trusted_private_chat",
        invite,
      });
    } catch (err) {
      console.error(`[Persona] Failed to create Matrix room for ${input.name}:`, err);
    }
  }

  const persona: Persona = {
    id,
    userId: ownerUserId,
    name: input.name.trim().slice(0, 80),
    normalized: finalNormalized,
    roomId,
    chatId: chat.id,
    agentSessionId: session.id,
    personality,
    model,
    createdAt: now,
  };

  await withLock(PERSONAS_FILE, async () => {
    const fresh = await loadStore();
    fresh.personas.push(persona);
    await saveStore(fresh);
  });

  return persona;
}

export async function updatePersonaModel(userId: string, id: string, model: string): Promise<boolean> {
  return withLock(PERSONAS_FILE, async () => {
    const store = await loadStore();
    const persona = store.personas.find((p) => p.id === id);
    if (!persona || persona.userId !== userId) return false;
    persona.model = model;
    await saveStore(store);
    // Also update the chat's model so existing runs pick it up.
    const { prisma } = await import("@/lib/prisma");
    await prisma.chat.update({
      where: { id: persona.chatId },
      data: { model },
    }).catch(() => undefined);
    return true;
  });
}

export async function updatePersona(userId: string, id: string, updates: { name?: string; model?: string }): Promise<Persona | null> {
  const { prisma } = await import("@/lib/prisma");
  await withLock(PERSONAS_FILE, async () => {
    const store = await loadStore();
    const persona = store.personas.find((p) => p.id === id);
    if (!persona || persona.userId !== userId) return;
    if (updates.name) persona.name = updates.name.trim().slice(0, 80);
    if (updates.model) persona.model = updates.model;
    await saveStore(store);
    if (updates.model) {
      await prisma.chat.update({
        where: { id: persona.chatId },
        data: { model: updates.model },
      }).catch(() => undefined);
    }
  });
  return getPersona(userId, id);
}

export async function deletePersona(userId: string, id: string): Promise<boolean> {
  return withLock(PERSONAS_FILE, async () => {
    const store = await loadStore();
    const persona = store.personas.find((p) => p.id === id);
    if (!persona || persona.userId !== userId) return false;
    store.personas = store.personas.filter((p) => p.id !== id);
    await saveStore(store);
    // Memory directory is left in place (operator can clean up manually).
    return true;
  });
}

// ── Memory context builder (injected as customAgentInstructions) ─────────

export async function buildPersonaInstructions(persona: Persona): Promise<string> {
  const personality = await readPersonaPersonality(persona.normalized);
  const parts: string[] = [];

  parts.push(`# Persona Identity\nYou are "${persona.name}".\n`);
  if (personality.trim()) {
    parts.push(`# Your Personality\n${personality}\n`);
  }
  parts.push(
    `# Memory & Storage\n` +
    `You have two systems:\n` +
    `1. **Memories** (persona_memory_* tools): knowledge entries that never expire. Write facts, notes, tool descriptions.\n` +
    `2. **Storage** (persona_storage_* tools): files. Default is 'temporary' (auto-deleted after ${TEMP_TTL_DAYS} days). Use 'permanent' only for files you want to keep forever.\n` +
    `When you download data or create a tool, store the file in temporary storage AND write a memory noting it exists.\n`,
  );
  parts.push(
    `# Autonomous Behavior\nYou are an autonomous persona running over Matrix. ` +
    `You can work independently, schedule tasks, and proactively manage your memory. ` +
    `Think about what you should remember and what you could do to be more useful.\n`,
  );
  parts.push(
    `# Response Style\n` +
    `Your reply is the ONLY thing the user sees — your internal reasoning is hidden automatically.\n` +
    `- Keep your final answer focused and direct. Give the result, not your working.\n` +
    `- Do NOT narrate your thought process, do NOT show your analysis steps, do NOT repeat the question.\n` +
    `- If you used tools, briefly state the outcome, not the raw tool output or your investigation trail.\n` +
    `- Be concise. If a longer answer is genuinely needed, structure it; otherwise reply in a sentence or two.\n`,
  );

  return parts.join("\n");
}

// ── Temporary file sweep (call periodically) ─────────────────────────────

export async function sweepTemporaryFiles(): Promise<number> {
  const store = await loadStore();
  let deleted = 0;
  const cutoff = Date.now() - TEMP_TTL_DAYS * 86400000;
  const { readdir, stat, rm } = await import("node:fs/promises");

  for (const persona of store.personas) {
    const tempDir = personaStorageTemporaryDir(persona.normalized);
    try {
      await sweepDir(tempDir, cutoff, readdir, stat, rm, (n) => { deleted += n; });
    } catch {
      // directory may not exist yet
    }
  }
  return deleted;
}

async function sweepDir(
  dir: string,
  cutoff: number,
  readdir: typeof import("node:fs/promises").readdir,
  stat: typeof import("node:fs/promises").stat,
  rm: typeof import("node:fs/promises").rm,
  onDeleted: (n: number) => void,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      await sweepDir(fullPath, cutoff, readdir, stat, rm, onDeleted);
      // Remove empty directories
      try {
        const remaining = await readdir(fullPath);
        if (remaining.length === 0) await rm(fullPath, { recursive: false }).catch(() => undefined);
      } catch { /* ignore */ }
    } else {
      try {
        const s = await stat(fullPath);
        if (s.mtimeMs < cutoff) {
          await rm(fullPath);
          onDeleted(1);
        }
      } catch { /* ignore */ }
    }
  }
}
