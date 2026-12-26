/**
 * Runtime application settings, persisted to `<DATA_DIR>/settings.json`
 * (gitignored, hot-reloadable, written by the admin settings UI).
 *
 * These replace the old env-var knobs:
 *   - DEFAULT_MODEL / TITLE_MODEL / TASK_TITLE_MODEL
 *   - AGENT_VISION_MODEL / AGENT_VISION_FALLBACK_MODEL
 *   - MATRIX_MODEL
 *   - REGISTRATION_ENABLED
 *
 * Resolution precedence per field:
 *   1. explicit value in settings.json (an empty string means "unset")
 *   2. legacy env var, if still present (migration fallback)
 *   3. built-in default
 *
 * A sync snapshot is initialized at import (env + defaults) so sync consumers
 * always have a usable value; async entry points call reloadAppSettings()
 * first, which re-reads the file when its mtime changed.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { randomBytes } from "node:crypto";

import {
  DEFAULT_NATIVE_SETTINGS,
  RUNTIME_MODES,
  type NativeSettings,
} from "@native-protocol";
import { env } from "@/lib/env";

export type AppModelSettings = {
  /** DEFAULT_MODEL — preselected model for new chats / tasks. */
  default: string;
  /** TITLE_MODEL — chat title generation. */
  title: string;
  /** TASK_TITLE_MODEL — task email subject; falls back to `title` when empty. */
  taskTitle: string;
  /** AGENT_VISION_MODEL — preferred model for image/video analysis. */
  agentVision: string;
  /** AGENT_VISION_FALLBACK_MODEL — retry model after a vision refusal. */
  agentVisionFallback: string;
  /** MATRIX_MODEL — model for Matrix runs; falls back to `default` when empty. */
  matrix: string;
};

export type AppAttachmentSettings = {
  /**
   * Maximum total characters of extracted attachment text inlined into one
   * model request. 0 = auto: 80% of the selected model's context window
   * (4 characters ≈ 1 token). Legacy env fallback:
   * ATTACHMENT_MAX_TOTAL_TEXT_CHARS.
   */
  maxTotalChars: number;
};

export type AppSettings = {
  registrationEnabled: boolean;
  models: AppModelSettings;
  attachments: AppAttachmentSettings;
  /** Native desktop app policy + gateway limits (hot-reloadable). */
  native: NativeSettings;
};

export const BUILTIN_APP_SETTINGS: AppSettings = {
  // Fail closed: a fresh deploy must not accept public signups until an admin
  // explicitly enables them (legacy REGISTRATION_ENABLED and settings.json
  // overrides are still honored when set).
  registrationEnabled: false,
  models: {
    default: "moonshotai/kimi-k2.6:thinking",
    title: "Qwen/Qwen3.6-35B-A3B",
    taskTitle: "",
    agentVision: "",
    agentVisionFallback: "",
    matrix: "",
  },
  attachments: {
    maxTotalChars: 0,
  },
  native: DEFAULT_NATIVE_SETTINGS,
};

const positiveInt = (max: number) => z.coerce.number().int().positive().max(max);
const nonNegativeInt = (max: number) => z.coerce.number().int().nonnegative().max(max);

const nativeInferenceFileSchema = z
  .object({
    maxInputCharacters: nonNegativeInt(50_000_000).optional(),
    maxMessages: positiveInt(10_000).optional(),
    maxOutputTokens: positiveInt(1_000_000).optional(),
    requestsPerMinutePerDevice: nonNegativeInt(100_000).optional(),
    dailyTokenBudgetPerUser: nonNegativeInt(10_000_000_000).optional(),
    maxConcurrentRequests: positiveInt(100).optional(),
  })
  .partial();

const nativeCloudToolsFileSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxStagedFileBytes: positiveInt(1024 * 1024 * 1024).optional(),
    maxStagedFiles: positiveInt(100_000).optional(),
    maxWorkspaceBytes: positiveInt(20 * 1024 * 1024 * 1024).optional(),
  })
  .partial();

const nativeCloudTasksFileSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxConcurrentPerUser: positiveInt(100).optional(),
    maxRunSeconds: positiveInt(86_400).optional(),
    maxAttachments: positiveInt(1_000).optional(),
    maxAttachmentBytes: positiveInt(1024 * 1024 * 1024).optional(),
    allowModelOverride: z.boolean().optional(),
  })
  .partial();

const nativeHandoffFileSchema = z
  .object({
    enabled: z.boolean().optional(),
    bidirectional: z.boolean().optional(),
    maxFiles: positiveInt(100_000).optional(),
    maxTotalBytes: positiveInt(50 * 1024 * 1024 * 1024).optional(),
    transferTtlSeconds: positiveInt(7 * 24 * 60 * 60).optional(),
    allowAutomaticContinuation: z.boolean().optional(),
  })
  .partial();

