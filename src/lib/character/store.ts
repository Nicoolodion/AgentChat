import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";

import {
  sandboxFileList,
  sandboxFileRead,
  sandboxFileWrite,
} from "@/lib/agent/sandbox";
import {
  createHostWorkspace,
  listHostWorkspaceFiles,
  resolveHostWorkspaceFile,
} from "@/lib/agent/workspace";
import {
  parseCharacterCard,
  validateCharacterCard,
  type CharacterHealth,
  type ParsedCharacterCard,
} from "@/lib/character/card";
import {
  crc32,
  embedCardJsonInPng,
  extractCardJsonFromPng,
  isPngBuffer,
} from "@/lib/character/png";

export type CharacterFileMeta = {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
  valid: boolean;
  spec?: string;
  characterName?: string;
  error?: string;
};

export type LoadedCharacter = {
  path: string;
  text: string;
  raw: Record<string, unknown>;
  card: ParsedCharacterCard;
  health: CharacterHealth;
  modifiedAt: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

export function isValidCharacterPath(filePath: string): boolean {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  if (!filePath.startsWith("output/")) return false;
  if (!filePath.toLowerCase().endsWith(".json")) return false;
  if (filePath.includes("..")) return false;
  if (filePath.includes("\\")) return false;
  if (filePath.includes("\u0000")) return false;
  if (filePath.startsWith("/") || filePath.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(filePath)) return false;
  return true;
}

function isSafeOutputPath(filePath: string): boolean {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  if (!filePath.startsWith("output/")) return false;
  if (filePath.includes("..")) return false;
  if (filePath.includes("\\")) return false;
  if (filePath.includes("\u0000")) return false;
  if (filePath.startsWith("/")) return false;
  if (/^[A-Za-z]:/.test(filePath)) return false;
  return true;
}

export function sanitizeCharacterFileName(input: string): string {
  let name = typeof input === "string" ? input.trim() : "";
  name = name.replace(/\\/g, "/");
  name = name.split("/").pop() ?? "";
  name = name
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/^\.+/, "")
    .replace(/[\s.]+$/g, "")
    .trim();

  if (!name) return "character.json";

  if (name.toLowerCase().endsWith(".json")) {
    const stem = name.slice(0, -5).trim() || "character";
    return `${stem.slice(0, 115)}.json`;
  }
  return `${name.slice(0, 115)}.json`;
}

export function slugifyCharacterName(name: string): string {
  const slug = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug || "character";
}

function toOutputRelativePath(
  sessionId: string,
  entryPath: string,
  name: string
): string {
  const normalized = entryPath.replace(/\\/g, "/");
  const marker = `/${sessionId}/`;
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex >= 0) {
    const relative = normalized.slice(markerIndex + marker.length);
    if (isValidCharacterPath(relative)) return relative;
  }

  const base = normalized.split("/").pop() || name;
  const candidate = `output/${base}`;
  if (isValidCharacterPath(candidate)) return candidate;
  return `output/${sanitizeCharacterFileName(base)}`;
}

async function readTextBestEffort(
  sessionId: string,
  filePath: string,
  preferSandbox: boolean
): Promise<string | null> {
  if (preferSandbox) {
    try {
      const result = await sandboxFileRead(sessionId, filePath, "utf8");
      return result.content;
    } catch {
      // Fall through to the host copy.
    }
  }
  try {
    return await readFile(resolveHostWorkspaceFile(sessionId, filePath), "utf8");
  } catch {
    return null;
  }
}

function looksLikeCharacterCard(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;

  const spec = typeof value.spec === "string" ? value.spec.toLowerCase() : "";
  if (spec.startsWith("chara_card")) return true;

  const data = isPlainObject(value.data) ? value.data : value;
  const hasText = (key: string) =>
    typeof data[key] === "string" && (data[key] as string).trim().length > 0;

  return (
    hasText("description") ||
    hasText("first_mes") ||
    (hasText("name") &&
      (hasText("personality") ||
        hasText("scenario") ||
        isPlainObject(data.character_book)))
  );
}

function buildMeta(
  base: { path: string; name: string; size: number; modifiedAt: string },
  text: string | null
): CharacterFileMeta {
  if (text === null) {
    return { ...base, valid: false, error: "File could not be read." };
  }

  try {
    const parsed = JSON.parse(stripBom(text)) as unknown;
    if (!isPlainObject(parsed)) {
      throw new Error("File does not contain a JSON object.");
    }
    if (!looksLikeCharacterCard(parsed)) {
      throw new Error("Not a character card (missing spec, description, or first_mes).");
    }
    const card = parseCharacterCard(parsed);
    return {
      ...base,
      valid: true,
      spec: card.spec,
      characterName: card.name,
    };
  } catch (error) {
    return {
      ...base,
      valid: false,
      error: error instanceof Error ? error.message : "Invalid JSON.",
    };
  }
}

