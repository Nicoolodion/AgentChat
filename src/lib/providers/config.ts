/**
 * Multi-provider configuration.
 *
 * Sources, in order of precedence per provider id:
 *   1. data/providers.json (or PROVIDERS_CONFIG_PATH) — hot-reloadable
 *   2. Legacy env vars (NANOGPT_*, NEURALWATT_*, COMMANDCODE_*) which seed
 *      defaults so existing deployments keep working without a config file.
 *
 * The parsed provider list is cached in memory and refreshed whenever the
 * config file's mtime changes, so operators can add/remove providers without
 * a restart. Sync consumers (normalizeDefaultModel & co) read the latest
 * snapshot (boot-initialized from env seeds); async entry points call
 * reloadProviders() first.
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { env } from "@/lib/env";

import type { ProviderConfig, ResolvedProvider } from "./types";
import { getProviderBehaviors } from "./types";

const providerSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1).optional(),
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  prefix: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  format: z.enum(["openai", "anthropic"]).optional(),
});

/** Prefixes are stored with their trailing colon. */
function normalizePrefix(prefix: string): string {
  return prefix.endsWith(":") ? prefix : `${prefix}:`;
}

/**
 * Env-derived seed providers (legacy .env-only deployments). Mirrors the old
 * hardcoded routing exactly: NanoGPT owns bare ids, Neuralwatt models are
 * `neuralwatt:`-prefixed, CommandCode models are `cmd:`-prefixed.
 */
export function envSeedProviders(): ProviderConfig[] {
  const seeds: ProviderConfig[] = [];
  if (env.NANOGPT_API_KEY) {
    seeds.push({
      id: "nanogpt",
      displayName: "NanoGPT",
      baseUrl: env.NANOGPT_BASE_URL,
      apiKey: env.NANOGPT_API_KEY,
      type: "nanogpt",
    });
  }
  if (env.NEURALWATT_API_KEY) {
    seeds.push({
      id: "neuralwatt",
      displayName: "Neuralwatt",
      baseUrl: env.NEURALWATT_BASE_URL,
      apiKey: env.NEURALWATT_API_KEY,
      prefix: "neuralwatt:",
      type: "neuralwatt",
    });
  }
  if (env.COMMANDCODE_API_KEY) {
    seeds.push({
      id: "commandcode",
      displayName: "CommandCode",
      baseUrl: env.COMMANDCODE_BASE_URL,
      apiKey: env.COMMANDCODE_API_KEY,
      prefix: "cmd:",
      // Prefer ZDR-capable upstreams; completion.ts automatically retries
      // without the header when a model has none (422 cmd_zdr_no_providers).
      headers: { "x-cmd-zdr": "1" },
    });
  }
  return seeds;
}

export function providersConfigPath(): string {
  return env.PROVIDERS_CONFIG_PATH || join(env.DATA_DIR, "providers.json");
}

function resolveApiKey(config: ProviderConfig): string {
  if (config.apiKeyEnv) return process.env[config.apiKeyEnv] ?? "";
  return config.apiKey ?? "";
}

/**
 * Merge file entries (win by id) with env seeds and validate: unique ids,
 * unique prefixes, at most one prefix-less provider, no Anthropic-format
 * entries yet. Broken entries are skipped with a warning instead of taking
 * the whole app down. Pure — exported for tests.
 */
export function buildResolvedProviders(
  fileEntries: ProviderConfig[],
  seeds: ProviderConfig[],
): ResolvedProvider[] {
  const fileIds = new Set(fileEntries.map((e) => e.id));
  const all = [...fileEntries, ...seeds.filter((s) => !fileIds.has(s.id))];

  const resolved: ResolvedProvider[] = [];
  const prefixes = new Map<string, string>();
  let prefixLessOwner: string | null = null;

  for (const entry of all) {
    if (entry.format === "anthropic") {
      console.warn(`[Providers] "${entry.id}" sets format "anthropic", which is not supported yet — entry skipped.`);
      continue;
    }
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
      active: Boolean(config.apiKey),
      behaviors: getProviderBehaviors(config.type),
    });
  }

  const active = resolved.filter((p) => p.active);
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
    console.error(`[Providers] Could not read/parse ${file}, using env-only config:`, err);
    return [];
  }
  const candidates = (raw as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(candidates)) {
    console.error(`[Providers] ${file} must contain {"providers": [...]}, using env-only config.`);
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
      format: e.format ?? "openai",
    });
  });
  return entries;
}

// Boot-initialized from env seeds so sync consumers (task creation, chat
// creation, ...) have a valid snapshot from the first tick; reloadProviders()
// layers the config file on top as soon as the first async entry point runs.
let snapshot: ResolvedProvider[] = buildResolvedProviders([], envSeedProviders());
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
    snapshot = buildResolvedProviders([], envSeedProviders());
    return;
  }
  if (cachedMtime === mtime) return;
  snapshot = buildResolvedProviders(await readProviderEntries(file), envSeedProviders());
  cachedMtime = mtime;
}

/** Replace the in-memory snapshot wholesale (test hook). */
export function setProvidersForTests(providers: ResolvedProvider[]): void {
  snapshot = providers;
  cachedMtime = null;
}
