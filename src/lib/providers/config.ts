/**
 * Multi-provider configuration.
 *
 * Providers live in data/providers.json (or PROVIDERS_CONFIG_PATH) and are
 * managed from the admin settings UI. The file is hot-reloadable: the parsed
 * provider list is cached in memory and refreshed whenever the file's mtime
 * changes, so edits apply without a restart. Sync consumers
 * (normalizeDefaultModel & co) read the latest snapshot; async entry points
 * call reloadProviders() first.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { randomBytes } from "node:crypto";

import { env } from "@/lib/env";

import type { ProviderConfig, ResolvedProvider } from "./types";
import { getProviderBehaviors } from "./types";

const providerSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).optional(),
  baseUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("http://") || u.startsWith("https://"), {
      message: "baseUrl must use http:// or https://",
    }),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  prefix: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  adminOnly: z.boolean().optional(),
  format: z.enum(["openai", "anthropic"]).optional(),
  modelFormats: z.record(z.string(), z.enum(["openai", "anthropic"])).optional(),
});

/** Prefixes are stored with their trailing colon. */
function normalizePrefix(prefix: string): string {
  return prefix.endsWith(":") ? prefix : `${prefix}:`;
}

export function providersConfigPath(): string {
  return env.PROVIDERS_CONFIG_PATH || join(env.DATA_DIR, "providers.json");
}

function resolveApiKey(config: ProviderConfig): string {
  // Prefer whichever source actually resolves non-empty: a configured
  // `apiKeyEnv` whose env var is unset/blank must not silently deactivate a
  // provider that also has a valid stored `apiKey`.
  const fromEnv = config.apiKeyEnv ? process.env[config.apiKeyEnv]?.trim() : undefined;
  return fromEnv || config.apiKey?.trim() || "";
}

/**
 * Merge file entries with extra seed entries (win by id) and validate: unique
 * ids, unique prefixes, at most one prefix-less provider. Both wire formats
 * (OpenAI chat-completions and Anthropic Messages) are supported. Broken
 * entries are skipped with a warning instead of taking the whole app down.
 * Pure — exported for tests.
 */
export function buildResolvedProviders(
  fileEntries: ProviderConfig[],
  seeds: ProviderConfig[] = [],
): ResolvedProvider[] {
  const fileIds = new Set(fileEntries.map((e) => e.id));
  const all = [...fileEntries, ...seeds.filter((s) => !fileIds.has(s.id))];

  const resolved: ResolvedProvider[] = [];
  const prefixes = new Map<string, string>();
  let prefixLessOwner: string | null = null;

  for (const entry of all) {
    if (entry.prefix) {
      const owner = prefixes.get(entry.prefix);
      if (owner) {
        console.warn(`[Providers] "${entry.id}" reuses prefix "${entry.prefix}" from "${owner}" — skipped.`);
        continue;
      }
      prefixes.set(entry.prefix, entry.id);
    } else if (prefixLessOwner) {
      console.warn(`[Providers] "${entry.id}" has no prefix but "${prefixLessOwner}" already owns bare ids — skipped.`);
      continue;
    } else {
      prefixLessOwner = entry.id;
    }

    const config: ProviderConfig = { ...entry, apiKey: resolveApiKey(entry) };
    resolved.push({
      config,
      enabled: entry.enabled !== false,
      active: Boolean(config.apiKey),
      behaviors: getProviderBehaviors(config.type),
    });
  }

  const active = resolved.filter((p) => p.enabled && p.active);
  if (active.length > 1 && !active.some((p) => !p.config.prefix)) {
    console.warn(
      `[Providers] No prefix-less provider is active; bare model ids route to "${active[0].config.displayName}". ` +
        `Give all but one provider a prefix to avoid ambiguity.`,
    );
  }
  return resolved;
}

async function readProviderEntries(file: string): Promise<ProviderConfig[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    console.error(`[Providers] Could not read/parse ${file}, using empty config:`, err);
    return [];
  }
  const candidates = (raw as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(candidates)) {
    console.error(`[Providers] ${file} must contain {"providers": [...]}, using empty config.`);
    return [];
  }

  const entries: ProviderConfig[] = [];
  candidates.forEach((candidate, index) => {
    const parsed = providerSchema.safeParse(candidate);
    if (!parsed.success) {
      console.error(`[Providers] Invalid provider entry #${index} in ${file}: ${parsed.error.message}`);
      return;
    }
    const e = parsed.data;
    entries.push({
      id: e.id,
      displayName: e.displayName ?? e.id,
      baseUrl: e.baseUrl,
      apiKey: e.apiKey ?? "",
      apiKeyEnv: e.apiKeyEnv,
      prefix: e.prefix ? normalizePrefix(e.prefix) : undefined,
      type: e.type,
      headers: e.headers,
      enabled: e.enabled === false ? false : undefined,
      adminOnly: e.adminOnly === true ? true : undefined,
      format: e.format ?? "openai",
      modelFormats:
        e.modelFormats && Object.keys(e.modelFormats).length > 0 ? e.modelFormats : undefined,
    });
  });
  return entries;
}

/** Read the raw provider file entries (empty when the file is absent/invalid). */
export async function readProviderConfigFile(): Promise<ProviderConfig[]> {
  return readProviderEntries(providersConfigPath());
}