const desktopPolicyFileSchema = z
  .object({
    allowFullAccess: z.boolean().optional(),
    allowMcp: z.boolean().optional(),
    allowSubagents: z.boolean().optional(),
    requireComputerUseGrant: z.boolean().optional(),
    allowCloudTasks: z.boolean().optional(),
    allowAgentInitiatedMigration: z.boolean().optional(),
    allowComputerUse: z.boolean().optional(),
    allowAutomaticContinuation: z.boolean().optional(),
    maxSubagentParallelism: positiveInt(64).optional(),
  })
  .partial();

export const nativeSettingsFileSchema = z
  .object({
    enabled: z.boolean().optional(),
    minAppVersion: z.string().max(40).optional(),
    protocolMin: z.coerce.number().int().positive().max(1000).optional(),
    allowedModes: z.array(z.enum(RUNTIME_MODES)).optional(),
    updateEndpoint: z.string().max(500).optional(),
    accessTokenTtlMinutes: positiveInt(60 * 24 * 30).optional(),
    refreshTokenTtlDays: positiveInt(3650).optional(),
    maxDevicesPerUser: positiveInt(1000).optional(),
    inference: nativeInferenceFileSchema.optional(),
    cloudTools: nativeCloudToolsFileSchema.optional(),
    cloudTasks: nativeCloudTasksFileSchema.optional(),
    handoff: nativeHandoffFileSchema.optional(),
    desktopPolicy: desktopPolicyFileSchema.optional(),
  })
  .partial();

export type NativeSettingsFile = z.infer<typeof nativeSettingsFileSchema>;

const settingsFileSchema = z.object({
  registrationEnabled: z.boolean().optional(),
  models: z
    .object({
      default: z.string().optional(),
      title: z.string().optional(),
      taskTitle: z.string().optional(),
      agentVision: z.string().optional(),
      agentVisionFallback: z.string().optional(),
      matrix: z.string().optional(),
    })
    .optional(),
  attachments: z
    .object({
      maxTotalChars: z.number().int().nonnegative().optional(),
    })
    .optional(),
  native: nativeSettingsFileSchema.optional(),
});

type SettingsFileShape = z.infer<typeof settingsFileSchema>;

function envString(name: string): string {
  return (process.env[name] ?? "").trim();
}

