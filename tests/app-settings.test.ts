import { afterEach, describe, expect, it } from "vitest";

import {
  BUILTIN_APP_SETTINGS,
  effectiveMatrixModel,
  effectiveTaskTitleModel,
  resolveAppSettings,
  setAppSettingsForTests,
} from "@/lib/app-settings";

const LEGACY_ENV_KEYS = [
  "DEFAULT_MODEL",
  "TITLE_MODEL",
  "TASK_TITLE_MODEL",
  "AGENT_VISION_MODEL",
  "AGENT_VISION_FALLBACK_MODEL",
  "MATRIX_MODEL",
  "REGISTRATION_ENABLED",
  "ATTACHMENT_MAX_TOTAL_TEXT_CHARS",
] as const;

const saved = new Map<string, string | undefined>();

function setLegacyEnv(values: Partial<Record<(typeof LEGACY_ENV_KEYS)[number], string>>): void {
  for (const key of LEGACY_ENV_KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  setAppSettingsForTests(resolveAppSettings(null));
});

describe("resolveAppSettings", () => {
  it("falls back to built-in defaults when nothing is configured", () => {
    setLegacyEnv({});
    const settings = resolveAppSettings(null);
    expect(settings.registrationEnabled).toBe(false);
    expect(settings.models.default).toBe(BUILTIN_APP_SETTINGS.models.default);
    expect(settings.models.title).toBe(BUILTIN_APP_SETTINGS.models.title);
    expect(settings.models.agentVision).toBe("");
    expect(settings.models.matrix).toBe("");
    expect(settings.attachments.maxTotalChars).toBe(0);
  });

  it("honors legacy env vars when the file has no opinion", () => {
    setLegacyEnv({
      DEFAULT_MODEL: "legacy-default",
      TITLE_MODEL: "legacy-title",
      TASK_TITLE_MODEL: "legacy-task-title",
      AGENT_VISION_MODEL: "legacy-vision",
      REGISTRATION_ENABLED: "false",
    });
    const settings = resolveAppSettings(null);
    expect(settings.models.default).toBe("legacy-default");
    expect(settings.models.title).toBe("legacy-title");
    expect(settings.models.taskTitle).toBe("legacy-task-title");
    expect(settings.models.agentVision).toBe("legacy-vision");
    expect(settings.registrationEnabled).toBe(false);
  });

  it("honors the legacy attachment budget env var and auto alias", () => {
    setLegacyEnv({ ATTACHMENT_MAX_TOTAL_TEXT_CHARS: "120000" });
    expect(resolveAppSettings(null).attachments.maxTotalChars).toBe(120000);
    setLegacyEnv({ ATTACHMENT_MAX_TOTAL_TEXT_CHARS: "auto" });
    expect(resolveAppSettings(null).attachments.maxTotalChars).toBe(0);
    setLegacyEnv({ ATTACHMENT_MAX_TOTAL_TEXT_CHARS: "not-a-number" });
    expect(resolveAppSettings(null).attachments.maxTotalChars).toBe(0);
  });

  it("lets explicit file values win over env vars", () => {
    setLegacyEnv({
      DEFAULT_MODEL: "legacy-default",
      REGISTRATION_ENABLED: "false",
      ATTACHMENT_MAX_TOTAL_TEXT_CHARS: "120000",
    });
    const settings = resolveAppSettings({
      registrationEnabled: true,
      models: { default: "file-default" },
      attachments: { maxTotalChars: 200000 },
    });
    expect(settings.models.default).toBe("file-default");
    expect(settings.models.title).toBe(BUILTIN_APP_SETTINGS.models.title);
    expect(settings.registrationEnabled).toBe(true);
    expect(settings.attachments.maxTotalChars).toBe(200000);
  });

  it("treats an explicit file 0 attachment budget as auto (no env fallback)", () => {
    setLegacyEnv({ ATTACHMENT_MAX_TOTAL_TEXT_CHARS: "120000" });
    const settings = resolveAppSettings({ attachments: { maxTotalChars: 0 } });
    expect(settings.attachments.maxTotalChars).toBe(0);
  });

  it("treats an explicit empty file value as intentionally unset (no env fallback)", () => {
    setLegacyEnv({ AGENT_VISION_MODEL: "legacy-vision" });
    const settings = resolveAppSettings({ models: { agentVision: "" } });
    expect(settings.models.agentVision).toBe("");
  });

  it("decodes the registration env toggle like the old boolLike schema", () => {
    setLegacyEnv({ REGISTRATION_ENABLED: "YES" });
    expect(resolveAppSettings(null).registrationEnabled).toBe(true);
    setLegacyEnv({ REGISTRATION_ENABLED: "0" });
    expect(resolveAppSettings(null).registrationEnabled).toBe(false);
  });
});

describe("effective model helpers", () => {
  it("falls task title back to the chat title model", () => {
    setAppSettingsForTests({
      registrationEnabled: true,
      models: {
        default: "d",
        title: "t",
        taskTitle: "",
        agentVision: "",
        agentVisionFallback: "",
        matrix: "",
      },
      attachments: { maxTotalChars: 0 },
      native: BUILTIN_APP_SETTINGS.native,
    });
    expect(effectiveTaskTitleModel()).toBe("t");
    expect(effectiveMatrixModel()).toBe("d");
  });

  it("prefers dedicated task/matrix models when set", () => {
    setAppSettingsForTests({
      registrationEnabled: true,
      models: {
        default: "d",
        title: "t",
        taskTitle: "tt",
        agentVision: "v",
        agentVisionFallback: "vf",
        matrix: "m",
      },
      attachments: { maxTotalChars: 0 },
      native: BUILTIN_APP_SETTINGS.native,
    });
    expect(effectiveTaskTitleModel()).toBe("tt");
    expect(effectiveMatrixModel()).toBe("m");
  });
});
