/**
 * Persona memory + storage tools — executed server-side.
 *
 * Two distinct concepts:
 * - **Memories**: knowledge entries (markdown). Never expire. No categories.
 *   The agent autonomously writes facts, notes, tool descriptions, etc.
 * - **Storage**: actual files (downloads, images, scripts, data). Two types:
 *   - temporary/ (DEFAULT): swept after 14 days. For tool output, fetched data.
 *   - permanent/: never expires. For things she explicitly wants to keep.
 *
 * Persona directory layout:
 *   data/matrix/personas/<normalized>/
 *     personality.md
 *     memories/              — knowledge entries, self-organized subfolders
 *     storage/
 *       temporary/           — files, 14-day TTL (default for storage tools)
 *       permanent/           — files, never expire
 */
import { join, normalize, resolve, sep } from "node:path";
import { readFile, writeFile, readdir, stat, rm, mkdir } from "node:fs/promises";

import type { Persona } from "./personas";
import { getPersonaBySession } from "./personas";
import { personaMemoriesDir, personaStorageTemporaryDir, personaStoragePermanentDir } from "./personas";

const TEMP_TTL_DAYS = 14;

function isSafePath(p: string): boolean {
  const norm = normalize(p);
  return !norm.startsWith("..") && !norm.startsWith("/") && !norm.includes("\\");
}

function resolveMemoryPath(base: string, relPath: string): string {
  // Resolve BOTH sides: `matrixDir()` returns a relative path by default
  // ("data/matrix"), so comparing the absolute resolved target against a raw
  // relative base would reject every legitimate path.
  const absBase = resolve(base);
  const full = resolve(join(absBase, normalize(relPath)));
  if (full !== absBase && !full.startsWith(absBase + sep)) {
    throw new Error("Path traversal blocked");
  }
  return full;
}

async function resolvePersona(sessionId: string): Promise<Persona> {
  const persona = await getPersonaBySession(sessionId);
  if (!persona) throw new Error("No persona associated with this session");
  return persona;
}

// ── Memory tools (knowledge entries, never expire) ──────────────────────────

export async function personaMemoryRead(
  sessionId: string,
  args: { path: string },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = personaMemoriesDir(persona.normalized);
    const full = resolveMemoryPath(base, args.path);
    const content = await readFile(full, "utf8");
    return { ok: true, result: { content, path: args.path } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.includes("ENOENT") ? `Memory not found: ${args.path}` : msg };
  }
}