export async function listCharacterFiles(
  sessionId: string
): Promise<CharacterFileMeta[]> {
  let sandboxEntries: Awaited<ReturnType<typeof sandboxFileList>> | null = null;
  try {
    sandboxEntries = await sandboxFileList(sessionId, "/output");
  } catch {
    sandboxEntries = null;
  }

  if (Array.isArray(sandboxEntries)) {
    const metas: CharacterFileMeta[] = [];
    for (const entry of sandboxEntries) {
      if (entry.is_directory) continue;
      if (!entry.name.toLowerCase().endsWith(".json")) continue;
      const filePath = toOutputRelativePath(sessionId, entry.path, entry.name);
      const text = await readTextBestEffort(sessionId, filePath, true);
      metas.push(
        buildMeta(
          {
            path: filePath,
            name: entry.name,
            size: entry.size,
            modifiedAt: entry.modified_at,
          },
          text
        )
      );
    }
    return metas.sort((a, b) => a.name.localeCompare(b.name));
  }

  // Sandbox unreachable: list/read the bind-mounted host workspace instead.
  await createHostWorkspace(sessionId).catch(() => undefined);
  const hostFiles = await listHostWorkspaceFiles(sessionId, "output").catch(
    () => []
  );

  const metas: CharacterFileMeta[] = [];
  for (const file of hostFiles) {
    if (file.isDirectory) continue;
    if (!file.name.toLowerCase().endsWith(".json")) continue;
    let filePath = file.path;
    if (!isValidCharacterPath(filePath)) {
      filePath = `output/${sanitizeCharacterFileName(file.name)}`;
    }
    const text = await readTextBestEffort(sessionId, filePath, false);
    metas.push(
      buildMeta(
        {
          path: filePath,
          name: file.name,
          size: file.size,
          modifiedAt: file.modifiedAt,
        },
        text
      )
    );
  }
  return metas.sort((a, b) => a.name.localeCompare(b.name));
}

export async function readCharacterFile(
  sessionId: string,
  filePath: string
): Promise<LoadedCharacter> {
  if (!isValidCharacterPath(filePath)) {
    throw new Error("Invalid character file path.");
  }

  let text: string;
  let modifiedAt: string;

  try {
    const result = await sandboxFileRead(sessionId, filePath, "utf8");
    text = result.content;
    modifiedAt = result.modified_at || new Date().toISOString();
  } catch {
    const hostPath = resolveHostWorkspaceFile(sessionId, filePath);
    text = await readFile(hostPath, "utf8");
    const info = await stat(hostPath).catch(() => null);
    modifiedAt = info ? info.mtime.toISOString() : new Date().toISOString();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    throw new Error("Character file is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Character file is not a JSON object.");
  }

  return {
    path: filePath,
    text,
    raw: parsed,
    card: parseCharacterCard(parsed),
    health: validateCharacterCard(parsed),
    modifiedAt,
  };
}

export async function writeCharacterFile(
  sessionId: string,
  filePath: string,
  text: string
): Promise<void> {
  if (!isValidCharacterPath(filePath)) {
    throw new Error("Invalid character file path.");
  }

  try {
    await sandboxFileWrite(sessionId, filePath, text, "utf8");
    return;
  } catch {
    // Sandbox unreachable — persist to the host bind mount instead.
  }

  const hostPath = resolveHostWorkspaceFile(sessionId, filePath);
  await mkdir(path.dirname(hostPath), { recursive: true });
  await writeFile(hostPath, text, "utf8");
}

/** Persist a binary sibling (e.g. an imported card's avatar PNG). */
async function writeOutputBinary(
  sessionId: string,
  filePath: string,
  buffer: Buffer
): Promise<void> {
  if (!isSafeOutputPath(filePath)) {
    throw new Error("Invalid output file path.");
  }

  try {
    await sandboxFileWrite(sessionId, filePath, buffer.toString("base64"), "base64");
    return;
  } catch {
    // Sandbox unreachable — persist to the host bind mount instead.
  }

  const hostPath = resolveHostWorkspaceFile(sessionId, filePath);
  await mkdir(path.dirname(hostPath), { recursive: true });
  await writeFile(hostPath, buffer);
}

