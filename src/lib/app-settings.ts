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
};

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
  };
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
  snapshot = settings;
  cachedMtime = undefined;
}