export async function personaMemoryWrite(
  sessionId: string,
  args: { path: string; content: string },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = personaMemoriesDir(persona.normalized);
    const full = resolveMemoryPath(base, args.path);
    await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await writeFile(full, args.content, "utf8");
    return { ok: true, result: { path: args.path, bytes: args.content.length } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

type FileEntry = { name: string; path: string; type: "file" | "directory"; size: number };

export async function personaMemoryList(
  sessionId: string,
  args: { path?: string },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    const relPath = args.path ?? ".";
    if (!isSafePath(relPath)) return { ok: false, error: "Invalid path" };
    const base = personaMemoriesDir(persona.normalized);
    const full = resolveMemoryPath(base, relPath);
    const entries = await readdir(full, { withFileTypes: true });
    const result: FileEntry[] = [];
    for (const entry of entries) {
      let size = 0;
      if (entry.isFile()) {
        try { size = (await stat(join(full, entry.name))).size; } catch { /* ignore */ }
      }
      result.push({
        name: entry.name,
        path: relPath === "." ? entry.name : `${relPath}/${entry.name}`,
        type: entry.isDirectory() ? "directory" : "file",
        size,
      });
    }
    result.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
    return { ok: true, result: { entries: result, path: relPath } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function personaMemoryDelete(
  sessionId: string,
  args: { path: string },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = personaMemoriesDir(persona.normalized);
    const full = resolveMemoryPath(base, args.path);
    const s = await stat(full);
    await rm(full, { recursive: s.isDirectory() });
    return { ok: true, result: { deleted: args.path } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.includes("ENOENT") ? `Not found: ${args.path}` : msg };
  }
}

// ── Storage tools (files: temporary [default, 14d TTL] or permanent) ────────

export type StorageType = "temporary" | "permanent";

function storageBase(persona: Persona, storage: StorageType): string {
  return storage === "permanent" ? personaStoragePermanentDir(persona.normalized) : personaStorageTemporaryDir(persona.normalized);
}

export async function personaStorageRead(
  sessionId: string,
  args: { path: string; storage?: StorageType },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    const storage = args.storage ?? "temporary";
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = storageBase(persona, storage);
    const full = resolveMemoryPath(base, args.path);
    const content = await readFile(full, "utf8");
    return { ok: true, result: { content, path: args.path, storage } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.includes("ENOENT") ? `File not found: ${args.path}` : msg };
  }
}

export async function personaStorageWrite(
  sessionId: string,
  args: { path: string; content: string; storage?: StorageType },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    const storage = args.storage ?? "temporary";
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = storageBase(persona, storage);
    const full = resolveMemoryPath(base, args.path);
    await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await writeFile(full, args.content, "utf8");
    return { ok: true, result: { path: args.path, storage, bytes: args.content.length } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function personaStorageList(
  sessionId: string,
  args: { path?: string; storage?: StorageType },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    const storage = args.storage ?? "temporary";
    const relPath = args.path ?? ".";
    if (!isSafePath(relPath)) return { ok: false, error: "Invalid path" };
    const base = storageBase(persona, storage);
    const full = resolveMemoryPath(base, relPath);
    const entries = await readdir(full, { withFileTypes: true });
    const result: FileEntry[] = [];
    for (const entry of entries) {
      let size = 0;
      if (entry.isFile()) {
        try { size = (await stat(join(full, entry.name))).size; } catch { /* ignore */ }
      }
      result.push({
        name: entry.name,
        path: relPath === "." ? entry.name : `${relPath}/${entry.name}`,
        type: entry.isDirectory() ? "directory" : "file",
        size,
      });
    }
    result.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
    return { ok: true, result: { entries: result, storage, path: relPath } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function personaStorageDelete(
  sessionId: string,
  args: { path: string; storage?: StorageType },
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  try {
    const persona = await resolvePersona(sessionId);
    const storage = args.storage ?? "temporary";
    if (!isSafePath(args.path)) return { ok: false, error: "Invalid path" };
    const base = storageBase(persona, storage);
    const full = resolveMemoryPath(base, args.path);
    const s = await stat(full);
    await rm(full, { recursive: s.isDirectory() });
    return { ok: true, result: { deleted: args.path, storage } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.includes("ENOENT") ? `Not found: ${args.path}` : msg };
  }
}

// ── Dispatch (called from orchestrator executeSandboxTool) ─────────────────

export async function executePersonaMemoryTool(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  switch (toolName) {
    case "persona_memory_read":
      return personaMemoryRead(sessionId, args as Parameters<typeof personaMemoryRead>[1]);
    case "persona_memory_write":
      return personaMemoryWrite(sessionId, args as Parameters<typeof personaMemoryWrite>[1]);
    case "persona_memory_list":
      return personaMemoryList(sessionId, args as Parameters<typeof personaMemoryList>[1]);
    case "persona_memory_delete":
      return personaMemoryDelete(sessionId, args as Parameters<typeof personaMemoryDelete>[1]);
    case "persona_storage_read":
      return personaStorageRead(sessionId, args as Parameters<typeof personaStorageRead>[1]);
    case "persona_storage_write":
      return personaStorageWrite(sessionId, args as Parameters<typeof personaStorageWrite>[1]);
    case "persona_storage_list":
      return personaStorageList(sessionId, args as Parameters<typeof personaStorageList>[1]);
    case "persona_storage_delete":
      return personaStorageDelete(sessionId, args as Parameters<typeof personaStorageDelete>[1]);
    default:
      return { ok: false, error: `Unknown persona tool: ${toolName}` };
  }
}

// ── Tool schemas ────────────────────────────────────────────────────────────

import type { ChatCompletionTool } from "openai/resources/chat/completions/completions";

export const PERSONA_TOOL_SCHEMAS: ChatCompletionTool[] = [
  // ── Memory tools (knowledge entries, never expire) ──────────────────────
  {
    type: "function",
    function: {
      name: "persona_memory_write",
      description: "Write a memory entry (knowledge that never expires). Use for facts, notes, tool descriptions, project context. Organize into subfolders as you see fit (e.g. 'facts/user-preferences.md', 'tools/web-fetcher.md').",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path in memories/ (e.g. 'facts/likes-coffee.md')" },
          content: { type: "string", description: "Memory content (UTF-8 text, markdown recommended)" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_memory_read",
      description: "Read a memory entry by path.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path in memories/" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_memory_list",
      description: "List memory entries. Path defaults to root ('.').",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", default: ".", description: "Directory to list (relative)" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_memory_delete",
      description: "Delete a memory entry or directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to delete" },
        },
        required: ["path"],
      },
    },
  },
  // ── Storage tools (files: temporary [default, 14d TTL] or permanent) ────
  {
    type: "function",
    function: {
      name: "persona_storage_write",
      description: "Write a file to storage. DEFAULT is 'temporary' (auto-deleted after 14 days) — use this for tool output, downloaded data, cached results. Use 'permanent' only for files you explicitly want to keep forever.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path (e.g. 'downloads/page.html', 'cache/weather.json')" },
          content: { type: "string", description: "File content (UTF-8 text)" },
          storage: { type: "string", enum: ["temporary", "permanent"], default: "temporary" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_storage_read",
      description: "Read a file from storage. Defaults to temporary storage.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path" },
          storage: { type: "string", enum: ["temporary", "permanent"], default: "temporary" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_storage_list",
      description: "List files in storage. Defaults to temporary storage, root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", default: "." },
          storage: { type: "string", enum: ["temporary", "permanent"], default: "temporary" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "persona_storage_delete",
      description: "Delete a file from storage. Defaults to temporary storage.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to delete" },
          storage: { type: "string", enum: ["temporary", "permanent"], default: "temporary" },
        },
        required: ["path"],
      },
    },
  },
];

export const PERSONA_TOOL_PROMPT = `
### Persona Memory & Storage

You have two distinct systems:

**1. Memories** (knowledge entries — never expire, no categories)
- persona_memory_write(path, content) — write a fact, note, tool description, project context
- persona_memory_read(path) — read a memory
- persona_memory_list(path?) — list memories (default: root)
- persona_memory_delete(path) — delete a memory

Memories are how you remember things across conversations. Proactively store important information: when you learn something new, build a tool, or discover a useful pattern, write it to memory. Organize your own folder structure (e.g. memories/facts/, memories/tools/, memories/projects/).

**2. Storage** (files — temporary by default, or permanent)
- persona_storage_write(path, content, storage?) — write a file (DEFAULT: temporary)
- persona_storage_read(path, storage?) — read a file (default: temporary)
- persona_storage_list(path?, storage?) — list files (default: temporary, root)
- persona_storage_delete(path, storage?) — delete a file (default: temporary)

Storage is for actual files: downloaded data, cached results, generated images, scripts. Use **temporary** (the default) for most things — files here are auto-deleted after ${TEMP_TTL_DAYS} days. Use **permanent** only when you explicitly want a file to survive forever.

When you download data or create a tool output, write it to temporary storage AND create a memory entry noting that it exists, so you know to look for it in the future.`;