export type ProviderValidationResult =
  | { ok: true; entries: ProviderConfig[] }
  | { ok: false; error: string };

/**
 * Validate a provider list coming from the admin UI. Stricter than the
 * tolerant file reader: rejects the whole payload with a human-readable error
 * instead of silently dropping entries.
 */
export function validateProviderEntries(raw: unknown): ProviderValidationResult {
  if (!Array.isArray(raw)) return { ok: false, error: "providers must be an array." };

  const entries: ProviderConfig[] = [];
  const ids = new Set<string>();
  const prefixes = new Set<string>();
  let prefixLess: string | null = null;

  for (const [index, candidate] of raw.entries()) {
    const parsed = providerSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `Provider #${index + 1}: ${issue?.message ?? "invalid entry"}` };
    }
    const e = parsed.data;
    const id = e.id.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
      return { ok: false, error: `Provider #${index + 1}: id may only contain letters, numbers, "-" and "_".` };
    }
    if (ids.has(id)) return { ok: false, error: `Duplicate provider id "${id}".` };
    ids.add(id);

    const prefix = e.prefix?.trim() ? normalizePrefix(e.prefix.trim()) : undefined;
    if (prefix) {
      if (prefixes.has(prefix)) return { ok: false, error: `Duplicate model prefix "${prefix}".` };
      prefixes.add(prefix);
    } else if (prefixLess) {
      return {
        ok: false,
        error: `Only one provider may omit a prefix (bare model ids). "${prefixLess}" already owns them.`,
      };
    } else {
      prefixLess = id;
    }

    for (const [key, value] of Object.entries(e.headers ?? {})) {
      if (!key.trim()) return { ok: false, error: `Provider "${id}": header names must not be empty.` };
      if (typeof value !== "string") return { ok: false, error: `Provider "${id}": header "${key}" must be a string.` };
    }

    const modelFormats: Record<string, "openai" | "anthropic"> = {};
    for (const [pattern, format] of Object.entries(e.modelFormats ?? {})) {
      const key = pattern.trim();
      if (!key) {
        return { ok: false, error: `Provider "${id}": model format patterns must not be empty.` };
      }
      modelFormats[key] = format;
    }

    entries.push({
      id,
      displayName: e.displayName?.trim() || id,
      baseUrl: e.baseUrl.replace(/\/+$/, ""),
      apiKey: e.apiKey ?? "",
      apiKeyEnv: e.apiKeyEnv?.trim() || undefined,
      prefix,
      type: e.type?.trim() || undefined,
      headers: e.headers && Object.keys(e.headers).length > 0 ? e.headers : undefined,
      enabled: e.enabled === false ? false : undefined,
      adminOnly: e.adminOnly === true ? true : undefined,
      format: e.format ?? "openai",
      modelFormats: Object.keys(modelFormats).length > 0 ? modelFormats : undefined,
    });
  }

  return { ok: true, entries };
}

/**
 * Atomically persist the provider list and refresh the in-memory snapshot.
 * Callers must run validateProviderEntries() first.
 */
export async function saveProviderConfigFile(entries: ProviderConfig[]): Promise<void> {
  const file = providersConfigPath();
  await mkdir(dirname(file), { recursive: true });

  const payload = {
    providers: entries.map((entry) => ({
      id: entry.id,
      displayName: entry.displayName,
      baseUrl: entry.baseUrl,
      ...(entry.apiKey ? { apiKey: entry.apiKey } : {}),
      ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
      ...(entry.prefix ? { prefix: entry.prefix } : {}),
      ...(entry.type ? { type: entry.type } : {}),
      ...(entry.headers && Object.keys(entry.headers).length > 0 ? { headers: entry.headers } : {}),
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(entry.adminOnly ? { adminOnly: true } : {}),
      ...(entry.format ? { format: entry.format } : {}),
      ...(entry.modelFormats && Object.keys(entry.modelFormats).length > 0
        ? { modelFormats: entry.modelFormats }
        : {}),
    })),
  };

  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmp, file);

  cachedMtime = undefined;
  await reloadProviders();
}

// Boot-initialized empty (the config file is loaded as soon as the first async
// entry point calls reloadProviders()); sync consumers always get a valid list.
let snapshot: ResolvedProvider[] = buildResolvedProviders([]);
let cachedMtime: number | null | undefined; // undefined = never checked

/** Latest parsed provider list (safe to call synchronously). */
export function getProvidersSnapshot(): ResolvedProvider[] {
  return snapshot;
}

/**
 * Re-read the provider config if the file changed on disk. Cheap (one stat)
 * and safe to call from every async entry point; edits apply without restart.
 */
export async function reloadProviders(): Promise<void> {
  const file = providersConfigPath();
  let mtime: number | null;
  try {
    mtime = (await stat(file)).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mtime = null;
  }

  if (mtime === null) {
    if (cachedMtime === null) return;
    cachedMtime = null;
    snapshot = buildResolvedProviders([]);
    return;
  }
  if (cachedMtime === mtime) return;
  snapshot = buildResolvedProviders(await readProviderEntries(file));
  cachedMtime = mtime;
}

/** Replace the in-memory snapshot wholesale (test hook). */
export function setProvidersForTests(providers: ResolvedProvider[]): void {
  snapshot = providers;
  cachedMtime = null;
}