function envBool(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function envNonNegativeInt(name: string): number | undefined {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return undefined;
  if (raw.toLowerCase() === "auto") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/** Legacy env values, still honored when the JSON file has no opinion. */
function legacyEnvSettings(): {
  registrationEnabled?: boolean;
  models: Partial<AppModelSettings>;
  attachments: Partial<AppAttachmentSettings>;
} {
  return {
    registrationEnabled: envBool("REGISTRATION_ENABLED"),
    models: {
      default: envString("DEFAULT_MODEL"),
      title: envString("TITLE_MODEL"),
      taskTitle: envString("TASK_TITLE_MODEL"),
      agentVision: envString("AGENT_VISION_MODEL"),
      agentVisionFallback: envString("AGENT_VISION_FALLBACK_MODEL"),
      matrix: envString("MATRIX_MODEL"),
    },
    attachments: {
      maxTotalChars: envNonNegativeInt("ATTACHMENT_MAX_TOTAL_TEXT_CHARS"),
    },
  };
}

/** Pick the first defined value: explicit file value → legacy env → built-in. */
function pick(fileValue: string | undefined, envValue: string | undefined, builtin: string): string {
  if (fileValue !== undefined) return fileValue.trim();
  if (envValue) return envValue;
  return builtin;
}

/** Merge only defined keys from a partial patch over a complete base object. */
function mergeDefined<T extends object>(base: T, patch: Partial<T> | undefined): T {
  const out = { ...base };
  if (!patch) return out;
  for (const key of Object.keys(patch) as Array<keyof T>) {
    if (patch[key] !== undefined) out[key] = patch[key] as T[keyof T];
  }
  return out;
}

/**
 * Resolve the `native` desktop policy block from a parsed settings file,
 * falling back to built-in defaults for anything absent. Pure — exported for
 * tests and reused by the admin settings route.
 */
export function resolveNativeSettings(file: NativeSettingsFile | null | undefined): NativeSettings {
  const d = DEFAULT_NATIVE_SETTINGS;
  const f = file ?? {};
  const modes = Array.isArray(f.allowedModes)
    ? RUNTIME_MODES.filter((mode) => f.allowedModes!.includes(mode))
    : d.allowedModes;
  return {
    enabled: f.enabled ?? d.enabled,
    minAppVersion: (f.minAppVersion ?? d.minAppVersion).trim(),
    protocolMin: f.protocolMin ?? d.protocolMin,
    allowedModes: modes.length > 0 ? [...modes] : [...d.allowedModes],
    updateEndpoint: (f.updateEndpoint ?? d.updateEndpoint).trim(),
    accessTokenTtlMinutes: f.accessTokenTtlMinutes ?? d.accessTokenTtlMinutes,
    refreshTokenTtlDays: f.refreshTokenTtlDays ?? d.refreshTokenTtlDays,
    maxDevicesPerUser: f.maxDevicesPerUser ?? d.maxDevicesPerUser,
    inference: mergeDefined(d.inference, f.inference),
    cloudTools: mergeDefined(d.cloudTools, f.cloudTools),
    cloudTasks: mergeDefined(d.cloudTasks, f.cloudTasks),
    handoff: mergeDefined(d.handoff, f.handoff),
    desktopPolicy: mergeDefined(d.desktopPolicy, f.desktopPolicy),
  };
}

/**
 * Merge a parsed settings file (or null when absent) with legacy env values and
 * built-in defaults. Pure — exported for tests.
 */
export function resolveAppSettings(file: SettingsFileShape | null | undefined): AppSettings {
  const legacy = legacyEnvSettings();
  const models = file?.models;
  return {
    registrationEnabled:
      typeof file?.registrationEnabled === "boolean"
        ? file.registrationEnabled
        : legacy.registrationEnabled ?? BUILTIN_APP_SETTINGS.registrationEnabled,
    models: {
      default: pick(models?.default, legacy.models.default, BUILTIN_APP_SETTINGS.models.default),
      title: pick(models?.title, legacy.models.title, BUILTIN_APP_SETTINGS.models.title),
      taskTitle: pick(models?.taskTitle, legacy.models.taskTitle, BUILTIN_APP_SETTINGS.models.taskTitle),
      agentVision: pick(models?.agentVision, legacy.models.agentVision, BUILTIN_APP_SETTINGS.models.agentVision),
      agentVisionFallback: pick(
        models?.agentVisionFallback,
        legacy.models.agentVisionFallback,
        BUILTIN_APP_SETTINGS.models.agentVisionFallback,
      ),
      matrix: pick(models?.matrix, legacy.models.matrix, BUILTIN_APP_SETTINGS.models.matrix),
    },
    attachments: {
      maxTotalChars:
        typeof file?.attachments?.maxTotalChars === "number"
          ? file.attachments.maxTotalChars
          : legacy.attachments.maxTotalChars ?? BUILTIN_APP_SETTINGS.attachments.maxTotalChars,
    },
    native: resolveNativeSettings(file?.native),
  };
}

/** Current native desktop policy/limits (safe synchronous accessor). */
export function getNativeSettings(): NativeSettings {
  return snapshot.native ?? DEFAULT_NATIVE_SETTINGS;
}

export function appSettingsPath(): string {
  return join(env.DATA_DIR, "settings.json");
}

// Boot-initialized from env + defaults so sync consumers have a valid snapshot
// from the first tick; reloadAppSettings() layers the file on top as soon as
// the first async entry point runs.
let snapshot: AppSettings = resolveAppSettings(null);
let cachedMtime: number | null | undefined; // undefined = never checked

/** Latest settings (safe to call synchronously). */
export function getAppSettings(): AppSettings {
  return snapshot;
}

/** Title model for task emails (falls back to the chat title model). */
export function effectiveTaskTitleModel(): string {
  const models = snapshot.models;
  return models.taskTitle || models.title;
}

/** Matrix model (falls back to the default model). */
export function effectiveMatrixModel(): string {
  const models = snapshot.models;
  return models.matrix || models.default;
}

/**
 * Re-read settings.json if it changed on disk. Cheap (one stat) and safe to
 * call from every async entry point; edits apply without a restart.
 */
export async function reloadAppSettings(): Promise<void> {
  const file = appSettingsPath();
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
    snapshot = resolveAppSettings(null);
    return;
  }
  if (cachedMtime === mtime) return;

  let parsed: SettingsFileShape | null = null;
  try {
    parsed = settingsFileSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (err) {
    console.error(`[Settings] Could not read/parse ${file}, using env/defaults:`, err);
    parsed = null;
  }
  snapshot = resolveAppSettings(parsed);
  cachedMtime = mtime;
}

/**
 * Persist settings atomically (temp file + rename) and refresh the in-memory
 * snapshot. Fields not included fall back to the current resolved values.
 */
export async function saveAppSettings(next: AppSettings): Promise<AppSettings> {
  const file = appSettingsPath();
  await mkdir(dirname(file), { recursive: true });

  const payload = {
    registrationEnabled: next.registrationEnabled,
    models: {
      default: next.models.default,
      title: next.models.title,
      taskTitle: next.models.taskTitle,
      agentVision: next.models.agentVision,
      agentVisionFallback: next.models.agentVisionFallback,
      matrix: next.models.matrix,
    },
    attachments: {
      maxTotalChars: next.attachments.maxTotalChars,
    },
    native: next.native,
  } satisfies SettingsFileShape;

  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmp, file);

  snapshot = resolveAppSettings(payload);
  cachedMtime = undefined;
  await reloadAppSettings();
  return snapshot;
}

/** Replace the in-memory snapshot wholesale (test hook). */
export function setAppSettingsForTests(settings: AppSettings): void {
  snapshot = {
    ...settings,
    native: settings.native ?? resolveNativeSettings(null),
  };
  // Treat the test snapshot as the state at the last check (no settings.json
  // on disk). A reloadAppSettings() call while no file exists is then a no-op
  // instead of resetting the override to built-in defaults; if a real file
  // appears later, its mtime differs and it is still picked up.
  cachedMtime = null;
}