export async function loadSelectedCharacter(
  sessionId: string,
  preferredPath?: string | null
): Promise<LoadedCharacter | null> {
  if (preferredPath && isValidCharacterPath(preferredPath)) {
    try {
      return await readCharacterFile(sessionId, preferredPath);
    } catch {
      // Preferred card is gone or unreadable; fall back to the list below.
    }
  }

  const files = await listCharacterFiles(sessionId).catch(() => []);
  for (const file of files) {
    if (!file.valid) continue;
    try {
      return await readCharacterFile(sessionId, file.path);
    } catch {
      // Skip unreadable entries and keep looking.
    }
  }
  return null;
}

function stemOfFileName(fileName: string): string {
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? "";
  const stem = base.replace(/\.[A-Za-z0-9]+$/, "").trim();
  return stem || "character";
}

export async function importCharacterFile(
  sessionId: string,
  fileName: string,
  data: Buffer | string
): Promise<LoadedCharacter> {
  let text: string;
  const pngImport = typeof data !== "string" && isPngBuffer(data);

  if (typeof data === "string") {
    text = stripBom(data);
  } else if (pngImport) {
    const embedded = extractCardJsonFromPng(data);
    if (!embedded) {
      throw new Error("PNG does not contain an embedded character card.");
    }
    text = embedded;
  } else {
    text = stripBom(data.toString("utf8"));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Character file is not valid JSON.");
  }

  if (!looksLikeCharacterCard(parsed)) {
    throw new Error("File does not contain a character card.");
  }

  const card = parseCharacterCard(parsed);
  const sourceName =
    card.name && card.name !== "Unnamed" ? card.name : stemOfFileName(fileName);

  const slug = slugifyCharacterName(sourceName);
  const existing = await listCharacterFiles(sessionId).catch(() => []);
  const used = new Set(existing.map((file) => file.name.toLowerCase()));

  let candidate = `${slug}.json`;
  let counter = 1;
  while (used.has(candidate.toLowerCase())) {
    counter += 1;
    candidate = `${slug}-${counter}.json`;
  }

  const filePath = `output/${candidate}`;
  await writeCharacterFile(sessionId, filePath, JSON.stringify(parsed, null, 3));
  if (pngImport) {
    // Keep the original avatar so a PNG export round-trips with its image
    // instead of falling back to the generated placeholder.
    const avatarPath = `output/${candidate.replace(/\.json$/i, ".png")}`;
    await writeOutputBinary(sessionId, avatarPath, data as Buffer).catch(
      () => undefined
    );
  }
  return readCharacterFile(sessionId, filePath);
}

export async function findCharacterAvatar(
  sessionId: string,
  cardPath: string
): Promise<Buffer | null> {
  if (!isValidCharacterPath(cardPath)) return null;

  const pngPath = cardPath.replace(/\.json$/i, ".png");
  if (!isSafeOutputPath(pngPath)) return null;

  try {
    const result = await sandboxFileRead(sessionId, pngPath, "base64");
    const buffer = Buffer.from(result.content, "base64");
    return buffer.length > 0 ? buffer : null;
  } catch {
    try {
      const buffer = await readFile(resolveHostWorkspaceFile(sessionId, pngPath));
      return buffer.length > 0 ? buffer : null;
    } catch {
      return null;
    }
  }
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "latin1");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/**
 * Build a solid dark PNG placeholder with only Node built-ins. Used when a
 * card has no avatar so exports still produce a valid, viewable PNG.
 */
function createPlaceholderPng(size = 512): Buffer {
  const row = Buffer.alloc(1 + size * 3);
  row[0] = 0; // no filter
  for (let x = 0; x < size; x++) {
    row[1 + x * 3] = 24;
    row[2 + x * 3] = 26;
    row[3 + x * 3] = 32;
  }

  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw, { level: 9 })),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export async function exportCharacterPng(
  sessionId: string,
  cardPath: string,
  basePng?: Buffer
): Promise<Buffer> {
  const loaded = await readCharacterFile(sessionId, cardPath);
  const base = basePng ?? createPlaceholderPng(512);
  const specVersion =
    loaded.card.specVersion ||
    (loaded.card.spec === "chara_card_v3" ? "3.0" : undefined);

  return embedCardJsonInPng(
    base,
    JSON.stringify(loaded.raw, null, 2),
    specVersion
  );
}
